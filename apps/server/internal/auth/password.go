package auth

import (
	"context"
	"database/sql"
	"time"

	"github.com/google/uuid"
	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
	"github.com/yypiao/ShadowEdge/apps/server/internal/security"
	"github.com/yypiao/ShadowEdge/apps/server/internal/store"
)

func (s *Service) ResetPassword(ctx context.Context, secret, newPassword string) (string, error) {
	passwordHash, err := security.HashPassword(newPassword)
	if err != nil {
		return "", api.NewError("E_INVALID_INPUT", err.Error())
	}
	return store.WithTx(ctx, s.db, func(tx *sql.Tx) (string, error) {
		var challenge challengeRow
		err := tx.QueryRowContext(ctx, `SELECT id,email,secret_hash,attempts,expires_at FROM email_challenges
			WHERE purpose='reset-password' AND consumed_at IS NULL AND secret_hash=?
			ORDER BY created_at DESC LIMIT 1 FOR UPDATE`, security.TokenHash(secret)).Scan(
			&challenge.id, &challenge.email, &challenge.secretHash, &challenge.attempts, &challenge.expiresAt)
		if err == sql.ErrNoRows || (err == nil && expired(challenge.expiresAt)) {
			return "", api.NewError("E_VERIFICATION_CODE_EXPIRED", "密码重置链接无效或已过期")
		}
		if err != nil {
			return "", err
		}
		if _, err := tx.ExecContext(ctx,
			"UPDATE users SET password_hash=?,updated_at=UTC_TIMESTAMP(3) WHERE email=?", passwordHash, challenge.email); err != nil {
			return "", err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE auth_sessions SET revoked_at=UTC_TIMESTAMP(3)
			WHERE user_id=(SELECT id FROM users WHERE email=?) AND revoked_at IS NULL`, challenge.email); err != nil {
			return "", err
		}
		if _, err := tx.ExecContext(ctx,
			"UPDATE email_challenges SET consumed_at=UTC_TIMESTAMP(3) WHERE id=? AND consumed_at IS NULL", challenge.id); err != nil {
			return "", err
		}
		return timestamp(time.Now()), nil
	})
}

func (s *Service) sendChallenge(ctx context.Context, email, purpose string) error {
	var secret string
	var err error
	if purpose == "verify-email" {
		secret, err = security.VerificationCode()
	} else {
		secret, err = security.RandomToken(32)
	}
	if err != nil {
		return err
	}
	if _, err := s.db.ExecContext(ctx, `INSERT INTO email_challenges
		(id,email,purpose,secret_hash,created_at,expires_at)
		VALUES (?,?,?,?,UTC_TIMESTAMP(3),DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 10 MINUTE))`,
		uuid.NewString(), email, purpose, security.TokenHash(secret)); err != nil {
		return err
	}
	subject, text := "ShadowEdge 密码重置", "你的密码重置令牌是 "+secret+"，10 分钟内有效。"
	if purpose == "verify-email" {
		subject, text = "ShadowEdge 邮箱验证码", "你的验证码是 "+secret+"，10 分钟内有效。"
	}
	return s.mailer.Send(email, subject, text)
}

func (s *Service) consumeChallenge(ctx context.Context, tx *sql.Tx, email, code string) (bool, error) {
	var challenge challengeRow
	err := tx.QueryRowContext(ctx, `SELECT id,email,secret_hash,attempts,expires_at FROM email_challenges
		WHERE email=? AND purpose='verify-email' AND consumed_at IS NULL ORDER BY created_at DESC LIMIT 1 FOR UPDATE`, email).Scan(
		&challenge.id, &challenge.email, &challenge.secretHash, &challenge.attempts, &challenge.expiresAt)
	if err == sql.ErrNoRows || (err == nil && expired(challenge.expiresAt)) {
		return false, api.NewError("E_VERIFICATION_CODE_EXPIRED", "验证码已过期，请重新发送")
	}
	if err != nil {
		return false, err
	}
	if challenge.attempts >= 5 || challenge.secretHash != security.TokenHash(code) {
		if _, err := tx.ExecContext(ctx, "UPDATE email_challenges SET attempts=attempts+1 WHERE id=?", challenge.id); err != nil {
			return false, err
		}
		return false, nil
	}
	_, err = tx.ExecContext(ctx,
		"UPDATE email_challenges SET consumed_at=UTC_TIMESTAMP(3) WHERE id=? AND consumed_at IS NULL", challenge.id)
	return err == nil, err
}
