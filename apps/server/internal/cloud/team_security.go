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
// Slice 1: Team Security Policy (F12 / URL / DOM / Login Hours / Device Approval) & Offboarding Handover
// ---------------------------------------------------------------------------

type LoginHoursWindow struct {
	Enabled   bool   `json:"enabled"`
	StartTime string `json:"startTime"` // "09:00"
	EndTime   string `json:"endTime"`   // "19:00"
	Timezone  string `json:"timezone"`  // "Asia/Shanghai"
	Weekdays  []int  `json:"weekdays"`  // 1=Mon .. 7=Sun
}

type DomBlockRule struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	HostGlob string `json:"hostGlob"`
	Selector string `json:"selector"`
	Action   string `json:"action"` // hide | disable
}

type SecurityPolicy struct {
	DisableDevTools       bool             `json:"disableDevTools"`
	URLBlocklist          []string         `json:"urlBlocklist"`
	URLAllowlist          []string         `json:"urlAllowlist"`
	DomBlockRules         []DomBlockRule   `json:"domBlockRules"`
	AllowedLoginHours     LoginHoursWindow `json:"allowedLoginHours"`
	RequireDeviceApproval bool             `json:"requireDeviceApproval"`
	UpdatedAt             string           `json:"updatedAt,omitempty"`
}

type DeviceApproval struct {
	ID         string  `json:"id"`
	UserID     string  `json:"userId"`
	DeviceID   string  `json:"deviceId"`
	DeviceName string  `json:"deviceName"`
	Platform   string  `json:"platform"`
	Status     string  `json:"status"` // pending | approved | rejected
	DecidedBy  *string `json:"decidedBy,omitempty"`
	DecidedAt  *string `json:"decidedAt,omitempty"`
	CreatedAt  string  `json:"createdAt"`
}

type HandoverResult struct {
	FromUserID          string `json:"fromUserId"`
	ToUserID            string `json:"toUserId"`
	TransferredGrants   int    `json:"transferredGrants"`
	RevokedActiveLeases int    `json:"revokedActiveLeases"`
}

func defaultSecurityPolicy() SecurityPolicy {
	return SecurityPolicy{
		DisableDevTools: true,
		URLBlocklist:    []string{},
		URLAllowlist:    []string{},
		DomBlockRules:   []DomBlockRule{},
		AllowedLoginHours: LoginHoursWindow{
			Enabled:   false,
			StartTime: "09:00",
			EndTime:   "19:00",
			Timezone:  "Asia/Shanghai",
			Weekdays:  []int{1, 2, 3, 4, 5},
		},
		RequireDeviceApproval: false,
	}
}

// CheckLoginHoursAllowed verifies whether now falls inside the configured login window.
func CheckLoginHoursAllowed(win LoginHoursWindow, now time.Time) bool {
	if !win.Enabled {
		return true
	}
	loc, err := time.LoadLocation(win.Timezone)
	if err != nil {
		loc = time.UTC
	}
	local := now.In(loc)
	weekday := int(local.Weekday())
	if weekday == 0 {
		weekday = 7
	}
	if len(win.Weekdays) > 0 {
		matchedDay := false
		for _, d := range win.Weekdays {
			if d == weekday {
				matchedDay = true
				break
			}
		}
		if !matchedDay {
			return false
		}
	}
	curHHMM := local.Format("15:04")
	if win.StartTime != "" && curHHMM < win.StartTime {
		return false
	}
	if win.EndTime != "" && curHHMM > win.EndTime {
		return false
	}
	return true
}

// CheckURLAllowed evaluates URL blocklist/allowlist rules for an operator session.
func CheckURLAllowed(policy SecurityPolicy, rawURL string) bool {
	lower := strings.ToLower(strings.TrimSpace(rawURL))
	for _, blocked := range policy.URLBlocklist {
		pattern := strings.ToLower(strings.TrimSpace(blocked))
		if pattern != "" && strings.Contains(lower, pattern) {
			return false
		}
	}
	if len(policy.URLAllowlist) > 0 {
		for _, allowed := range policy.URLAllowlist {
			pattern := strings.ToLower(strings.TrimSpace(allowed))
			if pattern != "" && strings.Contains(lower, pattern) {
				return true
			}
		}
		return false
	}
	return true
}

