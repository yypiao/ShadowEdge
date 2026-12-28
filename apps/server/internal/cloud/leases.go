package cloud

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"time"

	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
)

// ---------------------------------------------------------------------------
// Launch Tickets, Atomic Lease Acquisition & Launch Bundle
// ---------------------------------------------------------------------------

func (s *Service) IssueLaunchTicket(ctx context.Context, actor ActorScope, profileID string) (LaunchTicketResult, error) {
	if err := requireWriteRole(actor); err != nil {
		return LaunchTicketResult{}, err
	}
	profile, err := s.GetProfile(ctx, actor, profileID)
	if err != nil {
		return LaunchTicketResult{}, err
	}
	if profile.DeletedAt != nil {
		return LaunchTicketResult{}, api.NewError("E_PROFILE_NOT_FOUND", "回收站中的环境无法启动")
	}
	if err := s.entitlement.CheckProfileLaunch(ctx, actor.Owner, profile); err != nil {
		return LaunchTicketResult{}, err
	}
	if err := s.CheckLaunchSecurityGate(ctx, actor, profile.ID); err != nil {
		return LaunchTicketResult{}, err
	}
	if profile.Lease != nil && profile.Lease.Status == "active" {
		if profile.Lease.HolderDeviceID != actor.DeviceID || profile.Lease.HolderUserID != actor.UserID {
			return LaunchTicketResult{}, &api.Error{
				Code:    "E_LEASE_CONFLICT",
				Message: "该店铺正由 " + profile.Lease.HolderDisplayName + " (" + profile.Lease.HolderDeviceName + ") 运行中",
				Details: map[string]any{
					"holderDisplayName": profile.Lease.HolderDisplayName,
					"holderDeviceName":  profile.Lease.HolderDeviceName,
					"expiresAt":         profile.Lease.ExpiresAt,
				},
			}
		}
	}
	ticket, expiresAt, err := s.tickets.issue(ticketEntry{
		Kind:       ticketLaunch,
		Owner:      actor.Owner,
		UserID:     actor.UserID,
		DeviceID:   actor.DeviceID,
		ResourceID: profile.ID,
		ProfileID:  profile.ID,
	}, ticketTTL)
	if err != nil {
		return LaunchTicketResult{}, err
	}
	return LaunchTicketResult{
		ProfileID:    profile.ID,
		LaunchTicket: ticket,
		ExpiresAt:    formatTime(expiresAt),
	}, nil
}

