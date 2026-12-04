package kernelrelease

import (
	"context"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
)

type Store interface {
	ListPublished(ctx context.Context, query Query) ([]Info, error)
	FindExact(ctx context.Context, query Query) (Info, error)
	SaveRelease(ctx context.Context, input PublishInput, actor string) (Info, error)
	UpdateStatus(ctx context.Context, version string, status Status, reason string) error
}

type DownloadURLSigner interface {
	SignDownloadURL(ctx context.Context, raw string) (string, error)
}

type Service struct {
	store           Store
	internalUserIDs map[string]struct{}
	signer          DownloadURLSigner
	now             func() time.Time
}

func NewService(store Store, internalUserIDs map[string]struct{}, signers ...DownloadURLSigner) *Service {
	service := &Service{store: store, internalUserIDs: internalUserIDs, now: time.Now}
	if len(signers) > 0 {
		service.signer = signers[0]
	}
	return service
}

func (s *Service) Latest(ctx context.Context, query Query) (CheckResult, error) {
	if err := validateQuery(query); err != nil {
		return CheckResult{}, err
	}
	candidates, err := s.store.ListPublished(ctx, query)
	if err != nil {
		return CheckResult{}, err
	}
	var selected *Info
	for _, candidate := range candidates {
		ok, err := compatible(candidate, query.AppVersion)
		if err != nil {
			return CheckResult{}, err
		}
		if ok {
			info := candidate
			selected = &info
			break
		}
	}
	result := CheckResult{CheckedAt: s.now().UTC().Format(time.RFC3339Nano)}
	if selected != nil {
		info, err := s.withDownloadURL(ctx, *selected)
		if err != nil {
			return CheckResult{}, err
		}
		result.Release = &info
		result.UpdateAvailable = query.CurrentVersion == "" || query.CurrentVersion != selected.ReleaseVersion
	}
	return result, nil
}

func (s *Service) Exact(ctx context.Context, query Query) (Info, error) {
	if err := validateQuery(query); err != nil {
		return Info{}, err
	}
	info, err := s.store.FindExact(ctx, query)
	if err != nil {
		return Info{}, err
	}
	if info.Status == StatusRevoked {
		return Info{}, api.NewError("E_KERNEL_RELEASE_REVOKED", "该内核版本已被撤销，禁止继续安装")
	}
	if info.Status == StatusDraft {
		return Info{}, api.NewError("E_KERNEL_VERSION_NOT_FOUND", "内核版本不存在或尚未发布")
	}
	ok, err := compatible(info, query.AppVersion)
	if err != nil {
		return Info{}, err
	}
	if !ok {
		return Info{}, api.NewError("E_KERNEL_UPDATE_INCOMPATIBLE", "该内核版本与当前应用版本不兼容")
	}
	return s.withDownloadURL(ctx, info)
}

func (s *Service) Publish(ctx context.Context, input PublishInput, actor string) (Info, error) {
	normalized, err := validatePublish(input)
	if err != nil {
		return Info{}, err
	}
	if actor == "" {
		actor = "publish-token"
	}
	if strings.HasPrefix(normalized.Artifact.DownloadURL, "s3://") {
		if s.signer == nil {
			return Info{}, api.NewError("E_KERNEL_UPDATE_UNAVAILABLE", "服务端尚未配置内核对象存储签名")
		}
		if _, err := s.signer.SignDownloadURL(ctx, normalized.Artifact.DownloadURL); err != nil {
			return Info{}, api.NewError("E_INVALID_INPUT", "内核对象地址无效或不在允许的发布桶中")
		}
	}
	info, err := s.store.SaveRelease(ctx, normalized, actor)
	if err != nil {
		return Info{}, err
	}
	return s.withDownloadURL(ctx, info)
}

