package auth

import (
	"context"
	"database/sql"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
	"github.com/yypiao/ShadowEdge/apps/server/internal/security"
	"github.com/yypiao/ShadowEdge/apps/server/internal/store"
)

// 旧版令牌没有 parent_id，仅对刚发生的轮换保留短暂的响应丢失重试窗口。
const legacyRefreshRetryGrace = 60 * time.Second

func (s *Service) Login(ctx context.Context, emailInput, password string, device DeviceInput) (api.AuthGrant, error) {
	row, err := s.userByEmail(ctx, normalizeEmail(emailInput))
	if err != nil || row.status != "active" || !security.VerifyPassword(password, row.passwordHash) {
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return api.AuthGrant{}, err
		}
		return api.AuthGrant{}, api.NewError("E_INVALID_CREDENTIALS", "邮箱或密码错误")
	}
	user := row.user()
	if s.config.RequireEmailVerification && user.EmailVerifiedAt == nil {
		return api.AuthGrant{}, api.NewError("E_EMAIL_NOT_VERIFIED", "请先完成邮箱验证")
	}
	deviceID := device.DeviceID
	if deviceID == "" {
		deviceID = uuid.NewString()
	} else {
		var ownerID string
		err := s.db.QueryRowContext(ctx, "SELECT user_id FROM devices WHERE id=? LIMIT 1", deviceID).Scan(&ownerID)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return api.AuthGrant{}, err
		}
		// 同一电脑的本地设备标识按账号隔离，避免把一个账号的设备覆盖给另一个账号。
		if err == nil && ownerID != user.ID {
			deviceID = uuid.NewString()
		}
	}
	if _, err := s.db.ExecContext(ctx, `INSERT INTO devices (id,user_id,name,platform,last_seen_at,created_at)
		VALUES (?,?,?,?,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))
		ON DUPLICATE KEY UPDATE name=VALUES(name),platform=VALUES(platform),last_seen_at=UTC_TIMESTAMP(3),revoked_at=NULL`,
		deviceID, user.ID, device.Name, device.Platform); err != nil {
		return api.AuthGrant{}, err
	}
	return s.createSession(ctx, user.ID, deviceID)
}