func (s *Service) RedeemLaunchBundle(ctx context.Context, actor ActorScope, launchTicket string) (LaunchBundle, error) {
	entry, err := s.tickets.consume(launchTicket, ticketLaunch, actor.UserID)
	if err != nil {
		return LaunchBundle{}, err
	}
	if entry.Owner != actor.Owner {
		return LaunchBundle{}, api.NewError("E_PERMISSION_DENIED", "启动票据与当前工作空间不匹配")
	}
	profile, err := s.GetProfile(ctx, actor, entry.ProfileID)
	if err != nil {
		return LaunchBundle{}, err
	}
	if err := s.entitlement.CheckProfileLaunch(ctx, actor.Owner, profile); err != nil {
		return LaunchBundle{}, err
	}

	// 解析并解密本次启动引用的全部代理节点（主、备及全部前置链）
	proxyIDs := collectProfileProxyIDs(profile)
	resolvedProxies := make(map[string]ResolvedLaunchProxy, len(proxyIDs))
	now := time.Now().UTC()
	for _, proxyID := range proxyIDs {
		rp, err := s.resolveDecryptedProxy(ctx, actor.Owner, proxyID, now)
		if err != nil {
			return LaunchBundle{}, err
		}
		resolvedProxies[proxyID] = rp
	}

	// 原子抢占租约锁（事务内防并发双开）
	leaseTokenBuf := make([]byte, 32)
	if _, err := rand.Read(leaseTokenBuf); err != nil {
		return LaunchBundle{}, err
	}
	leaseToken := base64.RawURLEncoding.EncodeToString(leaseTokenBuf)
	leaseTokenHash := sha256Hex(leaseToken)
	expiresAt := now.Add(defaultLeaseTTL)

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return LaunchBundle{}, err
	}
	defer func() { _ = tx.Rollback() }()

	var holderUID, holderName, holderDev, holderDevName, leaseStatus string
	var existingExp time.Time
	err = tx.QueryRowContext(ctx,
		`SELECT holder_user_id, holder_display_name, holder_device_id, holder_device_name, status, expires_at
		 FROM cloud_profile_leases WHERE profile_id=? FOR UPDATE`, profile.ID).
		Scan(&holderUID, &holderName, &holderDev, &holderDevName, &leaseStatus, &existingExp)
	if err == nil {
		if leaseStatus == "active" && existingExp.After(now) && (holderUID != actor.UserID || holderDev != actor.DeviceID) {
			return LaunchBundle{}, &api.Error{
				Code:    "E_LEASE_CONFLICT",
				Message: "该店铺正由 " + holderName + " (" + holderDevName + ") 运行中",
				Details: map[string]any{"holderDisplayName": holderName, "holderDeviceName": holderDevName},
			}
		}
		_, err = tx.ExecContext(ctx,
			`UPDATE cloud_profile_leases
			 SET owner_type=?, owner_id=?, holder_user_id=?, holder_display_name=?, holder_device_id=?,
			     holder_device_name=?, lease_token_hash=?, profile_revision=?, acquired_at=?, heartbeat_at=?,
			     expires_at=?, status='active'
			 WHERE profile_id=?`,
			actor.Owner.OwnerType, actor.Owner.OwnerID, actor.UserID, actor.DisplayName, actor.DeviceID,
			actor.DeviceName, leaseTokenHash, profile.Revision, now, now, expiresAt, profile.ID)
	} else if errors.Is(err, sql.ErrNoRows) {
		_, err = tx.ExecContext(ctx,
			`INSERT INTO cloud_profile_leases
			 (profile_id, owner_type, owner_id, holder_user_id, holder_display_name, holder_device_id,
			  holder_device_name, lease_token_hash, profile_revision, acquired_at, heartbeat_at, expires_at, status)
			 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'active')`,
			profile.ID, actor.Owner.OwnerType, actor.Owner.OwnerID, actor.UserID, actor.DisplayName,
			actor.DeviceID, actor.DeviceName, leaseTokenHash, profile.Revision, now, now, expiresAt)
	}
	if err != nil {
		return LaunchBundle{}, err
	}
	_, _ = tx.ExecContext(ctx, `UPDATE cloud_profiles SET last_used_at=? WHERE id=?`, now, profile.ID)
	if err := tx.Commit(); err != nil {
		return LaunchBundle{}, err
	}

	var latestGen sql.NullInt64
	_ = s.db.QueryRowContext(ctx,
		`SELECT MAX(generation) FROM cloud_profile_states WHERE owner_type=? AND owner_id=? AND profile_id=?`,
		actor.Owner.OwnerType, actor.Owner.OwnerID, profile.ID).Scan(&latestGen)

	s.RecordAudit(ctx, actor, "profile:launch", "profile", profile.ID, "签发启动包并获取租约「"+profile.Name+"」", nil)
	return LaunchBundle{
		Profile:               profile,
		ResolvedProxies:       resolvedProxies,
		LeaseToken:            leaseToken,
		LeaseExpiresAt:        formatTime(expiresAt),
		LatestStateGeneration: latestGen.Int64,
	}, nil
}

