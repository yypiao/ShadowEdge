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

// ---------------------------------------------------------------------------
// Slice 2: Team Bookmarks & Extensions, Store Lock, Temp Grants, Proxy History
// ---------------------------------------------------------------------------

type TeamBookmark struct {
	ID        string `json:"id"`
	Title     string `json:"title"`
	URL       string `json:"url"`
	Folder    string `json:"folder"`
	SortOrder int    `json:"sortOrder"`
	UpdatedAt string `json:"updatedAt"`
}

type TeamExtension struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	ExtensionID string `json:"extensionId"`
	Version     string `json:"version"`
	SourceURL   string `json:"sourceUrl"`
	Enabled     bool   `json:"enabled"`
	UpdatedAt   string `json:"updatedAt"`
}

type ProfileLock struct {
	ProfileID string `json:"profileId"`
	Locked    bool   `json:"locked"`
	Reason    string `json:"reason"`
	LockedBy  string `json:"lockedBy,omitempty"`
	UpdatedAt string `json:"updatedAt,omitempty"`
}

type TempGrant struct {
	ID        string  `json:"id"`
	ProfileID string  `json:"profileId"`
	UserID    string  `json:"userId"`
	Reason    string  `json:"reason"`
	ExpiresAt string  `json:"expiresAt"`
	RevokedAt *string `json:"revokedAt,omitempty"`
	GrantedBy string  `json:"grantedBy"`
	CreatedAt string  `json:"createdAt"`
}

type ProxyHistoryRecord struct {
	ID         string `json:"id"`
	ProfileID  string `json:"profileId"`
	ProxyID    string `json:"proxyId"`
	ProxyLabel string `json:"proxyLabel"`
	ExitIP     string `json:"exitIp"`
	BoundBy    string `json:"boundBy"`
	BoundAt    string `json:"boundAt"`
}

func (s *Service) ListTeamBookmarks(ctx context.Context, actor ActorScope) ([]TeamBookmark, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, title, url, folder, sort_order, updated_at
		FROM cloud_team_bookmarks WHERE owner_type = ? AND owner_id = ?
		ORDER BY sort_order ASC, created_at ASC
	`, actor.Owner.OwnerType, actor.Owner.OwnerID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []TeamBookmark{}
	for rows.Next() {
		var b TeamBookmark
		var updated time.Time
		if err := rows.Scan(&b.ID, &b.Title, &b.URL, &b.Folder, &b.SortOrder, &updated); err != nil {
			return nil, err
		}
		b.UpdatedAt = formatTime(updated)
		out = append(out, b)
	}
	return out, rows.Err()
}

func (s *Service) SaveTeamBookmark(ctx context.Context, actor ActorScope, in TeamBookmark) (TeamBookmark, error) {
	if err := requireWriteRole(actor); err != nil {
		return TeamBookmark{}, err
	}
	if strings.TrimSpace(in.Title) == "" || strings.TrimSpace(in.URL) == "" {
		return TeamBookmark{}, api.NewError("E_VALIDATION", "书签标题与 URL 不能为空")
	}
	if in.ID == "" {
		in.ID = uuid.NewString()
	}
	now := time.Now().UTC()
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO cloud_team_bookmarks (id, owner_type, owner_id, title, url, folder, sort_order, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON DUPLICATE KEY UPDATE title = VALUES(title), url = VALUES(url), folder = VALUES(folder), sort_order = VALUES(sort_order), updated_at = VALUES(updated_at)
	`, in.ID, actor.Owner.OwnerType, actor.Owner.OwnerID, strings.TrimSpace(in.Title), strings.TrimSpace(in.URL), strings.TrimSpace(in.Folder), in.SortOrder, now, now)
	if err != nil {
		return TeamBookmark{}, err
	}
	in.UpdatedAt = formatTime(now)
	return in, nil
}

func (s *Service) DeleteTeamBookmark(ctx context.Context, actor ActorScope, id string) error {
	if err := requireWriteRole(actor); err != nil {
		return err
	}
	_, err := s.db.ExecContext(ctx, `DELETE FROM cloud_team_bookmarks WHERE id = ? AND owner_type = ? AND owner_id = ?`, id, actor.Owner.OwnerType, actor.Owner.OwnerID)
	return err
}

