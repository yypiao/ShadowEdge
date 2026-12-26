package cloud

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
)

const MaxBatchImportRows = 300

// ---------------------------------------------------------------------------
// 1. Store Governance (Account Protection + Concurrency Limit) & Additional Accounts (2FA)
// ---------------------------------------------------------------------------

type ProfileGovernance struct {
	ProfileID          string `json:"profileId"`
	AccountProtection  bool   `json:"accountProtection"`
	MaxConcurrentUsers int    `json:"maxConcurrentUsers"`
	UpdatedAt          string `json:"updatedAt,omitempty"`
}

type AdditionalAccount struct {
	ID                string `json:"id"`
	ProfileID         string `json:"profileId"`
	Label             string `json:"label"`
	Platform          string `json:"platform"`
	LoginURL          string `json:"loginUrl"`
	Username          string `json:"username"`
	HasSecret         bool   `json:"hasSecret"`
	HasTOTP           bool   `json:"hasTotp"`
	AccountProtection bool   `json:"accountProtection"`
	CreatedAt         string `json:"createdAt"`
	UpdatedAt         string `json:"updatedAt"`
}

type AdditionalAccountInput struct {
	ID                string `json:"id,omitempty"`
	Label             string `json:"label"`
	Platform          string `json:"platform,omitempty"`
	LoginURL          string `json:"loginUrl,omitempty"`
	Username          string `json:"username,omitempty"`
	Password          string `json:"password,omitempty"`
	TOTPSecret        string `json:"totpSecret,omitempty"`
	AccountProtection *bool  `json:"accountProtection,omitempty"`
}

func (s *Service) GetProfileGovernance(ctx context.Context, actor ActorScope, profileID string) (ProfileGovernance, error) {
	gov := ProfileGovernance{ProfileID: profileID, AccountProtection: true, MaxConcurrentUsers: 1}
	var prot int
	var updated time.Time
	err := s.db.QueryRowContext(ctx, `
		SELECT account_protection, max_concurrent_users, updated_at
		FROM cloud_profile_governance
		WHERE profile_id = ? AND owner_type = ? AND owner_id = ?
	`, profileID, actor.Owner.OwnerType, actor.Owner.OwnerID).Scan(&prot, &gov.MaxConcurrentUsers, &updated)
	if errors.Is(err, sql.ErrNoRows) {
		return gov, nil
	}
	if err != nil {
		return gov, err
	}
	gov.AccountProtection = prot != 0
	gov.UpdatedAt = formatTime(updated)
	return gov, nil
}

