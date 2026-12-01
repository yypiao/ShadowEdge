package auth

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"

	"github.com/go-sql-driver/mysql"
	"github.com/google/uuid"
	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
	"github.com/yypiao/ShadowEdge/apps/server/internal/config"
	"github.com/yypiao/ShadowEdge/apps/server/internal/mail"
	"github.com/yypiao/ShadowEdge/apps/server/internal/security"
	"github.com/yypiao/ShadowEdge/apps/server/internal/store"
)

type DeviceInput struct {
	DeviceID string
	Name     string
	Platform string
}

type Service struct {
	db     *sql.DB
	mailer mail.Mailer
	config config.Config
}

func NewService(db *sql.DB, mailer mail.Mailer, cfg config.Config) *Service {
	return &Service{db: db, mailer: mailer, config: cfg}
}

type userRow struct {
	id, email, displayName, passwordHash, status string
	emailVerifiedAt, createdAt, updatedAt        sql.NullTime
}

type workspaceRow struct {
	id, ownerUserID string
	createdAt       time.Time
}

type sessionRow struct {
	id, userID, deviceID string
	expiresAt            time.Time
	revokedAt            sql.NullTime
}

type refreshRow struct {
	id, sessionID string
	expiresAt     time.Time
	rotatedAt     sql.NullTime
	reusedAt      sql.NullTime
}

type challengeRow struct {
	id, email, secretHash string
	attempts              int
	expiresAt             time.Time
}

func timestamp(value time.Time) string {
	return value.UTC().Format("2006-01-02T15:04:05.000Z")
}

func nullableTimestamp(value sql.NullTime) *string {
	if !value.Valid {
		return nil
	}
	result := timestamp(value.Time)
	return &result
}

func (row userRow) user() api.User {
	return api.User{ID: row.id, Email: row.email, DisplayName: row.displayName, Status: row.status,
		EmailVerifiedAt: nullableTimestamp(row.emailVerifiedAt), CreatedAt: timestamp(row.createdAt.Time),
		UpdatedAt: timestamp(row.updatedAt.Time)}
}

func (row workspaceRow) workspace() api.PersonalWorkspace {
	return api.PersonalWorkspace{ID: row.id, OwnerUserID: row.ownerUserID, CreatedAt: timestamp(row.createdAt)}
}

func normalizeEmail(value string) string { return strings.ToLower(strings.TrimSpace(value)) }
func expired(value time.Time) bool       { return !value.After(time.Now()) }

func isDuplicate(err error) bool {
	var mysqlErr *mysql.MySQLError
	return errors.As(err, &mysqlErr) && mysqlErr.Number == 1062
}

func (s *Service) Register(ctx context.Context, emailInput, displayName, password string) (bool, error) {
	email := normalizeEmail(emailInput)
	if _, err := s.userByEmail(ctx, email); err == nil {
		return s.config.RequireEmailVerification, nil
	} else if !errors.Is(err, sql.ErrNoRows) {
		return false, err
	}
	passwordHash, err := security.HashPassword(password)
	if err != nil {
		return false, api.NewError("E_INVALID_INPUT", err.Error())
	}
	userID, workspaceID := uuid.NewString(), uuid.NewString()
	_, err = store.WithTx(ctx, s.db, func(tx *sql.Tx) (struct{}, error) {
		verified := 0
		if s.config.RequireEmailVerification {
			verified = 1
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO users
			(id,email,display_name,password_hash,status,email_verified_at,created_at,updated_at)
			VALUES (?,?,?,?,'active',IF(?=0,UTC_TIMESTAMP(3),NULL),UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))`,
			userID, email, strings.TrimSpace(displayName), passwordHash, verified); err != nil {
			return struct{}{}, err
		}
		if _, err := tx.ExecContext(ctx,
			"INSERT INTO personal_workspaces (id,owner_user_id,created_at) VALUES (?,?,UTC_TIMESTAMP(3))", workspaceID, userID); err != nil {
			return struct{}{}, err
		}
		_, err := tx.ExecContext(ctx,
			"INSERT INTO sync_workspace_state (workspace_id,updated_at) VALUES (?,UTC_TIMESTAMP(3))", workspaceID)
		return struct{}{}, err
	})
	if isDuplicate(err) {
		return s.config.RequireEmailVerification, nil
	}
	if err != nil {
		return false, err
	}
	if s.config.RequireEmailVerification {
		if err := s.sendChallenge(ctx, email, "verify-email"); err != nil {
			return false, err
		}
	}
	return s.config.RequireEmailVerification, nil
}

func (s *Service) VerifyEmail(ctx context.Context, emailInput, code string) (string, error) {
	email := normalizeEmail(emailInput)
	valid, err := store.WithTx(ctx, s.db, func(tx *sql.Tx) (bool, error) {
		ok, err := s.consumeChallenge(ctx, tx, email, code)
		if err != nil || !ok {
			return ok, err
		}
		_, err = tx.ExecContext(ctx, `UPDATE users SET email_verified_at=UTC_TIMESTAMP(3),updated_at=UTC_TIMESTAMP(3)
			WHERE email=? AND email_verified_at IS NULL`, email)
		return true, err
	})
	if err != nil {
		return "", err
	}
	if !valid {
		return "", api.NewError("E_VERIFICATION_CODE_INVALID", "验证码错误")
	}
	row, err := s.userByEmail(ctx, email)
	if err != nil || !row.emailVerifiedAt.Valid {
		return "", api.NewError("E_INVALID_CREDENTIALS", "邮箱验证失败")
	}
	return timestamp(row.emailVerifiedAt.Time), nil
}

func (s *Service) ResendVerification(ctx context.Context, emailInput string) error {
	email := normalizeEmail(emailInput)
	row, err := s.userByEmail(ctx, email)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if row.emailVerifiedAt.Valid {
		return nil
	}
	return s.sendChallenge(ctx, email, "verify-email")
}

func (s *Service) ForgotPassword(ctx context.Context, emailInput string) error {
	if s.config.SMTPURL == "" {
		return api.RetryableError("E_AUTH_SERVICE_UNAVAILABLE", "密码找回邮件服务尚未配置")
	}
	email := normalizeEmail(emailInput)
	if _, err := s.userByEmail(ctx, email); errors.Is(err, sql.ErrNoRows) {
		return nil
	} else if err != nil {
		return err
	}
	return s.sendChallenge(ctx, email, "reset-password")
}