func (s *Service) HeartbeatLease(ctx context.Context, actor ActorScope, profileID, leaseToken string) (LeaseHeartbeatResult, error) {
	now := time.Now().UTC()
	nextExp := now.Add(defaultLeaseTTL)
	var storedHash, status string
	var leaseRev, latestRev int64
	err := s.db.QueryRowContext(ctx,
		`SELECT l.lease_token_hash, l.status, l.profile_revision, p.revision
		 FROM cloud_profile_leases l
		 JOIN cloud_profiles p ON p.id = l.profile_id
		 WHERE l.profile_id=? AND l.owner_type=? AND l.owner_id=?`,
		profileID, actor.Owner.OwnerType, actor.Owner.OwnerID).Scan(&storedHash, &status, &leaseRev, &latestRev)
	if errors.Is(err, sql.ErrNoRows) {
		return LeaseHeartbeatResult{}, api.NewError("E_LEASE_NOT_FOUND", "运行租约已释放或不存在")
	}
	if err != nil {
		return LeaseHeartbeatResult{}, err
	}
	if storedHash != sha256Hex(leaseToken) {
		return LeaseHeartbeatResult{
			ProfileID: profileID, Status: "revoked", ExpiresAt: formatTime(now),
			ConfigOutdated: latestRev > leaseRev, LatestRevision: latestRev,
		}, nil
	}
	if status == "active" {
		_, _ = s.db.ExecContext(ctx,
			`UPDATE cloud_profile_leases SET heartbeat_at=?, expires_at=? WHERE profile_id=?`,
			now, nextExp, profileID)
	}
	return LeaseHeartbeatResult{
		ProfileID:      profileID,
		Status:         status,
		ExpiresAt:      formatTime(nextExp),
		ConfigOutdated: latestRev > leaseRev,
		LatestRevision: latestRev,
	}, nil
}

func (s *Service) ReleaseLease(ctx context.Context, actor ActorScope, profileID, leaseToken string) error {
	if leaseToken != "" {
		_, err := s.db.ExecContext(ctx,
			`DELETE FROM cloud_profile_leases WHERE profile_id=? AND owner_type=? AND owner_id=? AND lease_token_hash=?`,
			profileID, actor.Owner.OwnerType, actor.Owner.OwnerID, sha256Hex(leaseToken))
		return err
	}
	_, err := s.db.ExecContext(ctx,
		`DELETE FROM cloud_profile_leases WHERE profile_id=? AND owner_type=? AND owner_id=? AND holder_user_id=? AND holder_device_id=?`,
		profileID, actor.Owner.OwnerType, actor.Owner.OwnerID, actor.UserID, actor.DeviceID)
	return err
}

func (s *Service) ForceReleaseLease(ctx context.Context, actor ActorScope, profileID string) error {
	if err := requireAdminRole(actor); err != nil {
		return err
	}
	now := time.Now().UTC()
	res, err := s.db.ExecContext(ctx,
		`UPDATE cloud_profile_leases SET status='revoked', expires_at=? WHERE profile_id=? AND owner_type=? AND owner_id=?`,
		now, profileID, actor.Owner.OwnerType, actor.Owner.OwnerID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return api.NewError("E_LEASE_NOT_FOUND", "当前没有活跃租约")
	}
	s.RecordAudit(ctx, actor, "lease:force-release", "profile", profileID, "管理员强制释放运行租约", nil)
	return nil
}

