package auth

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
	"github.com/yypiao/ShadowEdge/apps/server/internal/config"
	"github.com/yypiao/ShadowEdge/apps/server/internal/store"
)

func refreshIntegrationDB(t *testing.T) *sql.DB {
	t.Helper()
	databaseURL := os.Getenv("SHADOWEDGE_TEST_DATABASE_URL")
	if databaseURL == "" {
		t.Skip("设置 SHADOWEDGE_TEST_DATABASE_URL 后运行真实 MySQL 刷新会话集成测试")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	db, err := store.Open(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	return db
}

func TestRefreshTokenRetryBeforeSuccessorUsedDoesNotRevokeSession(t *testing.T) {
	db := refreshIntegrationDB(t)
	ctx := context.Background()
	userID := uuid.NewString()
	workspaceID := uuid.NewString()
	deviceID := uuid.NewString()
	_, err := db.ExecContext(ctx, `INSERT INTO users
		(id,email,display_name,password_hash,status,created_at,updated_at)
		VALUES (?,?,?,'not-used','active',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))`,
		userID, "refresh-"+uuid.NewString()+"@example.test", "refresh-test")
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.ExecContext(ctx, `INSERT INTO personal_workspaces (id,owner_user_id,created_at)
		VALUES (?,?,UTC_TIMESTAMP(3))`, workspaceID, userID)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_, _ = db.ExecContext(context.Background(), `DELETE rt FROM refresh_tokens rt
			JOIN auth_sessions s ON s.id=rt.session_id WHERE s.user_id=?`, userID)
		_, _ = db.ExecContext(context.Background(), "DELETE FROM auth_sessions WHERE user_id=?", userID)
		_, _ = db.ExecContext(context.Background(), "DELETE FROM personal_workspaces WHERE owner_user_id=?", userID)
		_, _ = db.ExecContext(context.Background(), "DELETE FROM users WHERE id=?", userID)
	})

	service := NewService(db, nil, config.Config{RefreshTokenSeconds: 3600})
	first, err := service.createSession(ctx, userID, deviceID)
	if err != nil {
		t.Fatal(err)
	}
	second, err := service.Refresh(ctx, first.RefreshToken)
	if err != nil {
		t.Fatalf("首次刷新失败: %v", err)
	}

	// 模拟首个响应丢失后的重试：后继令牌尚未被使用，不应撤销会话。
	if _, err := service.Refresh(ctx, first.RefreshToken); err != nil {
		t.Fatalf("后继令牌未使用时，旧令牌重试应被接受: %v", err)
	}

	// 后继令牌正常使用后，旧令牌再次出现仍应触发盗用风险撤销。
	if _, err := service.Refresh(ctx, second.RefreshToken); err != nil {
		t.Fatalf("后继令牌正常刷新失败: %v", err)
	}
	_, err = service.Refresh(ctx, first.RefreshToken)
	var apiErr *api.Error
	if !errors.As(err, &apiErr) || apiErr.Code != "E_AUTH_SESSION_EXPIRED" {
		t.Fatalf("后继令牌已使用后，旧令牌再次出现应撤销会话， got %v", err)
	}
	var revokedAt sql.NullTime
	if err := db.QueryRowContext(ctx, "SELECT revoked_at FROM auth_sessions WHERE id=?", first.SessionID).Scan(&revokedAt); err != nil {
		t.Fatal(err)
	}
	if !revokedAt.Valid {
		t.Fatal("可疑重复使用后会话未撤销")
	}
}
