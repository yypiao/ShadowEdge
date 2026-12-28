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

const (
	timeLayout      = "2006-01-02T15:04:05.000Z"
	genesisPrevHash = "0000000000000000000000000000000000000000000000000000000000000000"
	defaultLeaseTTL = 90 * time.Second
	ticketTTL       = 30 * time.Second
)

type Service struct {
	db              *sql.DB
	vault           *SecretVault
	tickets         *ticketStore
	entitlement     EntitlementChecker
	legacyKeyOpener LegacyWorkspaceKeyOpener
}

func NewService(db *sql.DB, vault *SecretVault) *Service {
	return &Service{
		db:          db,
		vault:       vault,
		tickets:     newTicketStore(),
		entitlement: defaultEntitlementChecker{},
	}
}

func (s *Service) WithLegacyKeyOpener(opener LegacyWorkspaceKeyOpener) *Service {
	s.legacyKeyOpener = opener
	return s
}

func formatTime(t time.Time) string { return t.UTC().Format(timeLayout) }

func formatNullTime(nt sql.NullTime) *string {
	if !nt.Valid {
		return nil
	}
	v := formatTime(nt.Time)
	return &v
}

func nullStringPtr(ns sql.NullString) *string {
	if !ns.Valid || ns.String == "" {
		return nil
	}
	v := ns.String
	return &v
}

func mustJSONString(v any, fallback string) string {
	if v == nil {
		return fallback
	}
	raw, err := json.Marshal(v)
	if err != nil || string(raw) == "null" {
		return fallback
	}
	return string(raw)
}

func parseStringSlice(raw []byte) []string {
	var out []string
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &out)
	}
	if out == nil {
		return []string{}
	}
	return out
}

// ---------------------------------------------------------------------------
// Audit Hash Chain
// ---------------------------------------------------------------------------