func (s *Service) ListActiveLeases(ctx context.Context, actor ActorScope) ([]ProfileLease, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT profile_id, owner_type, owner_id, holder_user_id, holder_display_name,
		        holder_device_id, holder_device_name, profile_revision, acquired_at, heartbeat_at, expires_at, status
		 FROM cloud_profile_leases
		 WHERE owner_type=? AND owner_id=? AND status='active' AND expires_at > UTC_TIMESTAMP(3)
		 ORDER BY acquired_at DESC`,
		actor.Owner.OwnerType, actor.Owner.OwnerID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []ProfileLease{}
	for rows.Next() {
		var l ProfileLease
		var acq, hb, exp time.Time
		if err := rows.Scan(&l.ProfileID, &l.OwnerType, &l.OwnerID, &l.HolderUserID, &l.HolderDisplayName,
			&l.HolderDeviceID, &l.HolderDeviceName, &l.ProfileRevision, &acq, &hb, &exp, &l.Status); err != nil {
			return nil, err
		}
		l.AcquiredAt = formatTime(acq)
		l.HeartbeatAt = formatTime(hb)
		l.ExpiresAt = formatTime(exp)
		out = append(out, l)
	}
	return out, rows.Err()
}

// ---------------------------------------------------------------------------
// Zero-Exposure Autofill & Probe Tickets
// ---------------------------------------------------------------------------

func (s *Service) IssueAutofillTicket(ctx context.Context, actor ActorScope, accountID string) (AutofillTicketResult, error) {
	if err := requireWriteRole(actor); err != nil {
		return AutofillTicketResult{}, err
	}
	var profileID string
	err := s.db.QueryRowContext(ctx,
		`SELECT profile_id FROM cloud_accounts WHERE id=? AND owner_type=? AND owner_id=? AND deleted_at IS NULL`,
		accountID, actor.Owner.OwnerType, actor.Owner.OwnerID).Scan(&profileID)
	if errors.Is(err, sql.ErrNoRows) {
		return AutofillTicketResult{}, api.NewError("E_ACCOUNT_NOT_FOUND", "账号凭据不存在")
	}
	if err != nil {
		return AutofillTicketResult{}, err
	}
	ticket, expiresAt, err := s.tickets.issue(ticketEntry{
		Kind:       ticketAutofill,
		Owner:      actor.Owner,
		UserID:     actor.UserID,
		DeviceID:   actor.DeviceID,
		ResourceID: accountID,
		ProfileID:  profileID,
	}, ticketTTL)
	if err != nil {
		return AutofillTicketResult{}, err
	}
	return AutofillTicketResult{
		AccountID:      accountID,
		ProfileID:      profileID,
		AutofillTicket: ticket,
		ExpiresAt:      formatTime(expiresAt),
	}, nil
}

func (s *Service) RedeemAutofillPayload(ctx context.Context, actor ActorScope, autofillTicket string) (AutofillPayload, error) {
	entry, err := s.tickets.consume(autofillTicket, ticketAutofill, actor.UserID)
	if err != nil {
		return AutofillPayload{}, err
	}
	var profileID, siteOrigin, ct, wk, iv string
	var keyVersion int
	err = s.db.QueryRowContext(ctx,
		`SELECT profile_id, site_origin, secret_ciphertext, secret_wrapped_key, secret_iv, key_version
		 FROM cloud_accounts WHERE id=? AND owner_type=? AND owner_id=? AND deleted_at IS NULL`,
		entry.ResourceID, entry.Owner.OwnerType, entry.Owner.OwnerID).Scan(&profileID, &siteOrigin, &ct, &wk, &iv, &keyVersion)
	if errors.Is(err, sql.ErrNoRows) {
		return AutofillPayload{}, api.NewError("E_ACCOUNT_NOT_FOUND", "账号凭据不存在")
	}
	if err != nil {
		return AutofillPayload{}, err
	}
	aad := resourceAAD(entry.Owner.OwnerID, "account", entry.ResourceID, "account-secret")
	plain, err := s.vault.Open(SecretEnvelope{Ciphertext: ct, WrappedKey: wk, IV: iv, KeyVersion: keyVersion}, aad)
	if err != nil {
		return AutofillPayload{}, api.NewError("E_CRYPTO_UNSEAL_FAILED", "账号凭据解封失败")
	}
	var blob accountSecretBlob
	if err := json.Unmarshal(plain, &blob); err != nil {
		return AutofillPayload{}, api.NewError("E_CRYPTO_UNSEAL_FAILED", "账号凭据格式损坏")
	}
	now := time.Now().UTC()
	_, _ = s.db.ExecContext(ctx, `UPDATE cloud_accounts SET last_autofilled_at=? WHERE id=?`, now, entry.ResourceID)
	s.RecordAudit(ctx, actor, "account:autofill", "account", entry.ResourceID, "主进程兑换一次性代填票据（无明文暴露给 Web）", map[string]any{"profileId": profileID})
	return AutofillPayload{
		AccountID:  entry.ResourceID,
		ProfileID:  profileID,
		SiteOrigin: siteOrigin,
		Username:   blob.Username,
		Password:   blob.Password,
		TotpSecret: blob.TotpSecret,
	}, nil
}

func (s *Service) IssueProbeTicket(ctx context.Context, actor ActorScope, proxyID string) (ProbeTicketResult, error) {
	if _, err := s.GetProxy(ctx, actor, proxyID); err != nil {
		return ProbeTicketResult{}, err
	}
	ticket, expiresAt, err := s.tickets.issue(ticketEntry{
		Kind:       ticketProbe,
		Owner:      actor.Owner,
		UserID:     actor.UserID,
		DeviceID:   actor.DeviceID,
		ResourceID: proxyID,
	}, ticketTTL)
	if err != nil {
		return ProbeTicketResult{}, err
	}
	return ProbeTicketResult{ProxyID: proxyID, ProbeTicket: ticket, ExpiresAt: formatTime(expiresAt)}, nil
}

func (s *Service) RedeemProbeProxy(ctx context.Context, actor ActorScope, probeTicket string) (ResolvedLaunchProxy, error) {
	entry, err := s.tickets.consume(probeTicket, ticketProbe, actor.UserID)
	if err != nil {
		return ResolvedLaunchProxy{}, err
	}
	return s.resolveDecryptedProxy(ctx, entry.Owner, entry.ResourceID, time.Now().UTC())
}

func (s *Service) IssueProfileHealthCheckTicket(ctx context.Context, actor ActorScope, profileID string) (ProfileHealthCheckTicketResult, error) {
	profile, err := s.GetProfile(ctx, actor, profileID)
	if err != nil {
		return ProfileHealthCheckTicketResult{}, err
	}
	if profile.DeletedAt != nil {
		return ProfileHealthCheckTicketResult{}, api.NewError("E_PROFILE_NOT_FOUND", "回收站中的设备无法执行体检")
	}
	ticket, expiresAt, err := s.tickets.issue(ticketEntry{
		Kind:       ticketProfileCheck,
		Owner:      actor.Owner,
		UserID:     actor.UserID,
		DeviceID:   actor.DeviceID,
		ResourceID: profile.ID,
		ProfileID:  profile.ID,
	}, ticketTTL)
	if err != nil {
		return ProfileHealthCheckTicketResult{}, err
	}
	return ProfileHealthCheckTicketResult{
		ProfileID:   profile.ID,
		CheckTicket: ticket,
		ExpiresAt:   formatTime(expiresAt),
	}, nil
}

func (s *Service) RedeemProfileHealthCheckBundle(ctx context.Context, actor ActorScope, checkTicket string) (ProfileHealthCheckBundle, error) {
	entry, err := s.tickets.consume(checkTicket, ticketProfileCheck, actor.UserID)
	if err != nil {
		return ProfileHealthCheckBundle{}, err
	}
	if entry.Owner != actor.Owner {
		return ProfileHealthCheckBundle{}, api.NewError("E_PERMISSION_DENIED", "体检票据与当前工作空间不匹配")
	}
	profile, err := s.GetProfile(ctx, actor, entry.ProfileID)
	if err != nil {
		return ProfileHealthCheckBundle{}, err
	}
	proxyIDs := collectProfileProxyIDs(profile)
	resolvedProxies := make(map[string]ResolvedLaunchProxy, len(proxyIDs))
	proxyErrors := make(map[string]string)
	now := time.Now().UTC()
	for _, proxyID := range proxyIDs {
		rp, err := s.resolveDecryptedProxy(ctx, actor.Owner, proxyID, now)
		if err != nil {
			proxyErrors[proxyID] = err.Error()
			continue
		}
		resolvedProxies[proxyID] = rp
	}
	bundle := ProfileHealthCheckBundle{
		Profile:         profile,
		ResolvedProxies: resolvedProxies,
	}
	if len(proxyErrors) > 0 {
		bundle.ProxyErrors = proxyErrors
	}
	return bundle, nil
}

func (s *Service) resolveDecryptedProxy(ctx context.Context, owner OwnerScope, proxyID string, now time.Time) (ResolvedLaunchProxy, error) {
	var rp ResolvedLaunchProxy
	var username, ct, wk, iv, externalRef sql.NullString
	var keyVersion int
	var expiresAt sql.NullTime
	err := s.db.QueryRowContext(ctx,
		`SELECT id, label, protocol, host, port, username, secret_ciphertext, secret_wrapped_key, secret_iv,
		        key_version, provider, external_ref, source, expires_at
		 FROM cloud_proxies WHERE id=? AND owner_type=? AND owner_id=? AND deleted_at IS NULL`,
		proxyID, owner.OwnerType, owner.OwnerID).Scan(
		&rp.ID, &rp.Label, &rp.Protocol, &rp.Host, &rp.Port, &username, &ct, &wk, &iv,
		&keyVersion, &rp.Provider, &externalRef, &rp.Source, &expiresAt)
	if errors.Is(err, sql.ErrNoRows) {
		return ResolvedLaunchProxy{}, &api.Error{
			Code:    "E_PROXY_NOT_FOUND",
			Message: "引用的代理节点不存在",
			Details: map[string]any{"proxyId": proxyID},
		}
	}
	if err != nil {
		return ResolvedLaunchProxy{}, err
	}
	if expiresAt.Valid && now.After(expiresAt.Time) {
		return ResolvedLaunchProxy{}, api.NewError("E_PROXY_EXPIRED", "代理设备「"+rp.Label+"」已到期，请续费或更换线路")
	}
	rp.Username = nullStringPtr(username)
	rp.ExternalRef = nullStringPtr(externalRef)
	if ct.Valid && wk.Valid && iv.Valid {
		aad := resourceAAD(owner.OwnerID, "proxy", proxyID, "proxy-secret")
		plain, err := s.vault.Open(SecretEnvelope{Ciphertext: ct.String, WrappedKey: wk.String, IV: iv.String, KeyVersion: keyVersion}, aad)
		if err != nil {
			return ResolvedLaunchProxy{}, api.NewError("E_CRYPTO_UNSEAL_FAILED", "代理解封失败")
		}
		secret := string(plain)
		if rp.Provider == "clash-verge" {
			rp.ClashNodeConfig = &secret
		} else {
			rp.Password = &secret
		}
	}
	return rp, nil
}

func isBuiltinOrEmptyProxyID(id string) bool {
	return id == "" ||
		id == "__direct__" ||
		id == "__local_backup__" ||
		id == "builtin:direct" ||
		id == "builtin:local-proxy" ||
		id == "__system_proxy__"
}

func collectProfileProxyIDs(p Profile) []string {
	seen := map[string]struct{}{}
	out := []string{}
	add := func(id string) {
		if isBuiltinOrEmptyProxyID(id) {
			return
		}
		if _, ok := seen[id]; ok {
			return
		}
		seen[id] = struct{}{}
		out = append(out, id)
	}
	if p.ProxyID != nil && *p.ProxyID != "" && *p.ProxyID != "__direct__" && *p.ProxyID != "builtin:direct" {
		add(*p.ProxyID)
		for _, id := range p.ProxyUpstreamIDs {
			add(id)
		}
	}
	if p.BackupProxyID != nil && *p.BackupProxyID != "" {
		add(*p.BackupProxyID)
		for _, id := range p.BackupProxyUpstreamIDs {
			add(id)
		}
	}
	return out
}