func (s *Service) ListTeamExtensions(ctx context.Context, actor ActorScope) ([]TeamExtension, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, name, extension_id, version, source_url, enabled, updated_at
		FROM cloud_team_extensions WHERE owner_type = ? AND owner_id = ?
		ORDER BY created_at ASC
	`, actor.Owner.OwnerType, actor.Owner.OwnerID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []TeamExtension{}
	for rows.Next() {
		var e TeamExtension
		var en int
		var updated time.Time
		if err := rows.Scan(&e.ID, &e.Name, &e.ExtensionID, &e.Version, &e.SourceURL, &en, &updated); err != nil {
			return nil, err
		}
		e.Enabled = en != 0
		e.UpdatedAt = formatTime(updated)
		out = append(out, e)
	}
	return out, rows.Err()
}

func (s *Service) SaveTeamExtension(ctx context.Context, actor ActorScope, in TeamExtension) (TeamExtension, error) {
	if err := requireWriteRole(actor); err != nil {
		return TeamExtension{}, err
	}
	if strings.TrimSpace(in.Name) == "" || strings.TrimSpace(in.ExtensionID) == "" {
		return TeamExtension{}, api.NewError("E_VALIDATION", "插件名称与 Extension ID 不能为空")
	}
	if in.ID == "" {
		in.ID = uuid.NewString()
	}
	en := 0
	if in.Enabled {
		en = 1
	}
	now := time.Now().UTC()
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO cloud_team_extensions (id, owner_type, owner_id, name, extension_id, version, source_url, enabled, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON DUPLICATE KEY UPDATE name = VALUES(name), version = VALUES(version), source_url = VALUES(source_url), enabled = VALUES(enabled), updated_at = VALUES(updated_at)
	`, in.ID, actor.Owner.OwnerType, actor.Owner.OwnerID, strings.TrimSpace(in.Name), strings.TrimSpace(in.ExtensionID), strings.TrimSpace(in.Version), strings.TrimSpace(in.SourceURL), en, now, now)
	if err != nil {
		return TeamExtension{}, err
	}
	in.UpdatedAt = formatTime(now)
	return in, nil
}

func (s *Service) DeleteTeamExtension(ctx context.Context, actor ActorScope, id string) error {
	if err := requireWriteRole(actor); err != nil {
		return err
	}
	_, err := s.db.ExecContext(ctx, `DELETE FROM cloud_team_extensions WHERE id = ? AND owner_type = ? AND owner_id = ?`, id, actor.Owner.OwnerType, actor.Owner.OwnerID)
	return err
}

func (s *Service) GetProfileLock(ctx context.Context, actor ActorScope, profileID string) (ProfileLock, error) {
	lock := ProfileLock{ProfileID: profileID, Locked: false}
	var locked int
	var updated time.Time
	err := s.db.QueryRowContext(ctx, `
		SELECT locked, reason, locked_by, updated_at
		FROM cloud_profile_locks WHERE profile_id = ? AND owner_type = ? AND owner_id = ?
	`, profileID, actor.Owner.OwnerType, actor.Owner.OwnerID).Scan(&locked, &lock.Reason, &lock.LockedBy, &updated)
	if errors.Is(err, sql.ErrNoRows) {
		return lock, nil
	}
	if err != nil {
		return lock, err
	}
	lock.Locked = locked != 0
	lock.UpdatedAt = formatTime(updated)
	return lock, nil
}

