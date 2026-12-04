package kernelrelease

import "time"

type Channel string

const (
	ChannelDev    Channel = "dev"
	ChannelBeta   Channel = "beta"
	ChannelStable Channel = "stable"
)

type Severity string

const (
	SeverityOptional    Severity = "optional"
	SeverityRecommended Severity = "recommended"
	SeverityCritical    Severity = "critical"
)

type Status string

const (
	StatusDraft      Status = "draft"
	StatusPublished  Status = "published"
	StatusPaused     Status = "paused"
	StatusRevoked    Status = "revoked"
	StatusSuperseded Status = "superseded"
)

// Query 是客户端选择内核时提供的全部环境信息。
type Query struct {
	Channel        Channel
	Version        string
	Platform       string
	Arch           string
	AppVersion     string
	CurrentVersion string
}

type Artifact struct {
	Platform    string `json:"platform"`
	Arch        string `json:"arch"`
	FileName    string `json:"fileName"`
	SizeBytes   int64  `json:"sizeBytes"`
	SHA256      string `json:"sha256"`
	DownloadURL string `json:"downloadUrl"`
}

type Info struct {
	ReleaseVersion  string   `json:"releaseVersion"`
	ReleaseCode     int64    `json:"releaseCode"`
	ChromiumVersion string   `json:"chromiumVersion"`
	PatchRevision   int      `json:"patchRevision"`
	Severity        Severity `json:"severity"`
	ReleaseNotes    string   `json:"releaseNotes"`
	MinAppVersion   string   `json:"minAppVersion,omitempty"`
	MaxAppVersion   string   `json:"maxAppVersion,omitempty"`
	PublishedAt     string   `json:"publishedAt,omitempty"`
	Artifact        Artifact `json:"artifact"`
	Status          Status   `json:"-"`
}

type CheckResult struct {
	Release         *Info  `json:"release"`
	UpdateAvailable bool   `json:"updateAvailable"`
	CheckedAt       string `json:"checkedAt"`
}

type PublishArtifact struct {
	Platform    string `json:"platform"`
	Arch        string `json:"arch"`
	FileName    string `json:"fileName"`
	SizeBytes   int64  `json:"sizeBytes"`
	SHA256      string `json:"sha256"`
	DownloadURL string `json:"downloadUrl"`
}

// PublishInput 同时描述发布组、单个平台产物和首次晋升渠道。
// 同一 releaseVersion 可再次提交其他平台的 artifact。
type PublishInput struct {
	ReleaseVersion  string          `json:"releaseVersion"`
	ChromiumVersion string          `json:"chromiumVersion"`
	PatchRevision   int             `json:"patchRevision"`
	ReleaseNotes    string          `json:"releaseNotes"`
	Severity        Severity        `json:"severity"`
	MinAppVersion   string          `json:"minAppVersion"`
	MaxAppVersion   string          `json:"maxAppVersion"`
	Status          Status          `json:"status"`
	Artifact        PublishArtifact `json:"artifact"`
	Channels        []Channel       `json:"channels"`
}

type StatusInput struct {
	Status       Status `json:"status"`
	RevokeReason string `json:"revokeReason"`
}

func formatTime(value time.Time) string {
	if value.IsZero() {
		return ""
	}
	return value.UTC().Format(time.RFC3339)
}
