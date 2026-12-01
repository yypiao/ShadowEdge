package auth

import (
	"context"
	"database/sql"

	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
)

func scanUser(scanner interface{ Scan(...any) error }) (userRow, error) {
	var row userRow
	err := scanner.Scan(&row.id, &row.email, &row.displayName, &row.passwordHash, &row.status,
		&row.emailVerifiedAt, &row.createdAt, &row.updatedAt)
	return row, err
}

const userColumns = "id,email,display_name,password_hash,status,email_verified_at,created_at,updated_at"

func (s *Service) userByEmail(ctx context.Context, email string) (userRow, error) {
	return scanUser(s.db.QueryRowContext(ctx, "SELECT "+userColumns+" FROM users WHERE email=? LIMIT 1", email))
}

func (s *Service) userByID(ctx context.Context, id string) (userRow, error) {
	return scanUser(s.db.QueryRowContext(ctx, "SELECT "+userColumns+" FROM users WHERE id=? LIMIT 1", id))
}

func (s *Service) workspaceByUser(ctx context.Context, userID string) (workspaceRow, error) {
	var row workspaceRow
	err := s.db.QueryRowContext(ctx,
		"SELECT id,owner_user_id,created_at FROM personal_workspaces WHERE owner_user_id=? LIMIT 1", userID).Scan(
		&row.id, &row.ownerUserID, &row.createdAt)
	return row, err
}

func (s *Service) Me(ctx context.Context, userID string) (api.User, api.PersonalWorkspace, error) {
	user, err := s.userByID(ctx, userID)
	if err == sql.ErrNoRows {
		return api.User{}, api.PersonalWorkspace{}, api.NewError("E_AUTH_REQUIRED", "账号或个人工作区不存在")
	}
	if err != nil {
		return api.User{}, api.PersonalWorkspace{}, err
	}
	workspace, err := s.workspaceByUser(ctx, userID)
	if err == sql.ErrNoRows {
		return api.User{}, api.PersonalWorkspace{}, api.NewError("E_AUTH_REQUIRED", "账号或个人工作区不存在")
	}
	if err != nil {
		return api.User{}, api.PersonalWorkspace{}, err
	}
	return user.user(), workspace.workspace(), nil
}
