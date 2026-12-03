package organization

import (
	"context"
	"database/sql"
	"errors"
	"time"

	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
	"github.com/yypiao/ShadowEdge/apps/server/internal/store"
)

func (s *Service) Directory(ctx context.Context, userID string) (Directory, error) {
	actor, err := s.requireManager(ctx, userID)
	if err != nil {
		return Directory{}, err
	}
	rows, err := s.db.QueryContext(ctx, `SELECT `+joinedMembershipColumns+`,u.email,u.display_name
		FROM organization_memberships m JOIN users u ON u.id=m.user_id
		WHERE m.org_id=? AND m.status<>'removed'
		ORDER BY FIELD(m.role,'owner','admin','leader','operator','auditor'),m.created_at`, actor.org.ID)
	if err != nil {
		return Directory{}, err
	}
	defer rows.Close()
	members := make([]MemberView, 0)
	for rows.Next() {
		var record membershipRecord
		var email, displayName string
		targets := append(membershipScanTargets(&record), &email, &displayName)
		if err := rows.Scan(targets...); err != nil {
			return Directory{}, err
		}
		membership, err := s.membershipFromRecord(ctx, record)
		if err != nil {
			return Directory{}, err
		}
		members = append(members, MemberView{Membership: membership, Email: email, DisplayName: displayName})
	}
	if err := rows.Err(); err != nil {
		return Directory{}, err
	}
	invitations, err := s.listInvitations(ctx, actor.org.ID)
	if err != nil {
		return Directory{}, err
	}
	return Directory{Members: members, Invitations: invitations}, nil
}

func (s *Service) memberView(ctx context.Context, orgID, membershipID string) (MemberView, error) {
	var record membershipRecord
	var email, displayName string
	row := s.db.QueryRowContext(ctx, `SELECT `+joinedMembershipColumns+`,u.email,u.display_name
		FROM organization_memberships m JOIN users u ON u.id=m.user_id
		WHERE m.id=? AND m.org_id=? LIMIT 1`, membershipID, orgID)
	targets := append(membershipScanTargets(&record), &email, &displayName)
	if err := row.Scan(targets...); err != nil {
		return MemberView{}, err
	}
	membership, err := s.membershipFromRecord(ctx, record)
	if err != nil {
		return MemberView{}, err
	}
	return MemberView{Membership: membership, Email: email, DisplayName: displayName}, nil
}

func assertExpectedUpdatedAt(expected string, record membershipRecord) error {
	parsed, err := time.Parse(time.RFC3339Nano, expected)
	if err != nil || !parsed.UTC().Equal(record.updatedAt.Time.UTC()) {
		return api.NewError("E_ORG_CONCURRENT_UPDATE", "该成员信息刚被其他管理员更新，请刷新后重试")
	}
	return nil
}

func (s *Service) lockMembership(ctx context.Context, tx *sql.Tx, orgID, membershipID string) (membershipRecord, error) {
	record, err := scanMembership(tx.QueryRowContext(ctx, `SELECT `+membershipColumns+`
		FROM organization_memberships WHERE id=? AND org_id=? AND status<>'removed' LIMIT 1 FOR UPDATE`, membershipID, orgID))
	if errors.Is(err, sql.ErrNoRows) {
		return membershipRecord{}, api.NewError("E_ORG_MEMBER_NOT_FOUND", "团队成员不存在或已移除")
	}
	return record, err
}

func (s *Service) authorizeTarget(actor actor, target membershipRecord) error {
	if target.role == "owner" {
		return api.NewError("E_ORG_LAST_OWNER", "团队必须保留一名所有者；请先完成所有权转移")
	}
	if !canManageMember(actor.membership.Role, target.role) {
		return api.NewError("E_PERMISSION_DENIED", "你不能管理同级或更高角色的成员")
	}
	return nil
}

func saveScope(ctx context.Context, tx *sql.Tx, orgID, membershipID string, scope ProfileScope) error {
	if _, err := tx.ExecContext(ctx,
		"DELETE FROM organization_profile_group_grants WHERE membership_id=?", membershipID); err != nil {
		return err
	}
	if scope.Mode != "groups" {
		return nil
	}
	for _, groupID := range scope.GroupIDs {
		if _, err := tx.ExecContext(ctx, `INSERT INTO organization_profile_group_grants
			(org_id,membership_id,group_id,created_at) VALUES (?,?,?,UTC_TIMESTAMP(3))`,
			orgID, membershipID, groupID); err != nil {
			return err
		}
	}
	return nil
}

func scopeIncludeUngrouped(scope ProfileScope) bool {
	return scope.IncludeUngrouped != nil && *scope.IncludeUngrouped
}