func (s *Service) SaveProfileGovernance(ctx context.Context, actor ActorScope, profileID string, accountProtection bool, maxConcurrentUsers int) (ProfileGovernance, error) {
	if err := requireWriteRole(actor); err != nil {
		return ProfileGovernance{}, err
	}
	if maxConcurrentUsers <= 0 {
		maxConcurrentUsers = 1
	}
	if maxConcurrentUsers > 50 {
		return ProfileGovernance{}, api.NewError("E_VALIDATION", "单店同时访问人数上限不能超过 50")
	}
	now := time.Now().UTC()
	protVal := 0
	if accountProtection {
		protVal = 1
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO cloud_profile_governance (profile_id, owner_type, owner_id, account_protection, max_concurrent_users, updated_at)
		VALUES (?, ?, ?, ?, ?, ?)
		ON DUPLICATE KEY UPDATE
			account_protection = VALUES(account_protection),
			max_concurrent_users = VALUES(max_concurrent_users),
			updated_at = VALUES(updated_at)
	`, profileID, actor.Owner.OwnerType, actor.Owner.OwnerID, protVal, maxConcurrentUsers, now)
	if err != nil {
		return ProfileGovernance{}, err
	}
	return ProfileGovernance{
		ProfileID:          profileID,
		AccountProtection:  accountProtection,
		MaxConcurrentUsers: maxConcurrentUsers,
		UpdatedAt:          formatTime(now),
	}, nil
}

func (s *Service) ListAdditionalAccounts(ctx context.Context, actor ActorScope, profileID string) ([]AdditionalAccount, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, profile_id, label, platform, login_url, username,
		       (secret_ciphertext IS NOT NULL AND secret_ciphertext != ''),
		       (totp_ciphertext IS NOT NULL AND totp_ciphertext != ''),
		       account_protection, created_at, updated_at
		FROM cloud_account_additional
		WHERE owner_type = ? AND owner_id = ? AND profile_id = ?
		ORDER BY created_at ASC
	`, actor.Owner.OwnerType, actor.Owner.OwnerID, profileID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []AdditionalAccount{}
	for rows.Next() {
		var a AdditionalAccount
		var hasSec, hasTotp, prot int
		var created, updated time.Time
		if err := rows.Scan(&a.ID, &a.ProfileID, &a.Label, &a.Platform, &a.LoginURL, &a.Username, &hasSec, &hasTotp, &prot, &created, &updated); err != nil {
			return nil, err
		}
		a.HasSecret = hasSec != 0
		a.HasTOTP = hasTotp != 0
		a.AccountProtection = prot != 0
		a.CreatedAt = formatTime(created)
		a.UpdatedAt = formatTime(updated)
		out = append(out, a)
	}
	return out, rows.Err()
}

func (s *Service) UpsertAdditionalAccount(ctx context.Context, actor ActorScope, profileID string, in AdditionalAccountInput) (AdditionalAccount, error) {
	if err := requireWriteRole(actor); err != nil {
		return AdditionalAccount{}, err
	}
	label := strings.TrimSpace(in.Label)
	if label == "" {
		return AdditionalAccount{}, api.NewError("E_VALIDATION", "附加账号名称不能为空")
	}
	id := strings.TrimSpace(in.ID)
	if id == "" {
		id = uuid.NewString()
	}
	prot := 1
	if in.AccountProtection != nil && !*in.AccountProtection {
		prot = 0
	}
	var secCipher, totpCipher any
	if strings.TrimSpace(in.Password) != "" {
		env, err := s.vault.Seal([]byte(in.Password), "additional-account:"+id+":secret")
		if err != nil {
			return AdditionalAccount{}, err
		}
		raw, _ := json.Marshal(env)
		secCipher = string(raw)
	}
	if strings.TrimSpace(in.TOTPSecret) != "" {
		env, err := s.vault.Seal([]byte(strings.TrimSpace(in.TOTPSecret)), "additional-account:"+id+":totp")
		if err != nil {
			return AdditionalAccount{}, err
		}
		raw, _ := json.Marshal(env)
		totpCipher = string(raw)
	}
	now := time.Now().UTC()
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO cloud_account_additional
			(id, owner_type, owner_id, profile_id, label, platform, login_url, username, secret_ciphertext, totp_ciphertext, account_protection, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON DUPLICATE KEY UPDATE
			label = VALUES(label),
			platform = VALUES(platform),
			login_url = VALUES(login_url),
			username = VALUES(username),
			secret_ciphertext = COALESCE(VALUES(secret_ciphertext), secret_ciphertext),
			totp_ciphertext = COALESCE(VALUES(totp_ciphertext), totp_ciphertext),
			account_protection = VALUES(account_protection),
			updated_at = VALUES(updated_at)
	`, id, actor.Owner.OwnerType, actor.Owner.OwnerID, profileID, label, in.Platform, in.LoginURL, in.Username, secCipher, totpCipher, prot, now, now)
	if err != nil {
		return AdditionalAccount{}, err
	}
	return AdditionalAccount{
		ID: id, ProfileID: profileID, Label: label, Platform: in.Platform, LoginURL: in.LoginURL,
		Username: in.Username, HasSecret: secCipher != nil, HasTOTP: totpCipher != nil,
		AccountProtection: prot != 0, CreatedAt: formatTime(now), UpdatedAt: formatTime(now),
	}, nil
}

func (s *Service) DeleteAdditionalAccount(ctx context.Context, actor ActorScope, profileID, accountID string) error {
	if err := requireWriteRole(actor); err != nil {
		return err
	}
	_, err := s.db.ExecContext(ctx, `
		DELETE FROM cloud_account_additional
		WHERE id = ? AND profile_id = ? AND owner_type = ? AND owner_id = ?
	`, accountID, profileID, actor.Owner.OwnerType, actor.Owner.OwnerID)
	return err
}

// ---------------------------------------------------------------------------
// 2. Proxy <-> Store Bidirectional Binding & Multi-Store Association Risk Check
// ---------------------------------------------------------------------------

type BoundProfileBrief struct {
	ProfileID      string `json:"profileId"`
	Name           string `json:"name"`
	PlatformTag    string `json:"platformTag"`
	PlatformSiteID string `json:"platformSiteId"`
}

type ProxyBindingRisk struct {
	ProxyID           string              `json:"proxyId"`
	ExistingCount     int                 `json:"existingCount"`
	ExistingProfiles  []BoundProfileBrief `json:"existingProfiles"`
	RiskLevel         string              `json:"riskLevel"` // none | multi_site_notice | high_association_risk
	WarningMessage    string              `json:"warningMessage,omitempty"`
}

// EvaluateProxyAssociationRisk inspects existing & incoming profiles on a proxy.
// Same platform + same site across multiple stores => high_association_risk.
// Multiple stores on same proxy with different sites => multi_site_notice (allowed for 1-account-multi-site).
func EvaluateProxyAssociationRisk(proxyID string, existing, incoming []BoundProfileBrief) ProxyBindingRisk {
	res := ProxyBindingRisk{
		ProxyID:          proxyID,
		ExistingCount:    len(existing),
		ExistingProfiles: existing,
		RiskLevel:        "none",
	}
	all := make([]BoundProfileBrief, 0, len(existing)+len(incoming))
	seen := map[string]struct{}{}
	for _, p := range existing {
		seen[p.ProfileID] = struct{}{}
		all = append(all, p)
	}
	for _, p := range incoming {
		if _, dup := seen[p.ProfileID]; !dup {
			seen[p.ProfileID] = struct{}{}
			all = append(all, p)
		}
	}
	if len(all) <= 1 {
		return res
	}

	platformSiteCount := map[string]int{}
	for _, p := range all {
		plat := strings.ToLower(strings.TrimSpace(p.PlatformTag))
		site := strings.ToLower(strings.TrimSpace(p.PlatformSiteID))
		if plat != "" {
			key := plat + ":" + site
			platformSiteCount[key]++
			if platformSiteCount[key] > 1 {
				res.RiskLevel = "high_association_risk"
				res.WarningMessage = fmt.Sprintf("高危关联风险：该设备(代理)将同时绑定 %d 个同平台同站点店铺(%s)，可能导致平台判定账号关联封店", platformSiteCount[key], key)
				return res
			}
		}
	}
	res.RiskLevel = "multi_site_notice"
	res.WarningMessage = fmt.Sprintf("提示：该设备(代理)将共绑定 %d 个店铺环境（如为同一主体的多站点账号可继续，否则请更换独立代理）", len(all))
	return res
}

func (s *Service) ListProxyBoundProfiles(ctx context.Context, actor ActorScope, proxyID string) ([]BoundProfileBrief, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, name, COALESCE(platform_tag, ''), COALESCE(platform_site_id, '')
		FROM cloud_profiles
		WHERE owner_type = ? AND owner_id = ? AND proxy_id = ? AND deleted_at IS NULL
		ORDER BY created_at DESC
	`, actor.Owner.OwnerType, actor.Owner.OwnerID, proxyID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []BoundProfileBrief{}
	for rows.Next() {
		var b BoundProfileBrief
		if err := rows.Scan(&b.ProfileID, &b.Name, &b.PlatformTag, &b.PlatformSiteID); err != nil {
			return nil, err
		}
		out = append(out, b)
	}
	return out, rows.Err()
}

func (s *Service) BindProfilesToProxy(ctx context.Context, actor ActorScope, proxyID string, profileIDs []string, acknowledgeRisk bool) (ProxyBindingRisk, error) {
	if err := requireWriteRole(actor); err != nil {
		return ProxyBindingRisk{}, err
	}
	existing, err := s.ListProxyBoundProfiles(ctx, actor, proxyID)
	if err != nil {
		return ProxyBindingRisk{}, err
	}
	incoming := make([]BoundProfileBrief, 0, len(profileIDs))
	for _, pid := range profileIDs {
		p, err := s.GetProfile(ctx, actor, pid)
		if err != nil {
			return ProxyBindingRisk{}, err
		}
		incoming = append(incoming, BoundProfileBrief{
			ProfileID:      p.ID,
			Name:           p.Name,
			PlatformTag:    derefString(p.PlatformTag),
			PlatformSiteID: derefString(p.PlatformSiteID),
		})
	}
	risk := EvaluateProxyAssociationRisk(proxyID, existing, incoming)
	if risk.RiskLevel == "high_association_risk" && !acknowledgeRisk {
		return risk, api.NewError("E_ASSOCIATION_RISK_CONFIRM_REQUIRED", risk.WarningMessage)
	}
	now := time.Now().UTC()
	for _, p := range incoming {
		if _, err := s.db.ExecContext(ctx, `
			UPDATE cloud_profiles SET proxy_id = ?, revision = revision + 1, updated_at = ?
			WHERE id = ? AND owner_type = ? AND owner_id = ? AND deleted_at IS NULL
		`, proxyID, now, p.ProfileID, actor.Owner.OwnerType, actor.Owner.OwnerID); err != nil {
			return risk, err
		}
		s.RecordProxyBindingHistory(ctx, actor, p.ProfileID, proxyID, "", "")
	}
	s.RecordAudit(ctx, actor, "proxy:bind-profiles", "proxy", proxyID,
		fmt.Sprintf("为代理设备绑定 %d 个店铺（风险级别：%s）", len(incoming), risk.RiskLevel),
		map[string]any{"profileIds": profileIDs, "riskLevel": risk.RiskLevel})
	return risk, nil
}

// ---------------------------------------------------------------------------
// 3. Store <-> Member Bidirectional Authorization (Cascading Additional Accounts)
// ---------------------------------------------------------------------------

type ProfileGrant struct {
	ID                        string `json:"id"`
	ProfileID                 string `json:"profileId"`
	UserID                    string `json:"userId"`
	IncludeAdditionalAccounts bool   `json:"includeAdditionalAccounts"`
	CanLaunch                 bool   `json:"canLaunch"`
	CanEdit                   bool   `json:"canEdit"`
	GrantedBy                 string `json:"grantedBy"`
	UpdatedAt                 string `json:"updatedAt"`
}

func (s *Service) GrantMembersToProfile(ctx context.Context, actor ActorScope, profileID string, userIDs []string, includeAdditional bool) ([]ProfileGrant, error) {
	if err := requireWriteRole(actor); err != nil {
		return nil, err
	}
	now := time.Now().UTC()
	incVal := 0
	if includeAdditional {
		incVal = 1
	}
	for _, uid := range userIDs {
		uid = strings.TrimSpace(uid)
		if uid == "" {
			continue
		}
		if _, err := s.db.ExecContext(ctx, `
			INSERT INTO cloud_profile_grants
				(id, owner_type, owner_id, profile_id, user_id, include_additional_accounts, can_launch, can_edit, granted_by, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?)
			ON DUPLICATE KEY UPDATE
				include_additional_accounts = VALUES(include_additional_accounts),
				granted_by = VALUES(granted_by),
				updated_at = VALUES(updated_at)
		`, uuid.NewString(), actor.Owner.OwnerType, actor.Owner.OwnerID, profileID, uid, incVal, actor.UserID, now, now); err != nil {
			return nil, err
		}
	}
	s.RecordAudit(ctx, actor, "profile:grant-members", "profile", profileID,
		fmt.Sprintf("为店铺授权 %d 名成员（同步附加账号：%v）", len(userIDs), includeAdditional),
		map[string]any{"userIds": userIDs, "includeAdditionalAccounts": includeAdditional})
	return s.ListProfileGrants(ctx, actor, profileID)
}

func (s *Service) GrantProfilesToMember(ctx context.Context, actor ActorScope, userID string, profileIDs []string, includeAdditional bool) ([]ProfileGrant, error) {
	if err := requireWriteRole(actor); err != nil {
		return nil, err
	}
	now := time.Now().UTC()
	incVal := 0
	if includeAdditional {
		incVal = 1
	}
	for _, pid := range profileIDs {
		pid = strings.TrimSpace(pid)
		if pid == "" {
			continue
		}
		if _, err := s.db.ExecContext(ctx, `
			INSERT INTO cloud_profile_grants
				(id, owner_type, owner_id, profile_id, user_id, include_additional_accounts, can_launch, can_edit, granted_by, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?)
			ON DUPLICATE KEY UPDATE
				include_additional_accounts = VALUES(include_additional_accounts),
				granted_by = VALUES(granted_by),
				updated_at = VALUES(updated_at)
		`, uuid.NewString(), actor.Owner.OwnerType, actor.Owner.OwnerID, pid, userID, incVal, actor.UserID, now, now); err != nil {
			return nil, err
		}
	}
	s.RecordAudit(ctx, actor, "member:grant-profiles", "member", userID,
		fmt.Sprintf("为成员授权 %d 个店铺（同步附加账号：%v）", len(profileIDs), includeAdditional),
		map[string]any{"profileIds": profileIDs, "includeAdditionalAccounts": includeAdditional})
	return s.ListMemberGrants(ctx, actor, userID)
}

func (s *Service) ListProfileGrants(ctx context.Context, actor ActorScope, profileID string) ([]ProfileGrant, error) {
	return s.queryGrants(ctx, `
		SELECT id, profile_id, user_id, include_additional_accounts, can_launch, can_edit, granted_by, updated_at
		FROM cloud_profile_grants
		WHERE owner_type = ? AND owner_id = ? AND profile_id = ?
		ORDER BY created_at ASC
	`, actor.Owner.OwnerType, actor.Owner.OwnerID, profileID)
}

func (s *Service) ListMemberGrants(ctx context.Context, actor ActorScope, userID string) ([]ProfileGrant, error) {
	return s.queryGrants(ctx, `
		SELECT id, profile_id, user_id, include_additional_accounts, can_launch, can_edit, granted_by, updated_at
		FROM cloud_profile_grants
		WHERE owner_type = ? AND owner_id = ? AND user_id = ?
		ORDER BY created_at ASC
	`, actor.Owner.OwnerType, actor.Owner.OwnerID, userID)
}

func (s *Service) queryGrants(ctx context.Context, q string, args ...any) ([]ProfileGrant, error) {
	rows, err := s.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []ProfileGrant{}
	for rows.Next() {
		var g ProfileGrant
		var inc, launch, edit int
		var updated time.Time
		if err := rows.Scan(&g.ID, &g.ProfileID, &g.UserID, &inc, &launch, &edit, &g.GrantedBy, &updated); err != nil {
			return nil, err
		}
		g.IncludeAdditionalAccounts = inc != 0
		g.CanLaunch = launch != 0
		g.CanEdit = edit != 0
		g.UpdatedAt = formatTime(updated)
		out = append(out, g)
	}
	return out, rows.Err()
}

// ---------------------------------------------------------------------------
// 4. Batch Import Stores (<= 300 rows, dry-run validation + max_profiles quota)
// ---------------------------------------------------------------------------

type BatchImportRow struct {
	RowNumber          int    `json:"rowNumber"`
	Platform           string `json:"platform"`
	Site               string `json:"site,omitempty"`
	StoreName          string `json:"storeName"`
	LoginAccount       string `json:"loginAccount,omitempty"`
	LoginPassword      string `json:"loginPassword,omitempty"`
	TOTPSecret         string `json:"totpSecret,omitempty"`
	AccountProtection  bool   `json:"accountProtection"`
	ProxyID            string `json:"proxyId,omitempty"`
	AuthorizedUserIDs  []string `json:"authorizedUserIds,omitempty"`
	MaxConcurrentUsers int    `json:"maxConcurrentUsers,omitempty"`
}

type BatchRowValidation struct {
	RowNumber int      `json:"rowNumber"`
	StoreName string   `json:"storeName"`
	Valid     bool     `json:"valid"`
	Errors    []string `json:"errors,omitempty"`
	Warnings  []string `json:"warnings,omitempty"`
}

type BatchValidationReport struct {
	TotalRows     int                  `json:"totalRows"`
	ValidRows     int                  `json:"validRows"`
	InvalidRows   int                  `json:"invalidRows"`
	QuotaExceeded bool                 `json:"quotaExceeded"`
	QuotaMessage  string               `json:"quotaMessage,omitempty"`
	Rows          []BatchRowValidation `json:"rows"`
}

// BatchImportTemplateCSV returns the UTF-8 BOM CSV template aligned with cross-border seller workflows.
func BatchImportTemplateCSV() string {
	return "\xef\xbb\xbf所属平台(必填),站点(如US/UK),店铺名称(必填),登录账号,登录密码,二步验证密钥(TOTP),账号保护(true/false),绑定代理ID,授权成员UserID(分号分隔),同时访问人数限制\n" +
		"tiktok,UK,英国POP-1号店,seller@example.com,,JBSWY3DPEHPK3PXP,true,,,1\n"
}

func ValidateBatchImportRows(rows []BatchImportRow, existingActiveProfiles int, maxProfilesQuota int) BatchValidationReport {
	report := BatchValidationReport{
		TotalRows: len(rows),
		Rows:      make([]BatchRowValidation, 0, len(rows)),
	}
	if len(rows) > MaxBatchImportRows {
		report.QuotaExceeded = true
		report.QuotaMessage = fmt.Sprintf("单次批量导入最多支持 %d 家店铺，当前文件包含 %d 条", MaxBatchImportRows, len(rows))
		return report
	}
	if maxProfilesQuota > 0 && existingActiveProfiles+len(rows) > maxProfilesQuota {
		report.QuotaExceeded = true
		report.QuotaMessage = fmt.Sprintf("超出套餐最大环境数配额（当前已有 %d + 待导入 %d > 上限 %d），请先升级套餐或扩容", existingActiveProfiles, len(rows), maxProfilesQuota)
	}

	proxyPlatformUsage := map[string]int{}
	for idx, r := range rows {
		num := r.RowNumber
		if num <= 0 {
			num = idx + 1
		}
		item := BatchRowValidation{RowNumber: num, StoreName: strings.TrimSpace(r.StoreName), Valid: true}
		if strings.TrimSpace(r.Platform) == "" {
			item.Valid = false
			item.Errors = append(item.Errors, "缺少必填项：所属平台")
		}
		if strings.TrimSpace(r.StoreName) == "" {
			item.Valid = false
			item.Errors = append(item.Errors, "缺少必填项：店铺名称")
		}
		if r.MaxConcurrentUsers < 0 || r.MaxConcurrentUsers > 50 {
			item.Valid = false
			item.Errors = append(item.Errors, "访问人数限制必须在 1~50 之间")
		}
		if pid := strings.TrimSpace(r.ProxyID); pid != "" && strings.TrimSpace(r.Platform) != "" {
			key := pid + "|" + strings.ToLower(strings.TrimSpace(r.Platform)) + "|" + strings.ToLower(strings.TrimSpace(r.Site))
			proxyPlatformUsage[key]++
			if proxyPlatformUsage[key] > 1 {
				item.Warnings = append(item.Warnings, "本批次内多条同平台同站点店铺绑定了同一代理，存在账号关联风险")
			}
		}
		if item.Valid {
			report.ValidRows++
		} else {
			report.InvalidRows++
		}
		report.Rows = append(report.Rows, item)
	}
	return report
}

func (s *Service) CountActiveProfiles(ctx context.Context, actor ActorScope) (int, error) {
	var count int
	err := s.db.QueryRowContext(ctx, `
		SELECT COUNT(1) FROM cloud_profiles
		WHERE owner_type = ? AND owner_id = ? AND deleted_at IS NULL
	`, actor.Owner.OwnerType, actor.Owner.OwnerID).Scan(&count)
	return count, err
}

func (s *Service) CommitBatchImport(ctx context.Context, actor ActorScope, rows []BatchImportRow, maxProfilesQuota int) (int, BatchValidationReport, error) {
	if err := requireWriteRole(actor); err != nil {
		return 0, BatchValidationReport{}, err
	}
	existing, err := s.CountActiveProfiles(ctx, actor)
	if err != nil {
		return 0, BatchValidationReport{}, err
	}
	report := ValidateBatchImportRows(rows, existing, maxProfilesQuota)
	if report.QuotaExceeded || report.InvalidRows > 0 {
		return 0, report, api.NewError("E_VALIDATION", "批量导入校验未通过，请修正错误行或检查套餐配额后重试")
	}

	created := 0
	for _, r := range rows {
		plat := strings.TrimSpace(r.Platform)
		site := strings.TrimSpace(r.Site)
		var proxyPtr *string
		if p := strings.TrimSpace(r.ProxyID); p != "" {
			proxyPtr = &p
		}
		prof, err := s.CreateProfile(ctx, actor, ProfileCreateInput{
			Name:           strings.TrimSpace(r.StoreName),
			PlatformTag:    &plat,
			PlatformSiteID: &site,
			ProxyID:        proxyPtr,
		})
		if err != nil {
			return created, report, err
		}
		maxConc := r.MaxConcurrentUsers
		if maxConc <= 0 {
			maxConc = 1
		}
		_, _ = s.SaveProfileGovernance(ctx, actor, prof.ID, r.AccountProtection, maxConc)
		if strings.TrimSpace(r.LoginAccount) != "" || strings.TrimSpace(r.TOTPSecret) != "" {
			prot := r.AccountProtection
			_, _ = s.UpsertAdditionalAccount(ctx, actor, prof.ID, AdditionalAccountInput{
				Label:             "主店铺登录账号",
				Platform:          plat,
				Username:          strings.TrimSpace(r.LoginAccount),
				Password:          r.LoginPassword,
				TOTPSecret:        r.TOTPSecret,
				AccountProtection: &prot,
			})
		}
		if len(r.AuthorizedUserIDs) > 0 {
			_, _ = s.GrantMembersToProfile(ctx, actor, prof.ID, r.AuthorizedUserIDs, true)
		}
		created++
	}
	s.RecordAudit(ctx, actor, "profile:batch-import", "workspace", actor.Owner.OwnerID,
		fmt.Sprintf("批量导入 %d 家店铺", created), map[string]any{"created": created})
	return created, report, nil
}

func derefString(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}
