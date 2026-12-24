package cloud

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"os"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
	"github.com/yypiao/ShadowEdge/apps/server/internal/store"
)

func TestSecretVaultAndTickets(t *testing.T) {
	vault, err := NewSecretVault("", "super-secret-jwt-key-with-at-least-32-chars")
	if err != nil {
		t.Fatal(err)
	}
	aad := resourceAAD("owner-1", "proxy", "proxy-1", "proxy-secret")
	env, err := vault.Seal([]byte("p@ssw0rd!"), aad)
	if err != nil {
		t.Fatal(err)
	}
	plain, err := vault.Open(env, aad)
	if err != nil {
		t.Fatal(err)
	}
	if string(plain) != "p@ssw0rd!" {
		t.Fatalf("unexpected plaintext: %q", string(plain))
	}
	if _, err := vault.Open(env, resourceAAD("owner-2", "proxy", "proxy-1", "proxy-secret")); err == nil {
		t.Fatal("expected AAD mismatch error")
	}

	if got := maskUsername("ops@juejie.cloud"); got != "op***@juejie.cloud" {
		t.Fatalf("unexpected mask: %q", got)
	}

	ts := newTicketStore()
	token, _, err := ts.issue(ticketEntry{
		Kind: ticketAutofill, UserID: "u1", ResourceID: "a1", ProfileID: "p1",
		Owner: OwnerScope{OwnerType: "personal", OwnerID: "w1"},
	}, 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	entry, err := ts.consume(token, ticketAutofill, "u1")
	if err != nil || entry.ResourceID != "a1" {
		t.Fatalf("expected valid ticket consume, got err=%v", err)
	}
	// 单次有效，重放必须拒绝
	if _, err := ts.consume(token, ticketAutofill, "u1"); err == nil {
		t.Fatal("expected replay consume failure")
	}
}

func integrationDB(t *testing.T) *sql.DB {
	t.Helper()
	dsn := os.Getenv("SHADOWEDGE_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("设置 SHADOWEDGE_TEST_DATABASE_URL 后运行真实 MySQL 云端控制面集成测试")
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

func requireCode(t *testing.T, err error, code string) {
	t.Helper()
	var apiErr *api.Error
	if !errors.As(err, &apiErr) || apiErr.Code != code {
		t.Fatalf("expected error code %s, got %v", code, err)
	}
}

func TestCloudControlPlaneLifecycle(t *testing.T) {
	db := integrationDB(t)
	ctx := context.Background()
	vault, err := NewSecretVault("", "super-secret-jwt-key-with-at-least-32-chars")
	if err != nil {
		t.Fatal(err)
	}
	svc := NewService(db, vault)

	ownerID := uuid.NewString()
	t.Cleanup(func() {
		cleanCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_, _ = db.ExecContext(cleanCtx, `DELETE FROM cloud_profile_states WHERE owner_id=?`, ownerID)
		_, _ = db.ExecContext(cleanCtx, `DELETE FROM cloud_profile_leases WHERE owner_id=?`, ownerID)
		_, _ = db.ExecContext(cleanCtx, `DELETE FROM cloud_audit_events WHERE owner_id=?`, ownerID)
		_, _ = db.ExecContext(cleanCtx, `DELETE FROM cloud_accounts WHERE owner_id=?`, ownerID)
		_, _ = db.ExecContext(cleanCtx, `DELETE FROM cloud_profiles WHERE owner_id=?`, ownerID)
		_, _ = db.ExecContext(cleanCtx, `DELETE FROM cloud_proxies WHERE owner_id=?`, ownerID)
		_, _ = db.ExecContext(cleanCtx, `DELETE FROM cloud_profile_groups WHERE owner_id=?`, ownerID)
	})
	actorA := ActorScope{
		Owner:       OwnerScope{OwnerType: "personal", OwnerID: ownerID},
		UserID:      uuid.NewString(),
		DisplayName: "张三",
		DeviceID:    uuid.NewString(),
		DeviceName:  "MacBook-A",
		Role:        "owner",
	}
	actorB := ActorScope{
		Owner:       actorA.Owner,
		UserID:      uuid.NewString(),
		DisplayName: "李四",
		DeviceID:    uuid.NewString(),
		DeviceName:  "MacBook-B",
		Role:        "operator",
	}

	// 1. Proxy (managed with hidden secret)
	pwd := "top-secret-proxy-pass"
	px, err := svc.UpsertProxy(ctx, actorA, ProxyInput{
		Label: "伦敦托管设备 #1", Protocol: "socks5", Host: "185.199.108.153", Port: 10808,
		Password: &pwd, Source: "managed",
	})
	if err != nil {
		t.Fatal(err)
	}
	if px.SecretVisible || !px.HasSecret || px.Source != "managed" {
		t.Fatalf("unexpected managed proxy state: %+v", px)
	}

	// 2. Profile create referencing proxy
	profile, err := svc.CreateProfile(ctx, actorA, ProfileCreateInput{
		Name: "英国 POP 主店", ProxyID: &px.ID,
		Fingerprint: json.RawMessage(`{"seed":"seed-uk-1","timezone":"Europe/London"}`),
	})
	if err != nil {
		t.Fatal(err)
	}
	// Referenced proxy cannot be deleted
	requireCode(t, svc.DeleteProxy(ctx, actorA, px.ID), "E_PROXY_IN_USE")

	// 3. Launch ticket -> Launch bundle (decrypts proxy & acquires lease)
	ticketA, err := svc.IssueLaunchTicket(ctx, actorA, profile.ID)
	if err != nil {
		t.Fatal(err)
	}
	bundleA, err := svc.RedeemLaunchBundle(ctx, actorA, ticketA.LaunchTicket)
	if err != nil {
		t.Fatal(err)
	}
	resolved := bundleA.ResolvedProxies[px.ID]
	if resolved.Password == nil || *resolved.Password != pwd {
		t.Fatalf("expected decrypted proxy password in launch bundle")
	}

	// 4. Second device/user cannot open concurrently -> E_LEASE_CONFLICT
	_, err = svc.IssueLaunchTicket(ctx, actorB, profile.ID)
	requireCode(t, err, "E_LEASE_CONFLICT")

	// 5. Updating profile bumps revision -> heartbeat reports configOutdated
	newName := "英国 POP 主店-改"
	if _, err := svc.UpdateProfile(ctx, actorA, profile.ID, ProfilePatchInput{Name: &newName}); err != nil {
		t.Fatal(err)
	}
	hb, err := svc.HeartbeatLease(ctx, actorA, profile.ID, bundleA.LeaseToken)
	if err != nil || !hb.ConfigOutdated || hb.LatestRevision != 2 {
		t.Fatalf("expected configOutdated=true rev=2, got %+v err=%v", hb, err)
	}

	// 6. Admin force release -> heartbeat returns revoked
	if err := svc.ForceReleaseLease(ctx, actorA, profile.ID); err != nil {
		t.Fatal(err)
	}
	hb2, err := svc.HeartbeatLease(ctx, actorA, profile.ID, bundleA.LeaseToken)
	if err != nil || hb2.Status != "revoked" {
		t.Fatalf("expected revoked after force release, got %+v err=%v", hb2, err)
	}

	// 7. Zero-exposure account autofill ticket
	accPwd := "shop-password-999"
	acc, err := svc.UpsertAccount(ctx, actorA, AccountInput{
		ProfileID: profile.ID, Label: "TikTok Seller", SiteOrigin: "https://seller-uk.tiktok.com",
		Username: "seller@juejie.cloud", Password: &accPwd,
	})
	if err != nil {
		t.Fatal(err)
	}
	if acc.UsernameMasked != "se***@juejie.cloud" || !acc.HasPassword {
		t.Fatalf("unexpected masked account: %+v", acc)
	}
	at, err := svc.IssueAutofillTicket(ctx, actorA, acc.ID)
	if err != nil {
		t.Fatal(err)
	}
	payload, err := svc.RedeemAutofillPayload(ctx, actorA, at.AutofillTicket)
	if err != nil || payload.Password != accPwd || payload.Username != "seller@juejie.cloud" {
		t.Fatalf("unexpected autofill payload: %+v err=%v", payload, err)
	}

	// 8. Cloud profile login-state snapshot upload / list / download / restore
	stateMeta, err := svc.UploadProfileState(ctx, actorA, profile.ID, ProfileStateUploadInput{
		Reason: "close", CookieCount: 3, OriginCount: 1, OpenTabCount: 2,
		State: json.RawMessage(`{"cookies":[{"name":"sid","value":"abc"}],"origins":[]}`),
	})
	if err != nil || stateMeta.Generation != 1 || stateMeta.CookieCount != 3 {
		t.Fatalf("unexpected state upload: %+v err=%v", stateMeta, err)
	}
	downloaded, err := svc.DownloadProfileState(ctx, actorA, profile.ID, 0)
	if err != nil || downloaded.Meta.Generation != 1 {
		t.Fatalf("unexpected state download: %+v err=%v", downloaded.Meta, err)
	}
	restored, err := svc.RestoreProfileStateGeneration(ctx, actorA, profile.ID, 1)
	if err != nil || restored.Generation != 2 || restored.Reason != "restore" {
		t.Fatalf("unexpected state restore: %+v err=%v", restored, err)
	}

	// 9. Audit chain recorded
	audits, err := svc.ListAuditEvents(ctx, actorA, 20)
	if err != nil || len(audits) < 5 {
		t.Fatalf("expected audit events, got len=%d err=%v", len(audits), err)
	}
}