func (s *Service) Refresh(ctx context.Context, refreshToken string) (api.AuthGrant, error) {
	type rotatedGrant struct {
		sessionID, userID, deviceID, refreshToken string
		reused                                    bool
	}
	rotated, err := store.WithTx(ctx, s.db, func(tx *sql.Tx) (rotatedGrant, error) {
		var current refreshRow
		err := tx.QueryRowContext(ctx,
			"SELECT id,session_id,expires_at,rotated_at,reused_at FROM refresh_tokens WHERE token_hash=? LIMIT 1 FOR UPDATE",
			security.TokenHash(refreshToken)).Scan(&current.id, &current.sessionID, &current.expiresAt, &current.rotatedAt, &current.reusedAt)
		if errors.Is(err, sql.ErrNoRows) {
			return rotatedGrant{}, api.NewError("E_AUTH_SESSION_EXPIRED", "登录会话无效，请重新登录")
		}
		if err != nil {
			return rotatedGrant{}, err
		}
		if current.rotatedAt.Valid || current.reusedAt.Valid {
			retryAfterLostResponse := false
			if current.rotatedAt.Valid {
				var childCount, usedChildCount int
				if err := tx.QueryRowContext(ctx,
					`SELECT COUNT(*), COALESCE(SUM(rotated_at IS NOT NULL), 0)
					   FROM refresh_tokens WHERE parent_id=?`, current.id).Scan(&childCount, &usedChildCount); err != nil {
					return rotatedGrant{}, err
				}
				// 后继令牌尚未使用，说明上一次响应很可能没有回到客户端。
				// 一旦后继令牌已正常轮换，旧令牌再次出现就仍按盗用风险处理。
				retryAfterLostResponse = childCount > 0 && usedChildCount == 0
				if childCount == 0 {
					retryAfterLostResponse = time.Since(current.rotatedAt.Time) <= legacyRefreshRetryGrace
				}
			}
			if !retryAfterLostResponse {
				if _, err := tx.ExecContext(ctx, "UPDATE refresh_tokens SET reused_at=UTC_TIMESTAMP(3) WHERE id=?", current.id); err != nil {
					return rotatedGrant{}, err
				}
				if _, err := tx.ExecContext(ctx, "UPDATE auth_sessions SET revoked_at=UTC_TIMESTAMP(3) WHERE id=?", current.sessionID); err != nil {
					return rotatedGrant{}, err
				}
				return rotatedGrant{reused: true}, nil
			}
		}
		if expired(current.expiresAt) {
			return rotatedGrant{}, api.NewError("E_AUTH_SESSION_EXPIRED", "登录会话已过期，请重新登录")
		}
		var session sessionRow
		err = tx.QueryRowContext(ctx,
			"SELECT id,user_id,device_id,expires_at,revoked_at FROM auth_sessions WHERE id=? LIMIT 1 FOR UPDATE", current.sessionID).Scan(
			&session.id, &session.userID, &session.deviceID, &session.expiresAt, &session.revokedAt)
		if err == sql.ErrNoRows || (err == nil && (session.revokedAt.Valid || expired(session.expiresAt))) {
			return rotatedGrant{}, api.NewError("E_AUTH_SESSION_EXPIRED", "登录会话已失效，请重新登录")
		}
		if err != nil {
			return rotatedGrant{}, err
		}
		nextToken, err := security.RandomToken(32)
		if err != nil {
			return rotatedGrant{}, err
		}
		if current.rotatedAt.Valid {
			if _, err := tx.ExecContext(ctx, "UPDATE refresh_tokens SET reused_at=UTC_TIMESTAMP(3) WHERE id=?", current.id); err != nil {
				return rotatedGrant{}, err
			}
		} else {
			if _, err := tx.ExecContext(ctx, "UPDATE refresh_tokens SET rotated_at=UTC_TIMESTAMP(3) WHERE id=?", current.id); err != nil {
				return rotatedGrant{}, err
			}
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO refresh_tokens (id,session_id,parent_id,token_hash,created_at,expires_at)
			VALUES (?,?,?,?,UTC_TIMESTAMP(3),DATE_ADD(UTC_TIMESTAMP(3),INTERVAL ? SECOND))`,
			uuid.NewString(), session.id, current.id, security.TokenHash(nextToken), s.config.RefreshTokenSeconds); err != nil {
			return rotatedGrant{}, err
		}
		return rotatedGrant{sessionID: session.id, userID: session.userID, deviceID: session.deviceID, refreshToken: nextToken}, nil
	})
	if err != nil {
		return api.AuthGrant{}, err
	}
	if rotated.reused {
		return api.AuthGrant{}, api.NewError("E_AUTH_SESSION_EXPIRED", "检测到登录令牌重复使用，会话已撤销")
	}
	return s.grant(ctx, rotated.sessionID, rotated.userID, rotated.deviceID, rotated.refreshToken)
}

func (s *Service) Logout(ctx context.Context, sessionID string) error {
	_, err := s.db.ExecContext(ctx,
		"UPDATE auth_sessions SET revoked_at=UTC_TIMESTAMP(3) WHERE id=? AND revoked_at IS NULL", sessionID)
	return err
}

func (s *Service) AssertSession(ctx context.Context, sessionID, userID string) error {
	var id string
	err := s.db.QueryRowContext(ctx, `SELECT id FROM auth_sessions
		WHERE id=? AND user_id=? AND revoked_at IS NULL AND expires_at>UTC_TIMESTAMP(3) LIMIT 1`, sessionID, userID).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return api.NewError("E_AUTH_SESSION_EXPIRED", "登录会话已失效，请重新登录")
	}
	return err
}

func (s *Service) createSession(ctx context.Context, userID, deviceID string) (api.AuthGrant, error) {
	sessionID := uuid.NewString()
	refreshToken, err := security.RandomToken(32)
	if err != nil {
		return api.AuthGrant{}, err
	}
	_, err = store.WithTx(ctx, s.db, func(tx *sql.Tx) (struct{}, error) {
		if _, err := tx.ExecContext(ctx, `INSERT INTO auth_sessions (id,user_id,device_id,created_at,expires_at)
			VALUES (?,?,?,UTC_TIMESTAMP(3),DATE_ADD(UTC_TIMESTAMP(3),INTERVAL ? SECOND))`,
			sessionID, userID, deviceID, s.config.RefreshTokenSeconds); err != nil {
			return struct{}{}, err
		}
		_, err := tx.ExecContext(ctx, `INSERT INTO refresh_tokens (id,session_id,parent_id,token_hash,created_at,expires_at)
			VALUES (?,?,NULL,?,UTC_TIMESTAMP(3),DATE_ADD(UTC_TIMESTAMP(3),INTERVAL ? SECOND))`,
			uuid.NewString(), sessionID, security.TokenHash(refreshToken), s.config.RefreshTokenSeconds)
		return struct{}{}, err
	})
	if err != nil {
		return api.AuthGrant{}, err
	}
	return s.grant(ctx, sessionID, userID, deviceID, refreshToken)
}

func (s *Service) grant(ctx context.Context, sessionID, userID, deviceID, refreshToken string) (api.AuthGrant, error) {
	user, workspace, err := s.Me(ctx, userID)
	if err != nil {
		return api.AuthGrant{}, err
	}
	return api.AuthGrant{SessionID: sessionID, RefreshToken: refreshToken, User: user, Workspace: workspace, DeviceID: deviceID}, nil
}