func (s *Service) SetStatus(ctx context.Context, version string, input StatusInput) error {
	if !releaseVersionPattern.MatchString(version) {
		return api.NewError("E_INVALID_INPUT", "内核版本格式无效")
	}
	switch input.Status {
	case StatusPublished, StatusPaused, StatusRevoked, StatusSuperseded:
	default:
		return api.NewError("E_INVALID_INPUT", "不支持的内核发布状态")
	}
	reason := strings.TrimSpace(input.RevokeReason)
	if input.Status == StatusRevoked && reason == "" {
		return api.NewError("E_INVALID_INPUT", "撤销版本必须填写原因")
	}
	if len(reason) > 500 {
		return api.NewError("E_INVALID_INPUT", "撤销原因不能超过 500 字")
	}
	return s.store.UpdateStatus(ctx, version, input.Status, reason)
}

func (s *Service) CanAccessInternalChannel(userID string) bool {
	if userID == "" || len(s.internalUserIDs) == 0 {
		return false
	}
	_, ok := s.internalUserIDs[userID]
	return ok
}

func (s *Service) withDownloadURL(ctx context.Context, info Info) (Info, error) {
	if !strings.HasPrefix(info.Artifact.DownloadURL, "s3://") {
		return info, nil
	}
	if s.signer == nil {
		return Info{}, api.NewError("E_KERNEL_UPDATE_UNAVAILABLE", "内核下载服务尚未配置")
	}
	signed, err := s.signer.SignDownloadURL(ctx, info.Artifact.DownloadURL)
	if err != nil {
		return Info{}, api.NewError("E_KERNEL_UPDATE_UNAVAILABLE", "生成内核下载地址失败，请稍后重试")
	}
	info.Artifact.DownloadURL = signed
	return info, nil
}

var (
	releaseVersionPattern  = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)
	chromiumVersionPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)
	archPattern            = regexp.MustCompile(`^[A-Za-z0-9_-]{1,32}$`)
)

func validateQuery(query Query) error {
	if !validChannel(query.Channel) {
		return api.NewError("E_INVALID_INPUT", "内核发布渠道无效")
	}
	if !validPlatform(query.Platform) {
		return api.NewError("E_INVALID_INPUT", "内核平台无效")
	}
	if !archPattern.MatchString(query.Arch) {
		return api.NewError("E_INVALID_INPUT", "内核架构无效")
	}
	if query.AppVersion != "" {
		if _, err := compareAppVersion(query.AppVersion, "0"); err != nil {
			return err
		}
	}
	return nil
}