func (s *Service) RecordAudit(ctx context.Context, actor ActorScope, action, targetType, targetID, detail string, metadata any) {
	now := time.Now().UTC()
	id := uuid.NewString()
	prevHash := genesisPrevHash
	_ = s.db.QueryRowContext(ctx,
		`SELECT event_hash FROM cloud_audit_events WHERE owner_type=? AND owner_id=? ORDER BY created_at DESC LIMIT 1`,
		actor.Owner.OwnerType, actor.Owner.OwnerID).Scan(&prevHash)

	var metaStr sql.NullString
	if metadata != nil {
		if raw, err := json.Marshal(metadata); err == nil && string(raw) != "null" {
			metaStr = sql.NullString{String: string(raw), Valid: true}
		}
	}
	var targetNull sql.NullString
	if targetID != "" {
		targetNull = sql.NullString{String: targetID, Valid: true}
	}
	var actorUserNull sql.NullString
	if actor.UserID != "" {
		actorUserNull = sql.NullString{String: actor.UserID, Valid: true}
	}
	eventHash := sha256Hex(prevHash, id, actor.Owner.OwnerType, actor.Owner.OwnerID, action, targetType, targetID, detail, formatTime(now))
	_, _ = s.db.ExecContext(ctx,
		`INSERT INTO cloud_audit_events
		 (id, owner_type, owner_id, actor_user_id, actor_display_name, action, target_type, target_id, detail, metadata_json, prev_hash, event_hash, created_at)
		 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		id, actor.Owner.OwnerType, actor.Owner.OwnerID, actorUserNull, actor.DisplayName,
		action, targetType, targetNull, detail, metaStr, prevHash, eventHash, now)
}

func (s *Service) ListAuditEvents(ctx context.Context, actor ActorScope, limit int) ([]AuditEvent, error) {
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	rows, err := s.db.QueryContext(ctx,
		`SELECT id, owner_type, owner_id, actor_user_id, actor_display_name, action, target_type, target_id,
		        detail, metadata_json, prev_hash, event_hash, created_at
		 FROM cloud_audit_events
		 WHERE owner_type=? AND owner_id=?
		 ORDER BY created_at DESC LIMIT ?`,
		actor.Owner.OwnerType, actor.Owner.OwnerID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := []AuditEvent{}
	for rows.Next() {
		var e AuditEvent
		var actorUID, targetID sql.NullString
		var meta []byte
		var created time.Time
		if err := rows.Scan(&e.ID, &e.OwnerType, &e.OwnerID, &actorUID, &e.ActorDisplayName,
			&e.Action, &e.TargetType, &targetID, &e.Detail, &meta, &e.PrevHash, &e.EventHash, &created); err != nil {
			return nil, err
		}
		e.ActorUserID = nullStringPtr(actorUID)
		e.TargetID = nullStringPtr(targetID)
		if len(meta) > 0 && string(meta) != "null" {
			e.Metadata = json.RawMessage(meta)
		}
		e.CreatedAt = formatTime(created)
		result = append(result, e)
	}
	return result, rows.Err()
}

// ---------------------------------------------------------------------------
// Profile Groups
// ---------------------------------------------------------------------------

func (s *Service) ListGroups(ctx context.Context, actor ActorScope) ([]ProfileGroup, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT id, owner_type, owner_id, name, color, sort_order, created_at, updated_at
		 FROM cloud_profile_groups
		 WHERE owner_type=? AND owner_id=? AND deleted_at IS NULL
		 ORDER BY sort_order ASC, created_at ASC`,
		actor.Owner.OwnerType, actor.Owner.OwnerID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []ProfileGroup{}
	for rows.Next() {
		var g ProfileGroup
		var color sql.NullString
		var created, updated time.Time
		if err := rows.Scan(&g.ID, &g.OwnerType, &g.OwnerID, &g.Name, &color, &g.SortOrder, &created, &updated); err != nil {
			return nil, err
		}
		g.Color = nullStringPtr(color)
		g.CreatedAt = formatTime(created)
		g.UpdatedAt = formatTime(updated)
		out = append(out, g)
	}
	return out, rows.Err()
}

func (s *Service) SaveGroup(ctx context.Context, actor ActorScope, input ProfileGroupInput) (ProfileGroup, error) {
	if err := requireWriteRole(actor); err != nil {
		return ProfileGroup{}, err
	}
	name := strings.TrimSpace(input.Name)
	if name == "" || len(name) > 120 {
		return ProfileGroup{}, api.NewError("E_INVALID_INPUT", "分组名称不能为空且不能超过 120 字符")
	}
	now := time.Now().UTC()
	id := strings.TrimSpace(input.ID)
	if id == "" {
		id = uuid.NewString()
	} else if _, err := uuid.Parse(id); err != nil {
		return ProfileGroup{}, api.NewError("E_INVALID_INPUT", "分组 ID 无效")
	}
	var color sql.NullString
	if input.Color != nil && strings.TrimSpace(*input.Color) != "" {
		color = sql.NullString{String: strings.TrimSpace(*input.Color), Valid: true}
	}
	_, err := s.db.ExecContext(ctx,
		`INSERT INTO cloud_profile_groups (id, owner_type, owner_id, name, color, sort_order, created_at, updated_at)
		 VALUES (?,?,?,?,?,?,?,?)
		 ON DUPLICATE KEY UPDATE name=VALUES(name), color=VALUES(color), sort_order=VALUES(sort_order), deleted_at=NULL, updated_at=VALUES(updated_at)`,
		id, actor.Owner.OwnerType, actor.Owner.OwnerID, name, color, input.SortOrder, now, now)
	if err != nil {
		return ProfileGroup{}, err
	}
	s.RecordAudit(ctx, actor, "group:save", "group", id, "保存分组「"+name+"」", nil)
	return ProfileGroup{
		ID: id, OwnerType: actor.Owner.OwnerType, OwnerID: actor.Owner.OwnerID,
		Name: name, Color: nullStringPtr(color), SortOrder: input.SortOrder,
		CreatedAt: formatTime(now), UpdatedAt: formatTime(now),
	}, nil
}

func (s *Service) DeleteGroup(ctx context.Context, actor ActorScope, groupID string) error {
	if err := requireWriteRole(actor); err != nil {
		return err
	}
	now := time.Now().UTC()
	res, err := s.db.ExecContext(ctx,
		`UPDATE cloud_profile_groups SET deleted_at=?, updated_at=? WHERE id=? AND owner_type=? AND owner_id=? AND deleted_at IS NULL`,
		now, now, groupID, actor.Owner.OwnerType, actor.Owner.OwnerID)
	if err != nil {
		return err
	}
	affected, _ := res.RowsAffected()
	if affected == 0 {
		return api.NewError("E_PROFILE_GROUP_NOT_FOUND", "分组不存在")
	}
	_, _ = s.db.ExecContext(ctx,
		`UPDATE cloud_profiles SET group_id=NULL, revision=revision+1, updated_at=? WHERE group_id=? AND owner_type=? AND owner_id=?`,
		now, groupID, actor.Owner.OwnerType, actor.Owner.OwnerID)
	s.RecordAudit(ctx, actor, "group:delete", "group", groupID, "删除环境分组", nil)
	return nil
}

// ---------------------------------------------------------------------------
// Proxies (with Managed Envelope Encryption + Commercialization Fields)
// ---------------------------------------------------------------------------

func (s *Service) ListProxies(ctx context.Context, actor ActorScope) ([]Proxy, error) {
	s.EnsureLegacyBackfilled(ctx, actor)
	rows, err := s.db.QueryContext(ctx,
		`SELECT id, owner_type, owner_id, label, protocol, host, port, username,
		        secret_ciphertext IS NOT NULL, source, secret_visible, expires_at, provider_ref,
		        provider, external_ref, tags_json, last_health_json, last_checked_at, created_at, updated_at
		 FROM cloud_proxies
		 WHERE owner_type=? AND owner_id=? AND deleted_at IS NULL
		 ORDER BY created_at DESC`,
		actor.Owner.OwnerType, actor.Owner.OwnerID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Proxy{}
	for rows.Next() {
		px, err := scanProxy(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, px)
	}
	return out, rows.Err()
}

type rowScanner interface {
	Scan(dest ...any) error
}

func scanProxy(row rowScanner) (Proxy, error) {
	var px Proxy
	var username, providerRef, externalRef sql.NullString
	var expiresAt, lastChecked sql.NullTime
	var tagsRaw, healthRaw []byte
	var created, updated time.Time
	err := row.Scan(
		&px.ID, &px.OwnerType, &px.OwnerID, &px.Label, &px.Protocol, &px.Host, &px.Port,
		&username, &px.HasSecret, &px.Source, &px.SecretVisible, &expiresAt, &providerRef,
		&px.Provider, &externalRef, &tagsRaw, &healthRaw, &lastChecked, &created, &updated,
	)
	if err != nil {
		return Proxy{}, err
	}
	px.Username = nullStringPtr(username)
	px.ExpiresAt = formatNullTime(expiresAt)
	px.ProviderRef = nullStringPtr(providerRef)
	px.ExternalRef = nullStringPtr(externalRef)
	px.Tags = parseStringSlice(tagsRaw)
	if len(healthRaw) > 0 && string(healthRaw) != "null" {
		px.LastHealth = json.RawMessage(healthRaw)
	}
	px.LastCheckedAt = formatNullTime(lastChecked)
	px.CreatedAt = formatTime(created)
	px.UpdatedAt = formatTime(updated)
	return px, nil
}

func (s *Service) UpsertProxy(ctx context.Context, actor ActorScope, input ProxyInput) (Proxy, error) {
	if err := requireWriteRole(actor); err != nil {
		return Proxy{}, err
	}
	label := strings.TrimSpace(input.Label)
	host := strings.TrimSpace(input.Host)
	protocol := strings.ToLower(strings.TrimSpace(input.Protocol))
	provider := strings.TrimSpace(input.Provider)
	if provider == "" {
		provider = "manual"
	}
	isClash := provider == "clash-verge"
	if label == "" || host == "" || input.Port > 65535 || (!isClash && input.Port < 1) || (isClash && input.Port < 0) {
		return Proxy{}, api.NewError("E_PROXY_INVALID", "代理名称、主机和端口必须有效")
	}
	if isClash && (input.ExternalRef == nil || strings.TrimSpace(*input.ExternalRef) == "") {
		return Proxy{}, api.NewError("E_PROXY_INVALID", "Clash 节点必须包含有效的节点名称引用")
	}
	switch protocol {
	case "http", "https", "socks5", "ssh", "wireguard":
	default:
		return Proxy{}, api.NewError("E_PROXY_INVALID", "不支持的代理协议")
	}
	source := strings.TrimSpace(input.Source)
	if source == "" {
		source = "byo"
	}
	secretVisible := true
	if input.SecretVisible != nil {
		secretVisible = *input.SecretVisible
	} else if source == "managed" {
		secretVisible = false
	}

	id := strings.TrimSpace(input.ID)
	isUpdate := false
	if id == "" && isClash {
		// 同一归属下同名 Clash 节点自动按 external_ref 去重并原位更新，避免并发或重复导入产生冗余记录。
		extRef := strings.TrimSpace(*input.ExternalRef)
		var existingID string
		err := s.db.QueryRowContext(ctx,
			`SELECT id FROM cloud_proxies
			 WHERE owner_type=? AND owner_id=? AND provider='clash-verge' AND external_ref=? AND deleted_at IS NULL
			 ORDER BY (secret_ciphertext IS NOT NULL) DESC, updated_at DESC
			 LIMIT 1`,
			actor.Owner.OwnerType, actor.Owner.OwnerID, extRef).Scan(&existingID)
		if err == nil && existingID != "" {
			id = existingID
			isUpdate = true
		} else if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return Proxy{}, err
		}
	}
	if id == "" {
		id = uuid.NewString()
	} else if !isUpdate {
		if _, err := uuid.Parse(id); err != nil {
			return Proxy{}, api.NewError("E_INVALID_INPUT", "代理 ID 无效")
		}
		var existingSource string
		err := s.db.QueryRowContext(ctx,
			`SELECT source FROM cloud_proxies WHERE id=? AND owner_type=? AND owner_id=? AND deleted_at IS NULL`,
			id, actor.Owner.OwnerType, actor.Owner.OwnerID).Scan(&existingSource)
		if err == nil {
			isUpdate = true
			if existingSource == "managed" && actor.Role != "owner" {
				return Proxy{}, api.NewError("E_PROXY_SECRET_HIDDEN", "平台托管设备不支持直接修改连接参数")
			}
		} else if !errors.Is(err, sql.ErrNoRows) {
			return Proxy{}, err
		}
	}

	var ct, wk, iv sql.NullString
	keyVersion := 1
	secretPlain := ""
	if isClash && input.ClashNodeConfig != nil && strings.TrimSpace(*input.ClashNodeConfig) != "" {
		secretPlain = strings.TrimSpace(*input.ClashNodeConfig)
	} else if input.Password != nil && *input.Password != "" {
		secretPlain = *input.Password
	}
	if secretPlain != "" {
		aad := resourceAAD(actor.Owner.OwnerID, "proxy", id, "proxy-secret")
		env, err := s.vault.Seal([]byte(secretPlain), aad)
		if err != nil {
			return Proxy{}, err
		}
		ct = sql.NullString{String: env.Ciphertext, Valid: true}
		wk = sql.NullString{String: env.WrappedKey, Valid: true}
		iv = sql.NullString{String: env.IV, Valid: true}
		keyVersion = env.KeyVersion
	}

	var username, providerRef, externalRef sql.NullString
	if input.Username != nil && strings.TrimSpace(*input.Username) != "" {
		username = sql.NullString{String: strings.TrimSpace(*input.Username), Valid: true}
	}
	if input.ProviderRef != nil && strings.TrimSpace(*input.ProviderRef) != "" {
		providerRef = sql.NullString{String: strings.TrimSpace(*input.ProviderRef), Valid: true}
	}
	if input.ExternalRef != nil && strings.TrimSpace(*input.ExternalRef) != "" {
		externalRef = sql.NullString{String: strings.TrimSpace(*input.ExternalRef), Valid: true}
	}
	var expiresAt sql.NullTime
	if input.ExpiresAt != nil && strings.TrimSpace(*input.ExpiresAt) != "" {
		parsed, err := time.Parse(time.RFC3339, strings.TrimSpace(*input.ExpiresAt))
		if err != nil {
			return Proxy{}, api.NewError("E_INVALID_INPUT", "代理过期时间格式无效")
		}
		expiresAt = sql.NullTime{Time: parsed.UTC(), Valid: true}
	}

	now := time.Now().UTC()
	tagsJSON := mustJSONString(input.Tags, "[]")
	if isUpdate {
		if ct.Valid {
			_, err := s.db.ExecContext(ctx,
				`UPDATE cloud_proxies
				 SET label=?, protocol=?, host=?, port=?, username=?, secret_ciphertext=?, secret_wrapped_key=?, secret_iv=?,
				     key_version=?, provider=?, external_ref=?, tags_json=?, updated_at=?
				 WHERE id=? AND owner_type=? AND owner_id=?`,
				label, protocol, host, input.Port, username, ct, wk, iv, keyVersion, provider, externalRef, tagsJSON, now,
				id, actor.Owner.OwnerType, actor.Owner.OwnerID)
			if err != nil {
				return Proxy{}, err
			}
		} else {
			_, err := s.db.ExecContext(ctx,
				`UPDATE cloud_proxies
				 SET label=?, protocol=?, host=?, port=?, username=?, provider=?, external_ref=?, tags_json=?, updated_at=?
				 WHERE id=? AND owner_type=? AND owner_id=?`,
				label, protocol, host, input.Port, username, provider, externalRef, tagsJSON, now,
				id, actor.Owner.OwnerType, actor.Owner.OwnerID)
			if err != nil {
				return Proxy{}, err
			}
		}
	} else {
		_, err := s.db.ExecContext(ctx,
			`INSERT INTO cloud_proxies
			 (id, owner_type, owner_id, label, protocol, host, port, username, secret_ciphertext, secret_wrapped_key, secret_iv,
			  key_version, source, secret_visible, expires_at, provider_ref, provider, external_ref, tags_json, created_at, updated_at)
			 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
			id, actor.Owner.OwnerType, actor.Owner.OwnerID, label, protocol, host, input.Port,
			username, ct, wk, iv, keyVersion, source, secretVisible, expiresAt, providerRef,
			provider, externalRef, tagsJSON, now, now)
		if err != nil {
			return Proxy{}, err
		}
	}

	s.RecordAudit(ctx, actor, "proxy:upsert", "proxy", id, "保存代理「"+label+"」", map[string]any{"protocol": protocol, "source": source})
	return s.GetProxy(ctx, actor, id)
}

func (s *Service) GetProxy(ctx context.Context, actor ActorScope, proxyID string) (Proxy, error) {
	row := s.db.QueryRowContext(ctx,
		`SELECT id, owner_type, owner_id, label, protocol, host, port, username,
		        secret_ciphertext IS NOT NULL, source, secret_visible, expires_at, provider_ref,
		        provider, external_ref, tags_json, last_health_json, last_checked_at, created_at, updated_at
		 FROM cloud_proxies
		 WHERE id=? AND owner_type=? AND owner_id=? AND deleted_at IS NULL`,
		proxyID, actor.Owner.OwnerType, actor.Owner.OwnerID)
	px, err := scanProxy(row)
	if errors.Is(err, sql.ErrNoRows) {
		return Proxy{}, api.NewError("E_PROXY_NOT_FOUND", "代理节点不存在")
	}
	return px, err
}

func (s *Service) DeleteProxy(ctx context.Context, actor ActorScope, proxyID string) error {
	if err := requireWriteRole(actor); err != nil {
		return err
	}
	var inUseCount int
	_ = s.db.QueryRowContext(ctx,
		`SELECT COUNT(*) FROM cloud_profiles
		 WHERE owner_type=? AND owner_id=? AND deleted_at IS NULL
		   AND (proxy_id=? OR backup_proxy_id=? OR JSON_CONTAINS(proxy_upstream_ids_json, JSON_QUOTE(?)) OR JSON_CONTAINS(backup_proxy_upstream_ids_json, JSON_QUOTE(?)))`,
		actor.Owner.OwnerType, actor.Owner.OwnerID, proxyID, proxyID, proxyID, proxyID).Scan(&inUseCount)
	if inUseCount > 0 {
		return api.NewError("E_PROXY_IN_USE", "该代理仍被店铺环境引用，请先解绑后再删除")
	}
	now := time.Now().UTC()
	res, err := s.db.ExecContext(ctx,
		`UPDATE cloud_proxies SET deleted_at=?, updated_at=? WHERE id=? AND owner_type=? AND owner_id=? AND deleted_at IS NULL`,
		now, now, proxyID, actor.Owner.OwnerType, actor.Owner.OwnerID)
	if err != nil {
		return err
	}
	affected, _ := res.RowsAffected()
	if affected == 0 {
		return api.NewError("E_PROXY_NOT_FOUND", "代理节点不存在")
	}
	s.RecordAudit(ctx, actor, "proxy:delete", "proxy", proxyID, "删除代理节点", nil)
	return nil
}

func (s *Service) UpdateProxyHealth(ctx context.Context, actor ActorScope, proxyID string, health json.RawMessage) error {
	if err := requireWriteRole(actor); err != nil {
		return err
	}
	now := time.Now().UTC()
	_, err := s.db.ExecContext(ctx,
		`UPDATE cloud_proxies SET last_health_json=?, last_checked_at=?, updated_at=? WHERE id=? AND owner_type=? AND owner_id=? AND deleted_at IS NULL`,
		string(health), now, now, proxyID, actor.Owner.OwnerType, actor.Owner.OwnerID)
	return err
}
