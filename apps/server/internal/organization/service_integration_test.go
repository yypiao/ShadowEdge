package organization

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
	"github.com/yypiao/ShadowEdge/apps/server/internal/store"
)

func integrationDB(t *testing.T) *sql.DB {
	t.Helper()
	dsn := os.Getenv("SHADOWEDGE_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("设置 SHADOWEDGE_TEST_DATABASE_URL 后运行真实 MySQL 组织集成测试")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	db, err := store.Open(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	return db
}

func createTestUser(t *testing.T, ctx context.Context, db *sql.DB, label string) string {
	t.Helper()
	id := uuid.NewString()
	_, err := db.ExecContext(ctx, `INSERT INTO users
		(id,email,display_name,password_hash,status,created_at,updated_at)
		VALUES (?,?,?,'not-used','active',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))`,
		id, label+"-"+uuid.NewString()+"@example.test", label)
	if err != nil {
		t.Fatal(err)
	}
	return id
}

func requireErrorCode(t *testing.T, err error, code string) {
	t.Helper()
	var apiErr *api.Error
	if !errors.As(err, &apiErr) || apiErr.Code != code {
		t.Fatalf("expected %s, got %v", code, err)
	}
}

func TestOrganizationMemberLifecycleIntegration(t *testing.T) {
	db := integrationDB(t)
	ctx := context.Background()
	service := NewService(db)
	ownerID := createTestUser(t, ctx, db, "owner")
	operatorID := createTestUser(t, ctx, db, "operator")
	t.Cleanup(func() {
		_, _ = db.ExecContext(context.Background(), "DELETE FROM users WHERE id IN (?,?)", ownerID, operatorID)
	})

	created, err := service.Create(ctx, ownerID, "集成测试团队")
	if err != nil {
		t.Fatal(err)
	}
	orgID := created.Organization.ID
	t.Cleanup(func() {
		cleanupOrganization(context.Background(), db, orgID)
	})
	if created.Membership.Role != "owner" || created.Membership.ProfileScope.Mode != "all" || created.MemberCount != 1 {
		t.Fatalf("unexpected owner context: %+v", created)
	}
	if _, err := service.Create(ctx, ownerID, "重复团队"); err == nil {
		t.Fatal("当前 MVP 不允许同一用户创建第二个当前团队")
	}

	groupID := uuid.NewString()
	includeUngrouped := false
	scope := ProfileScope{Mode: "groups", GroupIDs: []string{groupID}, IncludeUngrouped: &includeUngrouped}
	if _, err := service.Invite(ctx, ownerID, InviteInput{
		Email: "", Role: "operator", ProfileScope: scope,
	}); err == nil {
		t.Fatal("空邮箱必须拒绝")
	}

	var operatorEmail string
	if err := db.QueryRowContext(ctx, "SELECT email FROM users WHERE id=?", operatorID).Scan(&operatorEmail); err != nil {
		t.Fatal(err)
	}
	invitation, err := service.Invite(ctx, ownerID, InviteInput{
		Email: operatorEmail, Role: "operator", ProfileScope: scope,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.Invite(ctx, ownerID, InviteInput{
		Email: operatorEmail, Role: "operator", ProfileScope: scope,
	}); err == nil {
		t.Fatal("重复待接受邀请必须拒绝")
	}
	pending, err := service.PendingInvitations(ctx, operatorID)
	if err != nil || len(pending) != 1 || pending[0].OrganizationName != "集成测试团队" {
		t.Fatalf("pending=%+v err=%v", pending, err)
	}
	accepted, err := service.AcceptInvitation(ctx, operatorID, invitation.ID)
	if err != nil {
		t.Fatal(err)
	}
	if accepted.MemberCount != 2 || accepted.Membership.Role != "operator" {
		t.Fatalf("unexpected accepted context: %+v", accepted)
	}
	if len(accepted.Membership.ProfileScope.GroupIDs) != 1 ||
		accepted.Membership.ProfileScope.GroupIDs[0] != groupID ||
		*accepted.Membership.ProfileScope.IncludeUngrouped {
		t.Fatalf("group scope was not preserved: %+v", accepted.Membership.ProfileScope)
	}

	directory, err := service.Directory(ctx, ownerID)
	if err != nil || len(directory.Members) != 2 {
		t.Fatalf("directory=%+v err=%v", directory, err)
	}
	var operator Membership
	for _, member := range directory.Members {
		if member.Membership.UserID == operatorID {
			operator = member.Membership
		}
	}
	if operator.ID == "" {
		t.Fatal("operator membership missing")
	}

	// 普通成员不能读取管理目录。
	if _, err := service.Directory(ctx, operatorID); err == nil {
		t.Fatal("operator 不应能打开成员管理目录")
	}

	newRole := "leader"
	updated, err := service.UpdateMember(ctx, ownerID, operator.ID, UpdateMemberInput{
		Role: &newRole, ExpectedUpdatedAt: operator.UpdatedAt,
	})
	if err != nil {
		t.Fatal(err)
	}
	if updated.Membership.Role != "leader" {
		t.Fatalf("role not updated: %+v", updated)
	}
	_, err = service.UpdateMember(ctx, ownerID, operator.ID, UpdateMemberInput{
		Role: &newRole, ExpectedUpdatedAt: operator.UpdatedAt,
	})
	requireErrorCode(t, err, "E_ORG_CONCURRENT_UPDATE")

	suspended, err := service.SetMemberStatus(ctx, ownerID, operator.ID, MemberStatusInput{
		Status: "suspended", ExpectedUpdatedAt: updated.Membership.UpdatedAt,
	})
	if err != nil {
		t.Fatal(err)
	}
	_, err = service.Current(ctx, operatorID)
	requireErrorCode(t, err, "E_ORG_MEMBER_SUSPENDED")

	reactivated, err := service.SetMemberStatus(ctx, ownerID, operator.ID, MemberStatusInput{
		Status: "active", ExpectedUpdatedAt: suspended.Membership.UpdatedAt,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.Current(ctx, operatorID); err != nil {
		t.Fatalf("reactivated member should have access: %v", err)
	}
	if _, err := service.SetMemberStatus(ctx, ownerID, created.Membership.ID, MemberStatusInput{
		Status: "suspended", ExpectedUpdatedAt: created.Membership.UpdatedAt,
	}); err == nil {
		t.Fatal("last owner must not be suspended")
	}
	requireErrorCode(t, service.RemoveMember(ctx, ownerID, created.Membership.ID, created.Membership.UpdatedAt), "E_ORG_LAST_OWNER")

	if err := service.RemoveMember(ctx, ownerID, operator.ID, reactivated.Membership.UpdatedAt); err != nil {
		t.Fatal(err)
	}
	current, err := service.Current(ctx, operatorID)
	if err != nil || current != nil {
		t.Fatalf("removed member current=%+v err=%v", current, err)
	}
	directory, err = service.Directory(ctx, ownerID)
	if err != nil || len(directory.Members) != 1 {
		t.Fatalf("removed member should disappear from active directory: %+v err=%v", directory, err)
	}
}

func cleanupOrganization(ctx context.Context, db *sql.DB, orgID string) {
	statements := []string{
		"DELETE FROM organization_audit_events WHERE org_id=?",
		`DELETE FROM organization_invitation_group_grants WHERE invitation_id IN
			(SELECT id FROM organization_invitations WHERE org_id=?)`,
		"DELETE FROM organization_invitations WHERE org_id=?",
		"DELETE FROM organization_profile_group_grants WHERE org_id=?",
		"DELETE FROM organization_memberships WHERE org_id=?",
		"DELETE FROM organizations WHERE id=?",
	}
	for _, statement := range statements {
		_, _ = db.ExecContext(ctx, statement, orgID)
	}
}