func (s *Service) GetSecurityPolicy(ctx context.Context, actor ActorScope) (SecurityPolicy, error) {
	pol := defaultSecurityPolicy()
	var disableDT, reqDev int
	var blockRaw, allowRaw, domRaw, hoursRaw []byte
	var updated time.Time
	err := s.db.QueryRowContext(ctx, `
		SELECT disable_devtools, url_blocklist_json, url_allowlist_json, dom_block_rules_json,
		       allowed_login_hours_json, require_device_approval, updated_at
		FROM cloud_security_policies
		WHERE owner_type = ? AND owner_id = ?
	`, actor.Owner.OwnerType, actor.Owner.OwnerID).Scan(
		&disableDT, &blockRaw, &allowRaw, &domRaw, &hoursRaw, &reqDev, &updated,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return pol, nil
	}
	if err != nil {
		return pol, err
	}
	pol.DisableDevTools = disableDT != 0
	pol.RequireDeviceApproval = reqDev != 0
	_ = json.Unmarshal(blockRaw, &pol.URLBlocklist)
	_ = json.Unmarshal(allowRaw, &pol.URLAllowlist)
	_ = json.Unmarshal(domRaw, &pol.DomBlockRules)
	_ = json.Unmarshal(hoursRaw, &pol.AllowedLoginHours)
	pol.UpdatedAt = formatTime(updated)
	return pol, nil
}

