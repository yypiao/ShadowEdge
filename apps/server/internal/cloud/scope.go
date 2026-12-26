package cloud

import (
	"context"
	"database/sql"
	"errors"

	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
)

// EntitlementChecker 商业化扩展钩子：未来接入套餐/配额与托管设备计费时无需改动客户端。
type EntitlementChecker interface {
	CheckProfileCreate(ctx context.Context, scope OwnerScope) error
	CheckProfileLaunch(ctx context.Context, scope OwnerScope, profile Profile) error
}

type defaultEntitlementChecker struct{}

func (defaultEntitlementChecker) CheckProfileCreate(context.Context, OwnerScope) error { return nil }
func (defaultEntitlementChecker) CheckProfileLaunch(_ context.Context, _ OwnerScope, profile Profile) error {
	if profile.BillingStatus == "frozen" {
		return api.NewError("E_PROFILE_FROZEN", "当前环境已冻结，请续费套餐后再启动")
	}
	return nil
}

func (s *Service) ResolveActor(ctx context.Context, claims api.AuthContext, ownerType, ownerID string) (ActorScope, error) {
	var displayName string
	if err := s.db.QueryRowContext(ctx, `SELECT display_name FROM users WHERE id=?`, claims.UserID).Scan(&displayName); err != nil {
		if errors.Is(err, sql.ErrNoRows) && claims.UserID != "" && claims.WorkspaceID != "" {
			// Eco Platform federated user without a local ShadowEdge users row yet.
			displayName = "工作台成员"
		} else {
			return ActorScope{}, api.NewError("E_AUTH_SESSION_EXPIRED", "账号信息无效")
		}
	}
	deviceName := "桌面设备"
	_ = s.db.QueryRowContext(ctx, `SELECT name FROM devices WHERE id=? AND user_id=?`, claims.DeviceID, claims.UserID).Scan(&deviceName)

	if ownerType == "" || ownerType == "personal" {
		if ownerID != "" && ownerID != claims.WorkspaceID {
			return ActorScope{}, api.NewError("E_PERMISSION_DENIED", "无权访问其他个人工作空间")
		}
		return ActorScope{
			Owner:       OwnerScope{OwnerType: "personal", OwnerID: claims.WorkspaceID},
			UserID:      claims.UserID,
			DisplayName: displayName,
			DeviceID:    claims.DeviceID,
			DeviceName:  deviceName,
			Role:        "owner",
		}, nil
	}

	if ownerType != "organization" || ownerID == "" {
		return ActorScope{}, api.NewError("E_INVALID_INPUT", "工作空间作用域参数无效")
	}
	var role, status string
	err := s.db.QueryRowContext(ctx,
		`SELECT role, status FROM organization_memberships WHERE org_id=? AND user_id=?`,
		ownerID, claims.UserID).Scan(&role, &status)
	if errors.Is(err, sql.ErrNoRows) {
		return ActorScope{}, api.NewError("E_ORG_MEMBERSHIP_REQUIRED", "你不是该组织成员")
	}
	if err != nil {
		return ActorScope{}, err
	}
	if status == "suspended" {
		return ActorScope{}, api.NewError("E_ORG_MEMBER_SUSPENDED", "你的组织成员资格已停用")
	}
	if status != "active" {
		return ActorScope{}, api.NewError("E_PERMISSION_DENIED", "你的组织成员资格不可用")
	}
	return ActorScope{
		Owner:       OwnerScope{OwnerType: "organization", OwnerID: ownerID},
		UserID:      claims.UserID,
		DisplayName: displayName,
		DeviceID:    claims.DeviceID,
		DeviceName:  deviceName,
		Role:        role,
	}, nil
}

func requireWriteRole(actor ActorScope) error {
	if actor.Role == "auditor" {
		return api.NewError("E_PERMISSION_DENIED", "审计员仅拥有只读权限")
	}
	return nil
}

func requireAdminRole(actor ActorScope) error {
	if actor.Role != "owner" && actor.Role != "admin" {
		return api.NewError("E_PERMISSION_DENIED", "仅工作空间所有者或管理员可执行此操作")
	}
	return nil
}