func (s *Service) SetProfileLock(ctx context.Context, actor ActorScope, profileID string, locked bool, reason string) (ProfileLock, error) {
	if err := requireWriteRole(actor); err != nil {
		return ProfileLock{}, err
	}
	lv := 0
	if locked {
		lv = 1
	}
	now := time.Now().UTC()
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO cloud_profile_locks (profile_id, owner_type, owner_id, locked, reason, locked_by, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?)
		ON DUPLICATE KEY UPDATE locked = VALUES(locked), reason = VALUES(reason), locked_by = VALUES(locked_by), updated_at = VALUES(updated_at)
	`, profileID, actor.Owner.OwnerType, actor.Owner.OwnerID, lv, strings.TrimSpace(reason), actor.UserID, now)
	if err != nil {
		return ProfileLock{}, err
	}
	s.RecordAudit(ctx, actor, "profile:lock", "profile", profileID,
		fmt.Sprintf("店铺锁状态变更为 %v（%s）", locked, reason), map[string]any{"locked": locked})
	return ProfileLock{ProfileID: profileID, Locked: locked, Reason: strings.TrimSpace(reason), LockedBy: actor.UserID, UpdatedAt: formatTime(now)}, nil
}

func (s *Service) CreateTempGrant(ctx context.Context, actor ActorScope, profileID, userID, reason string, durationMinutes int) (TempGrant, error) {
	if err := requireWriteRole(actor); err != nil {
		return TempGrant{}, err
	}
	if strings.TrimSpace(userID) == "" {
		return TempGrant{}, api.NewError("E_VALIDATION", "临时授权成员 ID 不能为空")
	}
	if durationMinutes <= 0 || durationMinutes > 7*24*60 {
		durationMinutes = 120
	}
	now := time.Now().UTC()
	exp := now.Add(time.Duration(durationMinutes) * time.Minute)
	id := uuid.NewString()
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO cloud_temp_grants (id, owner_type, owner_id, profile_id, user_id, reason, expires_at, granted_by, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
	`, id, actor.Owner.OwnerType, actor.Owner.OwnerID, profileID, strings.TrimSpace(userID), strings.TrimSpace(reason), exp, actor.UserID, now)
	if err != nil {
		return TempGrant{}, err
	}
	s.RecordAudit(ctx, actor, "profile:temp-grant", "profile", profileID,
		fmt.Sprintf("向成员 %s 签发 %d 分钟临时访问授权", userID, durationMinutes), map[string]any{"userId": userID, "expiresAt": formatTime(exp)})
	return TempGrant{
		ID: id, ProfileID: profileID, UserID: userID, Reason: strings.TrimSpace(reason),
		ExpiresAt: formatTime(exp), GrantedBy: actor.UserID, CreatedAt: formatTime(now),
	}, nil
}