func (s *Service) UpdateMember(ctx context.Context, userID, membershipID string, input UpdateMemberInput) (MemberView, error) {
	actor, err := s.requireManager(ctx, userID)
	if err != nil {
		return MemberView{}, err
	}
	if input.Role == nil && input.ProfileScope == nil {
		return MemberView{}, api.NewError("E_INVALID_INPUT", "没有需要保存的更改")
	}
	var newRole string
	var newScope ProfileScope
	_, err = store.WithTx(ctx, s.db, func(tx *sql.Tx) (struct{}, error) {
		target, err := s.lockMembership(ctx, tx, actor.org.ID, membershipID)
		if err != nil {
			return struct{}{}, err
		}
		if err := assertExpectedUpdatedAt(input.ExpectedUpdatedAt, target); err != nil {
			return struct{}{}, err
		}
		if err := s.authorizeTarget(actor, target); err != nil {
			return struct{}{}, err
		}
		newRole = target.role
		if input.Role != nil {
			if !canAssignRole(actor.membership.Role, *input.Role) {
				return struct{}{}, api.NewError("E_PERMISSION_DENIED", "你不能授予该角色")
			}
			newRole = *input.Role
		}
		newScope = target.membership(nil).ProfileScope
		if input.ProfileScope != nil {
			newScope, err = normalizeAndValidateScope(*input.ProfileScope)
			if err != nil {
				return struct{}{}, err
			}
		}
		if _, err := tx.ExecContext(ctx, `UPDATE organization_memberships
			SET role=?,profile_scope_mode=?,include_ungrouped=?,permission_version=permission_version+1,
				updated_at=UTC_TIMESTAMP(3)
			WHERE id=? AND org_id=?`, newRole, newScope.Mode, scopeIncludeUngrouped(newScope), membershipID, actor.org.ID); err != nil {
			return struct{}{}, err
		}
		if err := saveScope(ctx, tx, actor.org.ID, membershipID, newScope); err != nil {
			return struct{}{}, err
		}
		return struct{}{}, writeAudit(ctx, tx, actor.org.ID, &actor.membership.ID, "member.updated", "membership", &membershipID,
			map[string]any{"role": newRole, "profileScope": newScope})
	})
	if err != nil {
		return MemberView{}, err
	}
	return s.memberView(ctx, actor.org.ID, membershipID)
}

func (s *Service) SetMemberStatus(ctx context.Context, userID, membershipID string, input MemberStatusInput) (MemberView, error) {
	actor, err := s.requireManager(ctx, userID)
	if err != nil {
		return MemberView{}, err
	}
	if input.Status != "active" && input.Status != "suspended" {
		return MemberView{}, api.NewError("E_INVALID_INPUT", "成员状态无效")
	}
	action := "member.reactivated"
	if input.Status == "suspended" {
		action = "member.suspended"
	}
	_, err = store.WithTx(ctx, s.db, func(tx *sql.Tx) (struct{}, error) {
		target, err := s.lockMembership(ctx, tx, actor.org.ID, membershipID)
		if err != nil {
			return struct{}{}, err
		}
		if err := assertExpectedUpdatedAt(input.ExpectedUpdatedAt, target); err != nil {
			return struct{}{}, err
		}
		if err := s.authorizeTarget(actor, target); err != nil {
			return struct{}{}, err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE organization_memberships
			SET status=?,permission_version=permission_version+1,updated_at=UTC_TIMESTAMP(3)
			WHERE id=? AND org_id=?`, input.Status, membershipID, actor.org.ID); err != nil {
			return struct{}{}, err
		}
		return struct{}{}, writeAudit(ctx, tx, actor.org.ID, &actor.membership.ID, action, "membership", &membershipID, nil)
	})
	if err != nil {
		return MemberView{}, err
	}
	return s.memberView(ctx, actor.org.ID, membershipID)
}

func (s *Service) RemoveMember(ctx context.Context, userID, membershipID, expectedUpdatedAt string) error {
	actor, err := s.requireManager(ctx, userID)
	if err != nil {
		return err
	}
	_, err = store.WithTx(ctx, s.db, func(tx *sql.Tx) (struct{}, error) {
		target, err := s.lockMembership(ctx, tx, actor.org.ID, membershipID)
		if err != nil {
			return struct{}{}, err
		}
		if err := assertExpectedUpdatedAt(expectedUpdatedAt, target); err != nil {
			return struct{}{}, err
		}
		if err := s.authorizeTarget(actor, target); err != nil {
			return struct{}{}, err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE organization_memberships
			SET status='removed',profile_scope_mode='none',include_ungrouped=FALSE,
				permission_version=permission_version+1,updated_at=UTC_TIMESTAMP(3)
			WHERE id=? AND org_id=?`, membershipID, actor.org.ID); err != nil {
			return struct{}{}, err
		}
		if _, err := tx.ExecContext(ctx,
			"DELETE FROM organization_profile_group_grants WHERE membership_id=?", membershipID); err != nil {
			return struct{}{}, err
		}
		return struct{}{}, writeAudit(ctx, tx, actor.org.ID, &actor.membership.ID, "member.removed", "membership", &membershipID, nil)
	})
	return err
}