func (s *Service) SaveSecurityPolicy(ctx context.Context, actor ActorScope, pol SecurityPolicy) (SecurityPolicy, error) {
	if err := requireWriteRole(actor); err != nil {
		return SecurityPolicy{}, err
	}
	if pol.URLBlocklist == nil {
		pol.URLBlocklist = []string{}
	}
	if pol.URLAllowlist == nil {
		pol.URLAllowlist = []string{}
	}
	if pol.DomBlockRules == nil {
		pol.DomBlockRules = []DomBlockRule{}
	}
	blockBytes, _ := json.Marshal(pol.URLBlocklist)
	allowBytes, _ := json.Marshal(pol.URLAllowlist)
	domBytes, _ := json.Marshal(pol.DomBlockRules)
	hoursBytes, _ := json.Marshal(pol.AllowedLoginHours)
	now := time.Now().UTC()
	dtVal, devVal := 0, 0
	if pol.DisableDevTools {
		dtVal = 1
	}
	if pol.RequireDeviceApproval {
		devVal = 1
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO cloud_security_policies
			(owner_type, owner_id, disable_devtools, url_blocklist_json, url_allowlist_json,
			 dom_block_rules_json, allowed_login_hours_json, require_device_approval, updated_by, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON DUPLICATE KEY UPDATE
			disable_devtools = VALUES(disable_devtools),
			url_blocklist_json = VALUES(url_blocklist_json),
			url_allowlist_json = VALUES(url_allowlist_json),
			dom_block_rules_json = VALUES(dom_block_rules_json),
			allowed_login_hours_json = VALUES(allowed_login_hours_json),
			require_device_approval = VALUES(require_device_approval),
			updated_by = VALUES(updated_by),
			updated_at = VALUES(updated_at)
	`, actor.Owner.OwnerType, actor.Owner.OwnerID, dtVal, blockBytes, allowBytes, domBytes, hoursBytes, devVal, actor.UserID, now)
	if err != nil {
		return SecurityPolicy{}, err
	}
	pol.UpdatedAt = formatTime(now)
	s.RecordAudit(ctx, actor, "security:update-policy", "workspace", actor.Owner.OwnerID,
		"更新团队安全拦截与登录风控策略", map[string]any{"disableDevTools": pol.DisableDevTools, "requireDeviceApproval": pol.RequireDeviceApproval})
	return pol, nil
}

func (s *Service) RequestOrCheckDeviceApproval(ctx context.Context, actor ActorScope, deviceID, deviceName, platform string) (DeviceApproval, error) {
	now := time.Now().UTC()
	id := uuid.NewString()
	_, err := s.db.ExecContext(ctx, `
		INSERT IGNORE INTO cloud_device_approvals
			(id, owner_type, owner_id, user_id, device_id, device_name, platform, status, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)
	`, id, actor.Owner.OwnerType, actor.Owner.OwnerID, actor.UserID, deviceID, deviceName, platform, now)
	if err != nil {
		return DeviceApproval{}, err
	}
	var a DeviceApproval
	var decidedBy sql.NullString
	var decidedAt sql.NullTime
	var created time.Time
	err = s.db.QueryRowContext(ctx, `
		SELECT id, user_id, device_id, device_name, platform, status, decided_by, decided_at, created_at
		FROM cloud_device_approvals
		WHERE owner_type = ? AND owner_id = ? AND user_id = ? AND device_id = ?
	`, actor.Owner.OwnerType, actor.Owner.OwnerID, actor.UserID, deviceID).Scan(
		&a.ID, &a.UserID, &a.DeviceID, &a.DeviceName, &a.Platform, &a.Status, &decidedBy, &decidedAt, &created,
	)
	if err != nil {
		return DeviceApproval{}, err
	}
	if decidedBy.Valid {
		v := decidedBy.String
		a.DecidedBy = &v
	}
	if decidedAt.Valid {
		v := formatTime(decidedAt.Time)
		a.DecidedAt = &v
	}
	a.CreatedAt = formatTime(created)
	return a, nil
}

func (s *Service) ListDeviceApprovals(ctx context.Context, actor ActorScope) ([]DeviceApproval, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, user_id, device_id, device_name, platform, status, decided_by, decided_at, created_at
		FROM cloud_device_approvals
		WHERE owner_type = ? AND owner_id = ?
		ORDER BY created_at DESC LIMIT 100
	`, actor.Owner.OwnerType, actor.Owner.OwnerID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []DeviceApproval{}
	for rows.Next() {
		var a DeviceApproval
		var decidedBy sql.NullString
		var decidedAt sql.NullTime
		var created time.Time
		if err := rows.Scan(&a.ID, &a.UserID, &a.DeviceID, &a.DeviceName, &a.Platform, &a.Status, &decidedBy, &decidedAt, &created); err != nil {
			return nil, err
		}
		if decidedBy.Valid {
			v := decidedBy.String
			a.DecidedBy = &v
		}
		if decidedAt.Valid {
			v := formatTime(decidedAt.Time)
			a.DecidedAt = &v
		}
		a.CreatedAt = formatTime(created)
		out = append(out, a)
	}
	return out, rows.Err()
}

func (s *Service) DecideDeviceApproval(ctx context.Context, actor ActorScope, approvalID, decision string) error {
	if err := requireWriteRole(actor); err != nil {
		return err
	}
	if decision != "approved" && decision != "rejected" {
		return api.NewError("E_VALIDATION", "审批结果必须为 approved 或 rejected")
	}
	now := time.Now().UTC()
	_, err := s.db.ExecContext(ctx, `
		UPDATE cloud_device_approvals
		SET status = ?, decided_by = ?, decided_at = ?
		WHERE id = ? AND owner_type = ? AND owner_id = ?
	`, decision, actor.UserID, now, approvalID, actor.Owner.OwnerType, actor.Owner.OwnerID)
	if err == nil {
		s.RecordAudit(ctx, actor, "security:device-approval", "device_approval", approvalID,
			"审批登录终端设备: "+decision, map[string]any{"decision": decision})
	}
	return err
}

// HandoverMemberResources atomically transfers all store grants from a departing member
// to a successor and revokes all active profile leases held by the departing member.
func (s *Service) HandoverMemberResources(ctx context.Context, actor ActorScope, fromUserID, toUserID string) (HandoverResult, error) {
	if err := requireWriteRole(actor); err != nil {
		return HandoverResult{}, err
	}
	if strings.TrimSpace(fromUserID) == "" || strings.TrimSpace(toUserID) == "" || fromUserID == toUserID {
		return HandoverResult{}, api.NewError("E_VALIDATION", "交接双方成员 ID 无效或相同")
	}
	now := time.Now().UTC()
	grants, err := s.ListMemberGrants(ctx, actor, fromUserID)
	if err != nil {
		return HandoverResult{}, err
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return HandoverResult{}, err
	}
	defer func() { _ = tx.Rollback() }()

	transferred := 0
	for _, g := range grants {
		inc := 0
		if g.IncludeAdditionalAccounts {
			inc = 1
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO cloud_profile_grants
				(id, owner_type, owner_id, profile_id, user_id, include_additional_accounts, can_launch, can_edit, granted_by, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?)
			ON DUPLICATE KEY UPDATE
				include_additional_accounts = GREATEST(include_additional_accounts, VALUES(include_additional_accounts)),
				updated_at = VALUES(updated_at)
		`, uuid.NewString(), actor.Owner.OwnerType, actor.Owner.OwnerID, g.ProfileID, toUserID, inc, actor.UserID, now, now); err != nil {
			return HandoverResult{}, err
		}
		transferred++
	}
	if _, err := tx.ExecContext(ctx, `
		DELETE FROM cloud_profile_grants WHERE owner_type = ? AND owner_id = ? AND user_id = ?
	`, actor.Owner.OwnerType, actor.Owner.OwnerID, fromUserID); err != nil {
		return HandoverResult{}, err
	}
	leaseRes, err := tx.ExecContext(ctx, `
		UPDATE cloud_profile_leases SET status = 'revoked'
		WHERE owner_type = ? AND owner_id = ? AND holder_user_id = ? AND status = 'active'
	`, actor.Owner.OwnerType, actor.Owner.OwnerID, fromUserID)
	if err != nil {
		return HandoverResult{}, err
	}
	revokedLeases, _ := leaseRes.RowsAffected()

	if err := tx.Commit(); err != nil {
		return HandoverResult{}, err
	}
	res := HandoverResult{
		FromUserID:          fromUserID,
		ToUserID:            toUserID,
		TransferredGrants:   transferred,
		RevokedActiveLeases: int(revokedLeases),
	}
	s.RecordAudit(ctx, actor, "member:offboarding-handover", "member", fromUserID,
		fmt.Sprintf("离职交接：转移 %d 项店铺授权给 %s，回收 %d 个运行租约", transferred, toUserID, revokedLeases),
		map[string]any{"toUserId": toUserID, "transferredGrants": transferred, "revokedLeases": revokedLeases})
	return res, nil
}

// CheckLaunchSecurityGate enforces Store Lock, Allowed Login Hours, and New Device Approval
// before any store environment is allowed to launch.
func (s *Service) CheckLaunchSecurityGate(ctx context.Context, actor ActorScope, profileID string) error {
	// 1. Store lock blocks everyone (including admins) until explicitly unlocked.
	if lock, err := s.GetProfileLock(ctx, actor, profileID); err == nil && lock.Locked {
		msg := "该店铺已被锁定，禁止启动"
		if lock.Reason != "" {
			msg += "：" + lock.Reason
		}
		return api.NewError("E_PERMISSION_DENIED", msg)
	}

	// Owner bypasses team login-hours and device-approval restrictions to prevent self-lockout.
	if actor.Role == "owner" {
		return nil
	}

	pol, err := s.GetSecurityPolicy(ctx, actor)
	if err != nil {
		return nil
	}

	// 2. Login hours window
	if !CheckLoginHoursAllowed(pol.AllowedLoginHours, time.Now().UTC()) {
		return api.NewError("E_PERMISSION_DENIED", "当前不在团队允许的登录时间段内，禁止启动店铺")
	}

	// 3. New device approval gate
	if pol.RequireDeviceApproval && strings.TrimSpace(actor.DeviceID) != "" {
		app, err := s.RequestOrCheckDeviceApproval(ctx, actor, actor.DeviceID, actor.DeviceName, "")
		if err != nil {
			return err
		}
		if app.Status != "approved" {
			return api.NewError("E_PERMISSION_DENIED", "当前终端设备尚未通过管理员审批（状态："+app.Status+"），已自动提交审批申请")
		}
	}
	return nil
}
