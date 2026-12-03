package organization

import (
	"context"
	"database/sql"
	"errors"
	"net/mail"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
	"github.com/yypiao/ShadowEdge/apps/server/internal/store"
)

const invitationTTL = 72 * time.Hour

type invitationRecord struct {
	id, orgID, email, role, invitedBy, scopeMode string
	displayName                                  sql.NullString
	includeUngrouped                             bool
	createdAt, expiresAt                         time.Time
	acceptedAt, revokedAt                        sql.NullTime
}

const invitationColumns = `id,org_id,email,display_name,role,profile_scope_mode,include_ungrouped,
	invited_by,created_at,expires_at,accepted_at,revoked_at`

func scanInvitation(scanner interface{ Scan(...any) error }) (invitationRecord, error) {
	var record invitationRecord
	err := scanner.Scan(&record.id, &record.orgID, &record.email, &record.displayName, &record.role,
		&record.scopeMode, &record.includeUngrouped, &record.invitedBy, &record.createdAt, &record.expiresAt,
		&record.acceptedAt, &record.revokedAt)
	return record, err
}

func (record invitationRecord) invitation() Invitation {
	scope := ProfileScope{Mode: record.scopeMode}
	if record.scopeMode == "groups" {
		include := record.includeUngrouped
		scope.IncludeUngrouped = &include
		scope.GroupIDs = []string{}
	}
	status := "pending"
	if record.acceptedAt.Valid {
		status = "accepted"
	} else if record.revokedAt.Valid {
		status = "revoked"
	} else if !record.expiresAt.After(time.Now().UTC()) {
		status = "expired"
	}
	var displayName *string
	if record.displayName.Valid {
		value := record.displayName.String
		displayName = &value
	}
	return Invitation{
		ID: record.id, OrgID: record.orgID, Email: record.email, DisplayName: displayName,
		Role: record.role, ProfileScope: scope, Status: status, InvitedBy: record.invitedBy,
		CreatedAt: formatTime(record.createdAt), ExpiresAt: formatTime(record.expiresAt),
		AcceptedAt: nullableTime(record.acceptedAt), RevokedAt: nullableTime(record.revokedAt),
	}
}

func normalizeEmail(value string) (string, error) {
	email := strings.ToLower(strings.TrimSpace(value))
	address, err := mail.ParseAddress(email)
	if err != nil || address.Address != email || len(email) > 320 {
		return "", api.NewError("E_INVALID_INPUT", "邮箱格式无效")
	}
	return email, nil
}

func normalizeDisplayName(value *string) (*string, error) {
	if value == nil {
		return nil, nil
	}
	trimmed := strings.TrimSpace(*value)
	if trimmed == "" {
		return nil, nil
	}
	if utf8.RuneCountInString(trimmed) > 120 {
		return nil, api.NewError("E_INVALID_INPUT", "成员备注不能超过 120 个字符")
	}
	return &trimmed, nil
}

func (s *Service) invitationByID(ctx context.Context, orgID, invitationID string) (Invitation, error) {
	record, err := scanInvitation(s.db.QueryRowContext(ctx, `SELECT `+invitationColumns+`
		FROM organization_invitations WHERE id=? AND org_id=? LIMIT 1`, invitationID, orgID))
	if errors.Is(err, sql.ErrNoRows) {
		return Invitation{}, api.NewError("E_ORG_INVITATION_NOT_FOUND", "邀请不存在")
	}
	if err != nil {
		return Invitation{}, err
	}
	invitation := record.invitation()
	ids, err := s.groupIDsForInvitation(ctx, invitationID)
	if err != nil {
		return Invitation{}, err
	}
	if invitation.ProfileScope.Mode == "groups" {
		invitation.ProfileScope.GroupIDs = ids
	}
	return invitation, nil
}

