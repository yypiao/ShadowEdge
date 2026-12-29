package cloud

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
)

// ---------------------------------------------------------------------------
// Profiles (Authoritative Cloud Store Devices)
// ---------------------------------------------------------------------------

func (s *Service) ListProfiles(ctx context.Context, actor ActorScope, view string) ([]Profile, error) {
	s.EnsureLegacyBackfilled(ctx, actor)
	deletedClause := "p.deleted_at IS NULL"
	if view == "trash" {
		deletedClause = "p.deleted_at IS NOT NULL"
	}
	rows, err := s.db.QueryContext(ctx,
		`SELECT p.id, p.owner_type, p.owner_id, p.group_id, p.name, p.notes, p.platform_tag, p.platform_site_id,
		        p.tags_json, p.favorite, p.display_order, p.kernel, p.kernel_version, p.fingerprint_json,
		        p.appearance_json, p.startup_urls_json, p.proxy_id, p.proxy_upstream_ids_json,
		        p.backup_proxy_id, p.backup_proxy_upstream_ids_json, p.proxy_failover_json,
		        p.proxy_resource_routes_json, p.revision, p.billing_status, p.last_used_at, p.deleted_at,
		        p.created_at, p.updated_at,
		        COALESCE((SELECT MAX(s.generation) FROM cloud_profile_states s WHERE s.owner_type=p.owner_type AND s.owner_id=p.owner_id AND s.profile_id=p.id), 0),
		        l.holder_user_id, l.holder_display_name, l.holder_device_id, l.holder_device_name,
		        l.profile_revision, l.acquired_at, l.heartbeat_at, l.expires_at, l.status
		 FROM cloud_profiles p
		 LEFT JOIN cloud_profile_leases l
		   ON l.profile_id = p.id AND l.status = 'active' AND l.expires_at > UTC_TIMESTAMP(3)
		 WHERE p.owner_type=? AND p.owner_id=? AND `+deletedClause+`
		 ORDER BY p.display_order ASC, p.created_at DESC`,
		actor.Owner.OwnerType, actor.Owner.OwnerID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Profile{}
	for rows.Next() {
		p, err := scanProfileWithLease(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

func (s *Service) GetProfile(ctx context.Context, actor ActorScope, profileID string) (Profile, error) {
	row := s.db.QueryRowContext(ctx,
		`SELECT p.id, p.owner_type, p.owner_id, p.group_id, p.name, p.notes, p.platform_tag, p.platform_site_id,
		        p.tags_json, p.favorite, p.display_order, p.kernel, p.kernel_version, p.fingerprint_json,
		        p.appearance_json, p.startup_urls_json, p.proxy_id, p.proxy_upstream_ids_json,
		        p.backup_proxy_id, p.backup_proxy_upstream_ids_json, p.proxy_failover_json,
		        p.proxy_resource_routes_json, p.revision, p.billing_status, p.last_used_at, p.deleted_at,
		        p.created_at, p.updated_at,
		        COALESCE((SELECT MAX(s.generation) FROM cloud_profile_states s WHERE s.owner_type=p.owner_type AND s.owner_id=p.owner_id AND s.profile_id=p.id), 0),
		        l.holder_user_id, l.holder_display_name, l.holder_device_id, l.holder_device_name,
		        l.profile_revision, l.acquired_at, l.heartbeat_at, l.expires_at, l.status
		 FROM cloud_profiles p
		 LEFT JOIN cloud_profile_leases l
		   ON l.profile_id = p.id AND l.status = 'active' AND l.expires_at > UTC_TIMESTAMP(3)
		 WHERE p.id=? AND p.owner_type=? AND p.owner_id=?`,
		profileID, actor.Owner.OwnerType, actor.Owner.OwnerID)
	p, err := scanProfileWithLease(row)
	if errors.Is(err, sql.ErrNoRows) {
		return Profile{}, api.NewError("E_PROFILE_NOT_FOUND", "店铺环境不存在")
	}
	return p, err
}

func scanProfileWithLease(row rowScanner) (Profile, error) {
	var p Profile
	var groupID, notes, platformTag, platformSiteID, kernelVersion, proxyID, backupProxyID sql.NullString
	var tagsRaw, fpRaw, appearanceRaw, startupRaw, proxyUpRaw, backupUpRaw, failoverRaw, routesRaw []byte
	var lastUsed, deletedAt sql.NullTime
	var created, updated time.Time
	var leaseUser, leaseName, leaseDev, leaseDevName, leaseStatus sql.NullString
	var leaseRev sql.NullInt64
	var leaseAcq, leaseHb, leaseExp sql.NullTime

	err := row.Scan(
		&p.ID, &p.OwnerType, &p.OwnerID, &groupID, &p.Name, &notes, &platformTag, &platformSiteID,
		&tagsRaw, &p.Favorite, &p.DisplayOrder, &p.Kernel, &kernelVersion, &fpRaw,
		&appearanceRaw, &startupRaw, &proxyID, &proxyUpRaw,
		&backupProxyID, &backupUpRaw, &failoverRaw,
		&routesRaw, &p.Revision, &p.BillingStatus, &lastUsed, &deletedAt,
		&created, &updated, &p.LatestStateGeneration,
		&leaseUser, &leaseName, &leaseDev, &leaseDevName,
		&leaseRev, &leaseAcq, &leaseHb, &leaseExp, &leaseStatus,
	)
	if err != nil {
		return Profile{}, err
	}
	p.GroupID = nullStringPtr(groupID)
	p.Notes = nullStringPtr(notes)
	p.PlatformTag = nullStringPtr(platformTag)
	p.PlatformSiteID = nullStringPtr(platformSiteID)
	p.KernelVersion = nullStringPtr(kernelVersion)
	p.ProxyID = nullStringPtr(proxyID)
	p.BackupProxyID = nullStringPtr(backupProxyID)
	p.Tags = parseStringSlice(tagsRaw)
	p.StartupUrls = parseStringSlice(startupRaw)
	p.ProxyUpstreamIDs = parseStringSlice(proxyUpRaw)
	p.BackupProxyUpstreamIDs = parseStringSlice(backupUpRaw)
	p.Fingerprint = json.RawMessage(fpRaw)
	if len(appearanceRaw) > 0 && string(appearanceRaw) != "null" {
		p.Appearance = json.RawMessage(appearanceRaw)
	}
	if len(failoverRaw) > 0 && string(failoverRaw) != "null" {
		p.ProxyFailover = json.RawMessage(failoverRaw)
	}
	if len(routesRaw) > 0 {
		p.ProxyResourceRoutes = json.RawMessage(routesRaw)
	} else {
		p.ProxyResourceRoutes = json.RawMessage("[]")
	}
	p.LastUsedAt = formatNullTime(lastUsed)
	p.DeletedAt = formatNullTime(deletedAt)
	p.CreatedAt = formatTime(created)
	p.UpdatedAt = formatTime(updated)

	if leaseUser.Valid && leaseStatus.Valid {
		p.Lease = &ProfileLease{
			ProfileID:         p.ID,
			OwnerType:         p.OwnerType,
			OwnerID:           p.OwnerID,
			HolderUserID:      leaseUser.String,
			HolderDisplayName: leaseName.String,
			HolderDeviceID:    leaseDev.String,
			HolderDeviceName:  leaseDevName.String,
			ProfileRevision:   leaseRev.Int64,
			AcquiredAt:        formatTime(leaseAcq.Time),
			HeartbeatAt:       formatTime(leaseHb.Time),
			ExpiresAt:         formatTime(leaseExp.Time),
			Status:            leaseStatus.String,
		}
	}
	return p, nil
}

func (s *Service) CreateProfile(ctx context.Context, actor ActorScope, input ProfileCreateInput) (Profile, error) {
	if err := requireWriteRole(actor); err != nil {
		return Profile{}, err
	}
	if err := s.entitlement.CheckProfileCreate(ctx, actor.Owner); err != nil {
		return Profile{}, err
	}
	name := strings.TrimSpace(input.Name)
	if name == "" || len(name) > 160 {
		return Profile{}, api.NewError("E_PROFILE_INVALID", "环境名称不能为空且不能超过 160 字符")
	}
	if len(input.Fingerprint) == 0 || !json.Valid(input.Fingerprint) {
		return Profile{}, api.NewError("E_PROFILE_INVALID", "环境指纹画像无效")
	}
	id := strings.TrimSpace(input.ID)
	if id == "" {
		id = uuid.NewString()
	} else if _, err := uuid.Parse(id); err != nil {
		return Profile{}, api.NewError("E_INVALID_INPUT", "环境 ID 无效")
	}
	kernel := strings.TrimSpace(input.Kernel)
	if kernel == "" {
		kernel = "chromium-patched"
	}
	var maxOrder sql.NullInt64
	_ = s.db.QueryRowContext(ctx,
		`SELECT MAX(display_order) FROM cloud_profiles WHERE owner_type=? AND owner_id=?`,
		actor.Owner.OwnerType, actor.Owner.OwnerID).Scan(&maxOrder)
	displayOrder := int(maxOrder.Int64) + 1

	now := time.Now().UTC()
	routes := "[]"
	if len(input.ProxyResourceRoutes) > 0 && json.Valid(input.ProxyResourceRoutes) {
		routes = string(input.ProxyResourceRoutes)
	}
	var appearance, failover sql.NullString
	if len(input.Appearance) > 0 && json.Valid(input.Appearance) && string(input.Appearance) != "null" {
		appearance = sql.NullString{String: string(input.Appearance), Valid: true}
	}
	if len(input.ProxyFailover) > 0 && json.Valid(input.ProxyFailover) && string(input.ProxyFailover) != "null" {
		failover = sql.NullString{String: string(input.ProxyFailover), Valid: true}
	}

	_, err := s.db.ExecContext(ctx,
		`INSERT INTO cloud_profiles
		 (id, owner_type, owner_id, group_id, name, notes, platform_tag, platform_site_id,
		  tags_json, favorite, display_order, kernel, kernel_version, fingerprint_json,
		  appearance_json, startup_urls_json, proxy_id, proxy_upstream_ids_json,
		  backup_proxy_id, backup_proxy_upstream_ids_json, proxy_failover_json,
		  proxy_resource_routes_json, revision, billing_status, created_at, updated_at)
		 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,'active',?,?)`,
		id, actor.Owner.OwnerType, actor.Owner.OwnerID,
		optNullStr(input.GroupID), name, optNullStr(input.Notes), optNullStr(input.PlatformTag), optNullStr(input.PlatformSiteID),
		mustJSONString(input.Tags, "[]"), input.Favorite, displayOrder, kernel, optNullStr(input.KernelVersion),
		string(input.Fingerprint), appearance, mustJSONString(input.StartupUrls, "[]"),
		optNullStr(input.ProxyID), mustJSONString(input.ProxyUpstreamIDs, "[]"),
		optNullStr(input.BackupProxyID), mustJSONString(input.BackupProxyUpstreamIDs, "[]"),
		failover, routes, now, now)
	if err != nil {
		return Profile{}, err
	}
	s.RecordAudit(ctx, actor, "profile:create", "profile", id, "创建店铺环境「"+name+"」", nil)
	return s.GetProfile(ctx, actor, id)
}

func (s *Service) UpdateProfile(ctx context.Context, actor ActorScope, profileID string, patch ProfilePatchInput) (Profile, error) {
	if err := requireWriteRole(actor); err != nil {
		return Profile{}, err
	}
	current, err := s.GetProfile(ctx, actor, profileID)
	if err != nil {
		return Profile{}, err
	}
	if patch.Name != nil {
		trimmed := strings.TrimSpace(*patch.Name)
		if trimmed == "" || len(trimmed) > 160 {
			return Profile{}, api.NewError("E_PROFILE_INVALID", "环境名称无效")
		}
		current.Name = trimmed
	}
	if patch.ClearGroupID {
		current.GroupID = nil
	} else if patch.GroupID != nil {
		current.GroupID = patch.GroupID
	}
	if patch.Notes != nil {
		current.Notes = patch.Notes
	}
	if patch.PlatformTag != nil {
		current.PlatformTag = patch.PlatformTag
	}
	if patch.PlatformSiteID != nil {
		current.PlatformSiteID = patch.PlatformSiteID
	}
	if patch.Tags != nil {
		current.Tags = *patch.Tags
	}
	if patch.Favorite != nil {
		current.Favorite = *patch.Favorite
	}
	if patch.DisplayOrder != nil {
		current.DisplayOrder = *patch.DisplayOrder
	}
	if patch.KernelVersion != nil {
		current.KernelVersion = patch.KernelVersion
	}
	if len(patch.Fingerprint) > 0 && json.Valid(patch.Fingerprint) {
		current.Fingerprint = patch.Fingerprint
	}
	if len(patch.Appearance) > 0 && json.Valid(patch.Appearance) {
		current.Appearance = patch.Appearance
	}
	if patch.StartupUrls != nil {
		current.StartupUrls = *patch.StartupUrls
	}
	if patch.ClearProxyID {
		current.ProxyID = nil
	} else if patch.ProxyID != nil {
		current.ProxyID = patch.ProxyID
	}
	if patch.ProxyUpstreamIDs != nil {
		current.ProxyUpstreamIDs = *patch.ProxyUpstreamIDs
	}
	if patch.ClearBackupProxyID {
		current.BackupProxyID = nil
	} else if patch.BackupProxyID != nil {
		current.BackupProxyID = patch.BackupProxyID
	}
	if patch.BackupProxyUpstreamIDs != nil {
		current.BackupProxyUpstreamIDs = *patch.BackupProxyUpstreamIDs
	}
	if len(patch.ProxyFailover) > 0 && json.Valid(patch.ProxyFailover) {
		current.ProxyFailover = patch.ProxyFailover
	}
	if len(patch.ProxyResourceRoutes) > 0 && json.Valid(patch.ProxyResourceRoutes) {
		current.ProxyResourceRoutes = patch.ProxyResourceRoutes
	}

	now := time.Now().UTC()
	var appearance, failover sql.NullString
	if len(current.Appearance) > 0 && string(current.Appearance) != "null" {
		appearance = sql.NullString{String: string(current.Appearance), Valid: true}
	}
	if len(current.ProxyFailover) > 0 && string(current.ProxyFailover) != "null" {
		failover = sql.NullString{String: string(current.ProxyFailover), Valid: true}
	}
	routes := "[]"
	if len(current.ProxyResourceRoutes) > 0 {
		routes = string(current.ProxyResourceRoutes)
	}
	_, err = s.db.ExecContext(ctx,
		`UPDATE cloud_profiles
		 SET group_id=?, name=?, notes=?, platform_tag=?, platform_site_id=?, tags_json=?, favorite=?,
		     display_order=?, kernel_version=?, fingerprint_json=?, appearance_json=?, startup_urls_json=?,
		     proxy_id=?, proxy_upstream_ids_json=?, backup_proxy_id=?, backup_proxy_upstream_ids_json=?,
		     proxy_failover_json=?, proxy_resource_routes_json=?, revision=revision+1, updated_at=?
		 WHERE id=? AND owner_type=? AND owner_id=?`,
		optNullStr(current.GroupID), current.Name, optNullStr(current.Notes), optNullStr(current.PlatformTag),
		optNullStr(current.PlatformSiteID), mustJSONString(current.Tags, "[]"), current.Favorite,
		current.DisplayOrder, optNullStr(current.KernelVersion), string(current.Fingerprint), appearance,
		mustJSONString(current.StartupUrls, "[]"), optNullStr(current.ProxyID),
		mustJSONString(current.ProxyUpstreamIDs, "[]"), optNullStr(current.BackupProxyID),
		mustJSONString(current.BackupProxyUpstreamIDs, "[]"), failover, routes, now,
		profileID, actor.Owner.OwnerType, actor.Owner.OwnerID)
	if err != nil {
		return Profile{}, err
	}
	s.RecordAudit(ctx, actor, "profile:update", "profile", profileID, "更新店铺环境「"+current.Name+"」", nil)
	return s.GetProfile(ctx, actor, profileID)
}

func (s *Service) SoftDeleteProfile(ctx context.Context, actor ActorScope, profileID string) error {
	if err := requireWriteRole(actor); err != nil {
		return err
	}
	now := time.Now().UTC()
	res, err := s.db.ExecContext(ctx,
		`UPDATE cloud_profiles SET deleted_at=?, updated_at=? WHERE id=? AND owner_type=? AND owner_id=? AND deleted_at IS NULL`,
		now, now, profileID, actor.Owner.OwnerType, actor.Owner.OwnerID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return api.NewError("E_PROFILE_NOT_FOUND", "店铺环境不存在")
	}
	s.RecordAudit(ctx, actor, "profile:delete", "profile", profileID, "移入回收站", nil)
	return nil
}

func (s *Service) RestoreProfile(ctx context.Context, actor ActorScope, profileID string) (Profile, error) {
	if err := requireWriteRole(actor); err != nil {
		return Profile{}, err
	}
	now := time.Now().UTC()
	res, err := s.db.ExecContext(ctx,
		`UPDATE cloud_profiles SET deleted_at=NULL, updated_at=? WHERE id=? AND owner_type=? AND owner_id=? AND deleted_at IS NOT NULL`,
		now, profileID, actor.Owner.OwnerType, actor.Owner.OwnerID)
	if err != nil {
		return Profile{}, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return Profile{}, api.NewError("E_PROFILE_NOT_FOUND", "回收站中未找到该店铺环境")
	}
	s.RecordAudit(ctx, actor, "profile:restore", "profile", profileID, "从回收站恢复店铺环境", nil)
	return s.GetProfile(ctx, actor, profileID)
}

func (s *Service) PermanentDeleteProfile(ctx context.Context, actor ActorScope, profileID string) error {
	if err := requireAdminRole(actor); err != nil {
		return err
	}
	res, err := s.db.ExecContext(ctx,
		`DELETE FROM cloud_profiles WHERE id=? AND owner_type=? AND owner_id=?`,
		profileID, actor.Owner.OwnerType, actor.Owner.OwnerID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return api.NewError("E_PROFILE_NOT_FOUND", "店铺环境不存在")
	}
	_, _ = s.db.ExecContext(ctx, `DELETE FROM cloud_profile_leases WHERE profile_id=?`, profileID)
	s.RecordAudit(ctx, actor, "profile:delete-permanent", "profile", profileID, "彻底删除店铺环境", nil)
	return nil
}

// ---------------------------------------------------------------------------
// Accounts (Zero-Exposure Masked List + Envelope Encrypted Secret)
// ---------------------------------------------------------------------------

func (s *Service) ListAccounts(ctx context.Context, actor ActorScope, profileID string) ([]Account, error) {
	query := `SELECT id, owner_type, owner_id, profile_id, label, site_origin, username_masked,
	                 has_password, has_totp, has_passkey, last_autofilled_at, created_at, updated_at
	          FROM cloud_accounts
	          WHERE owner_type=? AND owner_id=? AND deleted_at IS NULL`
	args := []any{actor.Owner.OwnerType, actor.Owner.OwnerID}
	if profileID != "" {
		query += ` AND profile_id=?`
		args = append(args, profileID)
	}
	query += ` ORDER BY created_at DESC`
	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Account{}
	for rows.Next() {
		var a Account
		var lastFill sql.NullTime
		var created, updated time.Time
		if err := rows.Scan(&a.ID, &a.OwnerType, &a.OwnerID, &a.ProfileID, &a.Label, &a.SiteOrigin,
			&a.UsernameMasked, &a.HasPassword, &a.HasTotp, &a.HasPasskey, &lastFill, &created, &updated); err != nil {
			return nil, err
		}
		a.LastAutofilledAt = formatNullTime(lastFill)
		a.CreatedAt = formatTime(created)
		a.UpdatedAt = formatTime(updated)
		out = append(out, a)
	}
	return out, rows.Err()
}

func mergeAccountSecretBlob(existing *accountSecretBlob, inputUsername string, inputPassword, inputTotp *string) (accountSecretBlob, error) {
	blob := accountSecretBlob{}
	if existing != nil {
		blob = *existing
	}
	if u := strings.TrimSpace(inputUsername); u != "" {
		blob.Username = u
	}
	if blob.Username == "" {
		return accountSecretBlob{}, api.NewError("E_INVALID_INPUT", "凭据名称、所属环境、站点域名和用户名不能为空")
	}
	if inputPassword != nil && *inputPassword != "" {
		blob.Password = *inputPassword
	}
	if inputTotp != nil && strings.TrimSpace(*inputTotp) != "" {
		blob.TotpSecret = strings.TrimSpace(*inputTotp)
	}
	return blob, nil
}

func (s *Service) UpsertAccount(ctx context.Context, actor ActorScope, input AccountInput) (Account, error) {
	if err := requireWriteRole(actor); err != nil {
		return Account{}, err
	}
	label := strings.TrimSpace(input.Label)
	origin := strings.TrimSpace(input.SiteOrigin)
	username := strings.TrimSpace(input.Username)
	if label == "" || origin == "" || input.ProfileID == "" {
		return Account{}, api.NewError("E_INVALID_INPUT", "凭据名称、所属环境、站点域名和用户名不能为空")
	}
	id := strings.TrimSpace(input.ID)
	isUpdate := id != ""
	if id == "" {
		id = uuid.NewString()
	} else if _, err := uuid.Parse(id); err != nil {
		return Account{}, api.NewError("E_INVALID_INPUT", "凭据 ID 无效")
	}

	aad := resourceAAD(actor.Owner.OwnerID, "account", id, "account-secret")
	var existingBlob *accountSecretBlob
	if isUpdate {
		var ct, wk, iv string
		var keyVersion int
		err := s.db.QueryRowContext(ctx,
			`SELECT secret_ciphertext, secret_wrapped_key, secret_iv, key_version
			 FROM cloud_accounts WHERE id=? AND owner_type=? AND owner_id=?`,
			id, actor.Owner.OwnerType, actor.Owner.OwnerID).Scan(&ct, &wk, &iv, &keyVersion)
		if err == nil {
			plain, openErr := s.vault.Open(SecretEnvelope{
				Ciphertext: ct, WrappedKey: wk, IV: iv, KeyVersion: keyVersion,
			}, aad)
			if openErr != nil {
				return Account{}, api.NewError("E_CRYPTO_UNSEAL_FAILED", "已有账号凭据解封失败")
			}
			var decoded accountSecretBlob
			if unmarshalErr := json.Unmarshal(plain, &decoded); unmarshalErr != nil {
				return Account{}, api.NewError("E_CRYPTO_UNSEAL_FAILED", "已有账号凭据格式损坏")
			}
			existingBlob = &decoded
		} else if !errors.Is(err, sql.ErrNoRows) {
			return Account{}, err
		}
	}

	blob, err := mergeAccountSecretBlob(existingBlob, username, input.Password, input.TotpSecret)
	if err != nil {
		return Account{}, err
	}
	rawBlob, err := json.Marshal(blob)
	if err != nil {
		return Account{}, err
	}
	env, err := s.vault.Seal(rawBlob, aad)
	if err != nil {
		return Account{}, err
	}
	masked := maskUsername(blob.Username)
	now := time.Now().UTC()
	_, err = s.db.ExecContext(ctx,
		`INSERT INTO cloud_accounts
		 (id, owner_type, owner_id, profile_id, label, site_origin, username_masked,
		  secret_ciphertext, secret_wrapped_key, secret_iv, key_version, has_password, has_totp, created_at, updated_at)
		 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
		 ON DUPLICATE KEY UPDATE
		   label=VALUES(label), site_origin=VALUES(site_origin), username_masked=VALUES(username_masked),
		   secret_ciphertext=VALUES(secret_ciphertext), secret_wrapped_key=VALUES(secret_wrapped_key),
		   secret_iv=VALUES(secret_iv), has_password=VALUES(has_password), has_totp=VALUES(has_totp),
		   deleted_at=NULL, updated_at=VALUES(updated_at)`,
		id, actor.Owner.OwnerType, actor.Owner.OwnerID, input.ProfileID, label, origin, masked,
		env.Ciphertext, env.WrappedKey, env.IV, env.KeyVersion, blob.Password != "", blob.TotpSecret != "", now, now)
	if err != nil {
		return Account{}, err
	}
	s.RecordAudit(ctx, actor, "account:upsert", "account", id, "保存账号凭据「"+label+"」", map[string]any{"profileId": input.ProfileID})
	return Account{
		ID: id, OwnerType: actor.Owner.OwnerType, OwnerID: actor.Owner.OwnerID,
		ProfileID: input.ProfileID, Label: label, SiteOrigin: origin,
		UsernameMasked: masked, HasPassword: blob.Password != "", HasTotp: blob.TotpSecret != "",
		CreatedAt: formatTime(now), UpdatedAt: formatTime(now),
	}, nil
}

func (s *Service) DeleteAccount(ctx context.Context, actor ActorScope, accountID string) error {
	if err := requireWriteRole(actor); err != nil {
		return err
	}
	now := time.Now().UTC()
	res, err := s.db.ExecContext(ctx,
		`UPDATE cloud_accounts SET deleted_at=?, updated_at=? WHERE id=? AND owner_type=? AND owner_id=? AND deleted_at IS NULL`,
		now, now, accountID, actor.Owner.OwnerType, actor.Owner.OwnerID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return api.NewError("E_ACCOUNT_NOT_FOUND", "账号凭据不存在")
	}
	s.RecordAudit(ctx, actor, "account:delete", "account", accountID, "删除账号凭据", nil)
	return nil
}

// ---------------------------------------------------------------------------
// RPA Workflows
// ---------------------------------------------------------------------------

func (s *Service) ListRpaWorkflows(ctx context.Context, actor ActorScope) ([]RpaWorkflow, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT id, owner_type, owner_id, name, description, version, definition_json, created_at, updated_at
		 FROM cloud_rpa_workflows
		 WHERE owner_type=? AND owner_id=? AND deleted_at IS NULL
		 ORDER BY updated_at DESC`,
		actor.Owner.OwnerType, actor.Owner.OwnerID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []RpaWorkflow{}
	for rows.Next() {
		var w RpaWorkflow
		var desc sql.NullString
		var def []byte
		var created, updated time.Time
		if err := rows.Scan(&w.ID, &w.OwnerType, &w.OwnerID, &w.Name, &desc, &w.Version, &def, &created, &updated); err != nil {
			return nil, err
		}
		w.Description = nullStringPtr(desc)
		w.Definition = json.RawMessage(def)
		w.CreatedAt = formatTime(created)
		w.UpdatedAt = formatTime(updated)
		out = append(out, w)
	}
	return out, rows.Err()
}

func (s *Service) SaveRpaWorkflow(ctx context.Context, actor ActorScope, input RpaWorkflowInput) (RpaWorkflow, error) {
	if err := requireWriteRole(actor); err != nil {
		return RpaWorkflow{}, err
	}
	name := strings.TrimSpace(input.Name)
	if name == "" || len(input.Definition) == 0 || !json.Valid(input.Definition) {
		return RpaWorkflow{}, api.NewError("E_RPA_INVALID_INPUT", "工作流名称与定义不能为空")
	}
	id := strings.TrimSpace(input.ID)
	if id == "" {
		id = uuid.NewString()
	} else if _, err := uuid.Parse(id); err != nil {
		return RpaWorkflow{}, api.NewError("E_INVALID_INPUT", "工作流 ID 无效")
	}
	now := time.Now().UTC()
	_, err := s.db.ExecContext(ctx,
		`INSERT INTO cloud_rpa_workflows (id, owner_type, owner_id, name, description, version, definition_json, created_at, updated_at)
		 VALUES (?,?,?,?,?,1,?,?,?)
		 ON DUPLICATE KEY UPDATE name=VALUES(name), description=VALUES(description), version=version+1,
		   definition_json=VALUES(definition_json), deleted_at=NULL, updated_at=VALUES(updated_at)`,
		id, actor.Owner.OwnerType, actor.Owner.OwnerID, name, optNullStr(input.Description), string(input.Definition), now, now)
	if err != nil {
		return RpaWorkflow{}, err
	}
	s.RecordAudit(ctx, actor, "rpa:save", "rpa_workflow", id, "保存自动化工作流「"+name+"」", nil)
	return RpaWorkflow{
		ID: id, OwnerType: actor.Owner.OwnerType, OwnerID: actor.Owner.OwnerID,
		Name: name, Description: input.Description, Version: 1, Definition: input.Definition,
		CreatedAt: formatTime(now), UpdatedAt: formatTime(now),
	}, nil
}

func (s *Service) DeleteRpaWorkflow(ctx context.Context, actor ActorScope, workflowID string) error {
	if err := requireWriteRole(actor); err != nil {
		return err
	}
	now := time.Now().UTC()
	res, err := s.db.ExecContext(ctx,
		`UPDATE cloud_rpa_workflows SET deleted_at=?, updated_at=? WHERE id=? AND owner_type=? AND owner_id=? AND deleted_at IS NULL`,
		now, now, workflowID, actor.Owner.OwnerType, actor.Owner.OwnerID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return api.NewError("E_RPA_WORKFLOW_NOT_FOUND", "工作流不存在")
	}
	s.RecordAudit(ctx, actor, "rpa:delete", "rpa_workflow", workflowID, "删除自动化工作流", nil)
	return nil
}

func optNullStr(ptr *string) sql.NullString {
	if ptr == nil || strings.TrimSpace(*ptr) == "" {
		return sql.NullString{}
	}
	return sql.NullString{String: strings.TrimSpace(*ptr), Valid: true}
}