func validatePublish(input PublishInput) (PublishInput, error) {
	input.ReleaseVersion = strings.TrimSpace(input.ReleaseVersion)
	input.ChromiumVersion = strings.TrimSpace(input.ChromiumVersion)
	input.ReleaseNotes = strings.TrimSpace(input.ReleaseNotes)
	input.MinAppVersion = strings.TrimSpace(input.MinAppVersion)
	input.MaxAppVersion = strings.TrimSpace(input.MaxAppVersion)
	input.Artifact.FileName = strings.TrimSpace(input.Artifact.FileName)
	input.Artifact.SHA256 = strings.ToLower(strings.TrimSpace(input.Artifact.SHA256))
	input.Artifact.DownloadURL = strings.TrimSpace(input.Artifact.DownloadURL)

	if !releaseVersionPattern.MatchString(input.ReleaseVersion) {
		return input, api.NewError("E_INVALID_INPUT", "releaseVersion 格式无效")
	}
	if !chromiumVersionPattern.MatchString(input.ChromiumVersion) {
		return input, api.NewError("E_INVALID_INPUT", "chromiumVersion 格式无效")
	}
	if input.PatchRevision == 0 {
		input.PatchRevision = 1
	}
	if input.PatchRevision < 0 {
		return input, api.NewError("E_INVALID_INPUT", "patchRevision 无效")
	}
	if len(input.ReleaseNotes) > 12000 {
		return input, api.NewError("E_INVALID_INPUT", "更新说明过长")
	}
	if input.Severity == "" {
		input.Severity = SeverityOptional
	}
	if input.Severity != SeverityOptional && input.Severity != SeverityRecommended && input.Severity != SeverityCritical {
		return input, api.NewError("E_INVALID_INPUT", "更新级别无效")
	}
	if input.Status == "" {
		input.Status = StatusPublished
	}
	if input.Status != StatusDraft && input.Status != StatusPublished {
		return input, api.NewError("E_INVALID_INPUT", "新发布只能是 draft 或 published")
	}
	if input.MinAppVersion != "" {
		if _, err := compareAppVersion(input.MinAppVersion, "0"); err != nil {
			return input, err
		}
	}
	if input.MaxAppVersion != "" {
		if _, err := compareAppVersion(input.MaxAppVersion, "0"); err != nil {
			return input, err
		}
	}
	if input.MinAppVersion != "" && input.MaxAppVersion != "" {
		comparison, err := compareAppVersion(input.MinAppVersion, input.MaxAppVersion)
		if err != nil {
			return input, err
		}
		if comparison > 0 {
			return input, api.NewError("E_INVALID_INPUT", "最低 App 版本不能高于最高 App 版本")
		}
	}
	if err := validateArtifact(input.Artifact); err != nil {
		return input, err
	}
	if len(input.Channels) == 0 {
		return input, api.NewError("E_INVALID_INPUT", "至少指定一个发布渠道")
	}
	seen := map[Channel]bool{}
	for _, channel := range input.Channels {
		if !validChannel(channel) || seen[channel] {
			return input, api.NewError("E_INVALID_INPUT", "发布渠道无效或重复")
		}
		seen[channel] = true
	}
	return input, nil
}

func validateArtifact(artifact PublishArtifact) error {
	if !validPlatform(artifact.Platform) || !archPattern.MatchString(artifact.Arch) {
		return api.NewError("E_INVALID_INPUT", "产物平台或架构无效")
	}
	if artifact.FileName == "" || strings.ContainsAny(artifact.FileName, "/\\") || !strings.HasSuffix(strings.ToLower(artifact.FileName), ".zip") {
		return api.NewError("E_INVALID_INPUT", "内核文件名必须是 ZIP 文件名")
	}
	if artifact.SizeBytes <= 0 || artifact.SizeBytes > 8<<30 {
		return api.NewError("E_INVALID_INPUT", "内核包大小无效或超过 8GB")
	}
	if len(artifact.SHA256) != 64 {
		return api.NewError("E_INVALID_INPUT", "内核 SHA-256 无效")
	}
	for _, char := range artifact.SHA256 {
		if !((char >= '0' && char <= '9') || (char >= 'a' && char <= 'f')) {
			return api.NewError("E_INVALID_INPUT", "内核 SHA-256 必须是十六进制")
		}
	}
	parsed, err := url.Parse(artifact.DownloadURL)
	if err != nil || parsed.User != nil {
		return api.NewError("E_INVALID_INPUT", "下载地址格式无效")
	}
	if parsed.Scheme == "s3" {
		if parsed.Host == "" || !validObjectKey(strings.TrimPrefix(parsed.Path, "/")) ||
			parsed.RawQuery != "" || parsed.Fragment != "" {
			return api.NewError("E_INVALID_INPUT", "S3 地址必须是 s3://桶/对象键")
		}
		return nil
	}
	if parsed.Host == "" || (parsed.Scheme != "https" && parsed.Scheme != "http") {
		return api.NewError("E_INVALID_INPUT", "下载地址必须是 HTTP(S) 或 s3:// URL")
	}
	return nil
}

func validChannel(channel Channel) bool {
	return channel == ChannelDev || channel == ChannelBeta || channel == ChannelStable
}

func validPlatform(platform string) bool {
	return platform == "macos" || platform == "windows" || platform == "linux"
}