// 邀请的分组范围先写入 membership 临时 ID 对应的授权行，接受时随正式成员 ID 迁移。
// 为避免把未接受邀请误当成员，实际使用 invitation_group_grants 表；该函数在迁移后读取。
func (s *Service) groupIDsForInvitation(ctx context.Context, invitationID string) ([]string, error) {
	rows, err := s.db.QueryContext(ctx,
		"SELECT group_id FROM organization_invitation_group_grants WHERE invitation_id=? ORDER BY group_id", invitationID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	ids := make([]string, 0)
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

func saveInvitationScope(ctx context.Context, tx *sql.Tx, invitationID string, scope ProfileScope) error {
	if _, err := tx.ExecContext(ctx,
		"DELETE FROM organization_invitation_group_grants WHERE invitation_id=?", invitationID); err != nil {
		return err
	}
	for _, groupID := range scope.GroupIDs {
		if _, err := tx.ExecContext(ctx, `INSERT INTO organization_invitation_group_grants
			(invitation_id,group_id,created_at) VALUES (?,?,UTC_TIMESTAMP(3))`, invitationID, groupID); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) Invite(ctx context.Context, userID string, input InviteInput) (Invitation, error) {
	actor, err := s.requireManager(ctx, userID)
	if err != nil {
		return Invitation{}, err
	}
	email, err := normalizeEmail(input.Email)
	if err != nil {
		return Invitation{}, err
	}
	displayName, err := normalizeDisplayName(input.DisplayName)
	if err != nil {
		return Invitation{}, err
	}
	if !canAssignRole(actor.membership.Role, input.Role) {
		return Invitation{}, api.NewError("E_PERMISSION_DENIED", "你不能邀请该角色")
	}
	scope, err := normalizeAndValidateScope(input.ProfileScope)
	if err != nil {
		return Invitation{}, err
	}
	invitationID := uuid.NewString()
	_, err = store.WithTx(ctx, s.db, func(tx *sql.Tx) (struct{}, error) {
		var lockedOrg string
		if err := tx.QueryRowContext(ctx, "SELECT id FROM organizations WHERE id=? FOR UPDATE", actor.org.ID).Scan(&lockedOrg); err != nil {
			return struct{}{}, err
		}
		var invitedUserID string
		err := tx.QueryRowContext(ctx, "SELECT id FROM users WHERE email=? LIMIT 1", email).Scan(&invitedUserID)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return struct{}{}, err
		}
		if err == nil {
			var membershipStatus string
			membershipErr := tx.QueryRowContext(ctx,
				"SELECT status FROM organization_memberships WHERE org_id=? AND user_id=? LIMIT 1", actor.org.ID, invitedUserID).Scan(&membershipStatus)
			if membershipErr == nil && membershipStatus != "removed" {
				return struct{}{}, api.NewError("E_ORG_MEMBER_EXISTS", "该邮箱已是团队成员")
			}
			if membershipErr != nil && !errors.Is(membershipErr, sql.ErrNoRows) {
				return struct{}{}, membershipErr
			}
		}
		var pendingID string
		pendingErr := tx.QueryRowContext(ctx, `SELECT id FROM organization_invitations
			WHERE org_id=? AND email=? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at>UTC_TIMESTAMP(3)
			LIMIT 1 FOR UPDATE`, actor.org.ID, email).Scan(&pendingID)
		if pendingErr == nil {
			return struct{}{}, api.NewError("E_ORG_INVITATION_EXISTS", "该邮箱已有待接受邀请")
		}
		if !errors.Is(pendingErr, sql.ErrNoRows) {
			return struct{}{}, pendingErr
		}
		now := time.Now().UTC()
		if _, err := tx.ExecContext(ctx, `INSERT INTO organization_invitations
			(id,org_id,email,display_name,role,profile_scope_mode,include_ungrouped,invited_by,created_at,expires_at)
			VALUES (?,?,?,?,?,?,?,?,?,?)`, invitationID, actor.org.ID, email, displayName, input.Role, scope.Mode,
			scopeIncludeUngrouped(scope), actor.membership.ID, now, now.Add(invitationTTL)); err != nil {
			return struct{}{}, err
		}
		if err := saveInvitationScope(ctx, tx, invitationID, scope); err != nil {
			return struct{}{}, err
		}
		return struct{}{}, writeAudit(ctx, tx, actor.org.ID, &actor.membership.ID, "invitation.created", "invitation", &invitationID,
			map[string]any{"role": input.Role, "profileScope": scope})
	})
	if err != nil {
		return Invitation{}, err
	}
	return s.invitationByID(ctx, actor.org.ID, invitationID)
}

func (s *Service) listInvitations(ctx context.Context, orgID string) ([]Invitation, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT `+invitationColumns+` FROM organization_invitations
		WHERE org_id=? ORDER BY created_at DESC LIMIT 100`, orgID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	invitations := make([]Invitation, 0)
	for rows.Next() {
		record, err := scanInvitation(rows)
		if err != nil {
			return nil, err
		}
		invitation := record.invitation()
		ids, err := s.groupIDsForInvitation(ctx, invitation.ID)
		if err != nil {
			return nil, err
		}
		if invitation.ProfileScope.Mode == "groups" {
			invitation.ProfileScope.GroupIDs = ids
		}
		invitations = append(invitations, invitation)
	}
	return invitations, rows.Err()
}

func (s *Service) RevokeInvitation(ctx context.Context, userID, invitationID string) error {
	actor, err := s.requireManager(ctx, userID)
	if err != nil {
		return err
	}
	_, err = store.WithTx(ctx, s.db, func(tx *sql.Tx) (struct{}, error) {
		record, err := scanInvitation(tx.QueryRowContext(ctx, `SELECT `+invitationColumns+`
			FROM organization_invitations WHERE id=? AND org_id=? LIMIT 1 FOR UPDATE`, invitationID, actor.org.ID))
		if errors.Is(err, sql.ErrNoRows) {
			return struct{}{}, api.NewError("E_ORG_INVITATION_NOT_FOUND", "邀请不存在")
		}
		if err != nil {
			return struct{}{}, err
		}
		if !canManageMember(actor.membership.Role, record.role) {
			return struct{}{}, api.NewError("E_PERMISSION_DENIED", "你不能撤销该角色的邀请")
		}
		if record.acceptedAt.Valid || record.revokedAt.Valid || !record.expiresAt.After(time.Now().UTC()) {
			return struct{}{}, api.NewError("E_ORG_INVITATION_INVALID_STATE", "该邀请已结束，不能重复撤销")
		}
		if _, err := tx.ExecContext(ctx,
			"UPDATE organization_invitations SET revoked_at=UTC_TIMESTAMP(3) WHERE id=?", invitationID); err != nil {
			return struct{}{}, err
		}
		return struct{}{}, writeAudit(ctx, tx, actor.org.ID, &actor.membership.ID, "invitation.revoked", "invitation", &invitationID, nil)
	})
	return err
}

func (s *Service) userEmail(ctx context.Context, userID string) (string, error) {
	var email string
	err := s.db.QueryRowContext(ctx, "SELECT email FROM users WHERE id=? LIMIT 1", userID).Scan(&email)
	if errors.Is(err, sql.ErrNoRows) {
		return "", api.NewError("E_AUTH_REQUIRED", "账号不存在")
	}
	return email, err
}

func (s *Service) PendingInvitations(ctx context.Context, userID string) ([]PendingInvitation, error) {
	email, err := s.userEmail(ctx, userID)
	if err != nil {
		return nil, err
	}
	rows, err := s.db.QueryContext(ctx, `SELECT i.id,i.org_id,i.email,i.display_name,i.role,i.profile_scope_mode,
		i.include_ungrouped,i.invited_by,i.created_at,i.expires_at,i.accepted_at,i.revoked_at,o.name
		FROM organization_invitations i JOIN organizations o ON o.id=i.org_id
		WHERE i.email=? AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at>UTC_TIMESTAMP(3)
		ORDER BY i.created_at DESC LIMIT 50`, email)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := make([]PendingInvitation, 0)
	for rows.Next() {
		var record invitationRecord
		var orgName string
		targets := append([]any{&record.id, &record.orgID, &record.email, &record.displayName, &record.role,
			&record.scopeMode, &record.includeUngrouped, &record.invitedBy, &record.createdAt, &record.expiresAt,
			&record.acceptedAt, &record.revokedAt}, &orgName)
		if err := rows.Scan(targets...); err != nil {
			return nil, err
		}
		invitation := record.invitation()
		ids, err := s.groupIDsForInvitation(ctx, invitation.ID)
		if err != nil {
			return nil, err
		}
		if invitation.ProfileScope.Mode == "groups" {
			invitation.ProfileScope.GroupIDs = ids
		}
		result = append(result, PendingInvitation{Invitation: invitation, OrganizationName: orgName})
	}
	return result, rows.Err()
}

func (s *Service) AcceptInvitation(ctx context.Context, userID, invitationID string) (CurrentContext, error) {
	email, err := s.userEmail(ctx, userID)
	if err != nil {
		return CurrentContext{}, err
	}
	membershipID := uuid.NewString()
	_, err = store.WithTx(ctx, s.db, func(tx *sql.Tx) (struct{}, error) {
		var lockedUser string
		if err := tx.QueryRowContext(ctx, "SELECT id FROM users WHERE id=? FOR UPDATE", userID).Scan(&lockedUser); err != nil {
			return struct{}{}, err
		}
		record, err := scanInvitation(tx.QueryRowContext(ctx, `SELECT `+invitationColumns+`
			FROM organization_invitations WHERE id=? AND email=? LIMIT 1 FOR UPDATE`, invitationID, email))
		if errors.Is(err, sql.ErrNoRows) {
			return struct{}{}, api.NewError("E_ORG_INVITATION_NOT_FOUND", "邀请不存在或不属于当前登录邮箱")
		}
		if err != nil {
			return struct{}{}, err
		}
		if record.acceptedAt.Valid {
			return struct{}{}, api.NewError("E_ORG_INVITATION_INVALID_STATE", "邀请已接受")
		}
		if record.revokedAt.Valid {
			return struct{}{}, api.NewError("E_ORG_INVITATION_INVALID_STATE", "邀请已撤销")
		}
		if !record.expiresAt.After(time.Now().UTC()) {
			return struct{}{}, api.NewError("E_ORG_INVITATION_EXPIRED", "邀请已过期，请联系管理员重新邀请")
		}
		var existingOrg string
		err = tx.QueryRowContext(ctx, `SELECT org_id FROM organization_memberships
			WHERE user_id=? AND status IN ('active','suspended') LIMIT 1`, userID).Scan(&existingOrg)
		if err == nil {
			return struct{}{}, api.NewError("E_ORG_MEMBER_EXISTS", "你已经加入一个团队；多团队切换将在后续开放")
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return struct{}{}, err
		}
		var existingID, existingStatus string
		err = tx.QueryRowContext(ctx, `SELECT id,status FROM organization_memberships
			WHERE org_id=? AND user_id=? LIMIT 1 FOR UPDATE`, record.orgID, userID).Scan(&existingID, &existingStatus)
		switch {
		case err == nil && existingStatus == "suspended":
			return struct{}{}, api.NewError("E_ORG_MEMBER_SUSPENDED", "你的成员身份已停用，不能通过新邀请自行恢复")
		case err == nil && existingStatus != "removed":
			return struct{}{}, api.NewError("E_ORG_MEMBER_EXISTS", "你已是该团队成员")
		case err == nil:
			membershipID = existingID
			_, err = tx.ExecContext(ctx, `UPDATE organization_memberships
				SET role=?,profile_scope_mode=?,include_ungrouped=?,status='active',joined_at=UTC_TIMESTAMP(3),
					permission_version=permission_version+1,updated_at=UTC_TIMESTAMP(3)
				WHERE id=?`, record.role, record.scopeMode, record.includeUngrouped, membershipID)
			if err != nil {
				return struct{}{}, err
			}
		case errors.Is(err, sql.ErrNoRows):
			now := time.Now().UTC()
			_, err = tx.ExecContext(ctx, `INSERT INTO organization_memberships
				(id,org_id,user_id,role,profile_scope_mode,include_ungrouped,status,permission_version,joined_at,created_at,updated_at)
				VALUES (?,?,?,?,?,?,'active',1,?,?,?)`, membershipID, record.orgID, userID, record.role,
				record.scopeMode, record.includeUngrouped, now, now, now)
			if err != nil {
				return struct{}{}, err
			}
		default:
			return struct{}{}, err
		}
		if _, err := tx.ExecContext(ctx,
			"DELETE FROM organization_profile_group_grants WHERE membership_id=?", membershipID); err != nil {
			return struct{}{}, err
		}
		rows, err := tx.QueryContext(ctx,
			"SELECT group_id FROM organization_invitation_group_grants WHERE invitation_id=?", invitationID)
		if err != nil {
			return struct{}{}, err
		}
		var groupIDs []string
		for rows.Next() {
			var groupID string
			if err := rows.Scan(&groupID); err != nil {
				rows.Close()
				return struct{}{}, err
			}
			groupIDs = append(groupIDs, groupID)
		}
		if err := rows.Close(); err != nil {
			return struct{}{}, err
		}
		for _, groupID := range groupIDs {
			if _, err := tx.ExecContext(ctx, `INSERT INTO organization_profile_group_grants
				(org_id,membership_id,group_id,created_at) VALUES (?,?,?,UTC_TIMESTAMP(3))`,
				record.orgID, membershipID, groupID); err != nil {
				return struct{}{}, err
			}
		}
		if _, err := tx.ExecContext(ctx,
			"UPDATE organization_invitations SET accepted_at=UTC_TIMESTAMP(3) WHERE id=?", invitationID); err != nil {
			return struct{}{}, err
		}
		return struct{}{}, writeAudit(ctx, tx, record.orgID, &membershipID, "invitation.accepted", "invitation", &invitationID, nil)
	})
	if err != nil {
		return CurrentContext{}, err
	}
	current, err := s.Current(ctx, userID)
	if err != nil {
		return CurrentContext{}, err
	}
	if current == nil {
		return CurrentContext{}, api.NewError("E_ORG_MEMBERSHIP_REQUIRED", "加入团队失败，请重试")
	}
	return *current, nil
}