func (s *Service) ListTempGrants(ctx context.Context, actor ActorScope, profileID string) ([]TempGrant, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, profile_id, user_id, reason, expires_at, revoked_at, granted_by, created_at
		FROM cloud_temp_grants
		WHERE owner_type = ? AND owner_id = ? AND profile_id = ?
		ORDER BY created_at DESC LIMIT 50
	`, actor.Owner.OwnerType, actor.Owner.OwnerID, profileID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []TempGrant{}
	for rows.Next() {
		var g TempGrant
		var exp, created time.Time
		var rev sql.NullTime
		if err := rows.Scan(&g.ID, &g.ProfileID, &g.UserID, &g.Reason, &exp, &rev, &g.GrantedBy, &created); err != nil {
			return nil, err
		}
		g.ExpiresAt = formatTime(exp)
		g.CreatedAt = formatTime(created)
		if rev.Valid {
			v := formatTime(rev.Time)
			g.RevokedAt = &v
		}
		out = append(out, g)
	}
	return out, rows.Err()
}

func (s *Service) RecordProxyBindingHistory(ctx context.Context, actor ActorScope, profileID, proxyID, proxyLabel, exitIP string) {
	_, _ = s.db.ExecContext(ctx, `
		INSERT INTO cloud_profile_proxy_history (id, owner_type, owner_id, profile_id, proxy_id, proxy_label, exit_ip, bound_by, bound_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
	`, uuid.NewString(), actor.Owner.OwnerType, actor.Owner.OwnerID, profileID, proxyID, proxyLabel, exitIP, actor.UserID, time.Now().UTC())
}

func (s *Service) ListProfileProxyHistory(ctx context.Context, actor ActorScope, profileID string) ([]ProxyHistoryRecord, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, profile_id, proxy_id, proxy_label, exit_ip, bound_by, bound_at
		FROM cloud_profile_proxy_history
		WHERE owner_type = ? AND owner_id = ? AND profile_id = ?
		ORDER BY bound_at DESC LIMIT 50
	`, actor.Owner.OwnerType, actor.Owner.OwnerID, profileID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []ProxyHistoryRecord{}
	for rows.Next() {
		var h ProxyHistoryRecord
		var boundAt time.Time
		if err := rows.Scan(&h.ID, &h.ProfileID, &h.ProxyID, &h.ProxyLabel, &h.ExitIP, &h.BoundBy, &boundAt); err != nil {
			return nil, err
		}
		h.BoundAt = formatTime(boundAt)
		out = append(out, h)
	}
	return out, rows.Err()
}

// ---------------------------------------------------------------------------
// Slice 3: Device/IP Marketplace Catalog, Purchase, Renewal & Recovery
// ---------------------------------------------------------------------------

type DeviceMarketSKU struct {
	SKUCode             string   `json:"skuCode"`
	Name                string   `json:"name"`
	Tier                string   `json:"tier"` // cloud | edge_cloud | static_residential | home_broadband
	Region              string   `json:"region"`
	MonthlyPriceCents   int64    `json:"monthlyPriceCents"`
	RecommendedFor      []string `json:"recommendedFor"`
	Description         string   `json:"description"`
}

type DeviceOrder struct {
	ID          string   `json:"id"`
	SKUCode     string   `json:"skuCode"`
	Tier        string   `json:"tier"`
	Region      string   `json:"region"`
	Months      int      `json:"months"`
	Quantity    int      `json:"quantity"`
	AmountCents int64    `json:"amountCents"`
	Status      string   `json:"status"`
	AutoRenew   bool     `json:"autoRenew"`
	ProxyIDs    []string `json:"proxyIds"`
	ExpiresAt   string   `json:"expiresAt"`
	CreatedAt   string   `json:"createdAt"`
}

func DefaultDeviceMarketCatalog(platformFilter string) []DeviceMarketSKU {
	all := []DeviceMarketSKU{
		{
			SKUCode: "edge-us-standard", Name: "美国边缘云独享设备", Tier: "edge_cloud", Region: "US-West",
			MonthlyPriceCents: 6800, RecommendedFor: []string{"tiktok", "amazon", "temu"},
			Description: "低延迟边缘节点独享固定 IP，适合美区 TikTok Shop / Amazon 店铺日常运营。",
		},
		{
			SKUCode: "res-uk-static", Name: "英国静态住宅独享 IP", Tier: "static_residential", Region: "UK-London",
			MonthlyPriceCents: 12800, RecommendedFor: []string{"tiktok", "amazon", "etsy"},
			Description: "原生住宅 ISP 静态出口，适合英国 POP / 本土店注册与高风控视频发布。",
		},
		{
			SKUCode: "res-us-static", Name: "美国静态住宅独享 IP", Tier: "static_residential", Region: "US-NewYork",
			MonthlyPriceCents: 13800, RecommendedFor: []string{"tiktok", "amazon", "walmart"},
			Description: "纯净美区原生住宅段，防关联与养号稳定性最佳。",
		},
		{
			SKUCode: "cloud-sg-ops", Name: "新加坡云平台标准设备", Tier: "cloud", Region: "SG",
			MonthlyPriceCents: 4900, RecommendedFor: []string{"shopee", "lazada", "tiktok"},
			Description: "高性价比东南亚跨境运营固定出口。",
		},
	}
	f := strings.ToLower(strings.TrimSpace(platformFilter))
	if f == "" {
		return all
	}
	filtered := []DeviceMarketSKU{}
	for _, sku := range all {
		for _, p := range sku.RecommendedFor {
			if p == f {
				filtered = append(filtered, sku)
				break
			}
		}
	}
	if len(filtered) == 0 {
		return all
	}
	return filtered
}

func (s *Service) PurchaseDeviceOrder(ctx context.Context, actor ActorScope, skuCode string, months, quantity int, autoRenew bool) (DeviceOrder, error) {
	if err := requireWriteRole(actor); err != nil {
		return DeviceOrder{}, err
	}
	if months <= 0 || months > 36 {
		months = 1
	}
	if quantity <= 0 || quantity > 50 {
		quantity = 1
	}
	var sku *DeviceMarketSKU
	for _, item := range DefaultDeviceMarketCatalog("") {
		if item.SKUCode == skuCode {
			c := item
			sku = &c
			break
		}
	}
	if sku == nil {
		return DeviceOrder{}, api.NewError("E_NOT_FOUND", "未知的设备套餐 SKU")
	}

	now := time.Now().UTC()
	exp := now.Add(time.Duration(months) * 30 * 24 * time.Hour)
	expStr := formatTime(exp)
	proxyIDs := make([]string, 0, quantity)
	for i := 0; i < quantity; i++ {
		label := fmt.Sprintf("%s #%d", sku.Name, i+1)
		created, err := s.UpsertProxy(ctx, actor, ProxyInput{
			Label:     label,
			Protocol:  "socks5",
			Host:      fmt.Sprintf("%s.gw.shadowedge.internal", sku.SKUCode),
			Port:      10800 + i,
			Provider:  sku.Tier,
			Source:    "managed_market",
			ExpiresAt: &expStr,
		})
		if err != nil {
			return DeviceOrder{}, err
		}
		proxyIDs = append(proxyIDs, created.ID)
	}

	orderID := uuid.NewString()
	amount := sku.MonthlyPriceCents * int64(months) * int64(quantity)
	arVal := 0
	if autoRenew {
		arVal = 1
	}
	proxyIDsRaw, _ := json.Marshal(proxyIDs)
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO cloud_device_orders
			(id, owner_type, owner_id, sku_code, tier, region, months, quantity, amount_cents, status, auto_renew, proxy_ids_json, created_by, expires_at, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'provisioned', ?, ?, ?, ?, ?)
	`, orderID, actor.Owner.OwnerType, actor.Owner.OwnerID, sku.SKUCode, sku.Tier, sku.Region, months, quantity, amount, arVal, proxyIDsRaw, actor.UserID, exp, now)
	if err != nil {
		return DeviceOrder{}, err
	}
	s.RecordAudit(ctx, actor, "device-market:purchase", "device_order", orderID,
		fmt.Sprintf("购买 %s × %d（%d 个月）", sku.Name, quantity, months), map[string]any{"sku": sku.SKUCode, "proxyIds": proxyIDs})
	return DeviceOrder{
		ID: orderID, SKUCode: sku.SKUCode, Tier: sku.Tier, Region: sku.Region,
		Months: months, Quantity: quantity, AmountCents: amount, Status: "provisioned",
		AutoRenew: autoRenew, ProxyIDs: proxyIDs, ExpiresAt: expStr, CreatedAt: formatTime(now),
	}, nil
}

func (s *Service) RenewManagedProxy(ctx context.Context, actor ActorScope, proxyID string, months int) (string, error) {
	if err := requireWriteRole(actor); err != nil {
		return "", err
	}
	if months <= 0 || months > 36 {
		months = 1
	}
	var currentExp sql.NullTime
	err := s.db.QueryRowContext(ctx, `
		SELECT expires_at FROM cloud_proxies WHERE id = ? AND owner_type = ? AND owner_id = ?
	`, proxyID, actor.Owner.OwnerType, actor.Owner.OwnerID).Scan(&currentExp)
	if errors.Is(err, sql.ErrNoRows) {
		return "", api.NewError("E_NOT_FOUND", "代理设备不存在")
	}
	if err != nil {
		return "", err
	}
	base := time.Now().UTC()
	if currentExp.Valid && currentExp.Time.After(base) {
		base = currentExp.Time
	}
	nextExp := base.Add(time.Duration(months) * 30 * 24 * time.Hour)
	_, err = s.db.ExecContext(ctx, `
		UPDATE cloud_proxies SET expires_at = ?, updated_at = ?
		WHERE id = ? AND owner_type = ? AND owner_id = ?
	`, nextExp, time.Now().UTC(), proxyID, actor.Owner.OwnerType, actor.Owner.OwnerID)
	if err != nil {
		return "", err
	}
	s.RecordAudit(ctx, actor, "device-market:renew", "proxy", proxyID,
		fmt.Sprintf("续费托管代理设备 %d 个月，新到期时间 %s", months, formatTime(nextExp)), nil)
	return formatTime(nextExp), nil
}

func (s *Service) ListDeviceOrders(ctx context.Context, actor ActorScope) ([]DeviceOrder, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, sku_code, tier, region, months, quantity, amount_cents, status, auto_renew, proxy_ids_json, expires_at, created_at
		FROM cloud_device_orders
		WHERE owner_type = ? AND owner_id = ?
		ORDER BY created_at DESC LIMIT 50
	`, actor.Owner.OwnerType, actor.Owner.OwnerID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []DeviceOrder{}
	for rows.Next() {
		var o DeviceOrder
		var ar int
		var proxyRaw []byte
		var exp, created time.Time
		if err := rows.Scan(&o.ID, &o.SKUCode, &o.Tier, &o.Region, &o.Months, &o.Quantity, &o.AmountCents, &o.Status, &ar, &proxyRaw, &exp, &created); err != nil {
			return nil, err
		}
		o.AutoRenew = ar != 0
		_ = json.Unmarshal(proxyRaw, &o.ProxyIDs)
		o.ExpiresAt = formatTime(exp)
		o.CreatedAt = formatTime(created)
		out = append(out, o)
	}
	return out, rows.Err()
}
