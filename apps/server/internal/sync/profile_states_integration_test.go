package sync

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"testing"

	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
	"github.com/yypiao/ShadowEdge/apps/server/internal/store"
)

const (
	stateUserOne   = "11111111-1111-4111-8111-111111111111"
	stateUserTwo   = "99999999-9999-4999-8999-999999999999"
	stateWorkspace = "11111111-1111-4111-8111-111111111112"
	stateOtherWS   = "99999999-9999-4999-8999-999999999998"
	stateProfile   = "22222222-2222-4222-8222-222222222222"
	stateDeviceOne = "33333333-3333-4333-8333-333333333333"
	stateDeviceTwo = "44444444-4444-4444-8444-444444444444"
	stateOtherDev  = "88888888-8888-4888-8888-888888888888"
)

func TestProfileStateCheckpointIntegration(t *testing.T) {
	databaseURL := os.Getenv("SHADOWEDGE_TEST_MYSQL_URL")
	if databaseURL == "" {
		t.Skip("需要 SHADOWEDGE_TEST_MYSQL_URL 指向独立测试数据库")
	}
	ctx := context.Background()
	db, err := store.Open(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	setupProfileStateWorkspace(t, db, stateUserOne, stateWorkspace, stateDeviceOne)
	setupProfileStateDevice(t, db, stateUserOne, stateWorkspace, stateDeviceTwo)
	setupProfileStateWorkspace(t, db, stateUserTwo, stateOtherWS, stateOtherDev)
	service := NewService(db, nil)
	auth := api.AuthContext{UserID: stateUserOne, WorkspaceID: stateWorkspace, DeviceID: stateDeviceOne}

	first := profileStateObject(stateWorkspace, stateDeviceOne, 7)
	created, err := service.PutProfileState(ctx, auth, first)
	if err != nil || !created.Created {
		t.Fatalf("首次上传失败: %+v %v", created, err)
	}
	duplicate, err := service.PutProfileState(ctx, auth, first)
	if err != nil || duplicate.Created {
		t.Fatalf("重复上传必须幂等: %+v %v", duplicate, err)
	}
	conflict := first
	conflict.Envelope.Ciphertext = "Y2hhbmdlZA=="
	conflict.Envelope.PayloadHash, err = ProfileStatePayloadHash(conflict.Descriptor, conflict.Envelope)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = service.PutProfileState(ctx, auth, conflict); err == nil || err.(*api.Error).Code != "E_SYNC_STATE_CONFLICT" {
		t.Fatalf("同设备同代际不同内容必须冲突: %v", err)
	}

	secondDevice := profileStateObject(stateWorkspace, stateDeviceTwo, 7)
	secondDevice.Envelope.PayloadHash, err = ProfileStatePayloadHash(secondDevice.Descriptor, secondDevice.Envelope)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = service.PutProfileState(ctx, api.AuthContext{UserID: stateUserOne, WorkspaceID: stateWorkspace, DeviceID: stateDeviceTwo}, secondDevice); err != nil {
		t.Fatalf("不同设备的同代际检查点必须保留: %v", err)
	}
	newer := profileStateObject(stateWorkspace, stateDeviceOne, 8)
	newer.Envelope.PayloadHash, err = ProfileStatePayloadHash(newer.Descriptor, newer.Envelope)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = service.PutProfileState(ctx, auth, newer); err != nil {
		t.Fatal(err)
	}

	var listed []api.ProfileStateSyncObject
	cursor := ""
	for page := 0; page < 3; page++ {
		result, err := service.ListProfileStates(ctx, auth, stateProfile, cursor, 1)
		if err != nil {
			t.Fatal(err)
		}
		if len(result.Objects) != 1 {
			t.Fatalf("分页 %d 应返回一个对象: %+v", page, result)
		}
		listed = append(listed, result.Objects[0])
		if page < 2 && result.NextCursor == nil {
			t.Fatalf("分页 %d 缺少后续游标", page)
		}
		if result.NextCursor == nil {
			cursor = ""
		} else {
			cursor = *result.NextCursor
		}
	}
	if len(listed) != 3 || listed[0].Descriptor.StateGeneration != 8 ||
		listed[1].Descriptor.DeviceID != stateDeviceOne || listed[2].Descriptor.DeviceID != stateDeviceTwo {
		t.Fatalf("游标分页遗漏或错序: %+v", listed)
	}

	crossWorkspace, err := service.ListProfileStates(ctx,
		api.AuthContext{UserID: stateUserTwo, WorkspaceID: stateOtherWS, DeviceID: stateOtherDev}, stateProfile, "", 20)
	if err != nil || len(crossWorkspace.Objects) != 0 {
		t.Fatalf("跨工作区读取不得泄漏检查点: %+v %v", crossWorkspace, err)
	}
	forged := profileStateObject(stateOtherWS, stateDeviceOne, 1)
	if _, err = service.PutProfileState(ctx, auth, forged); err == nil || err.(*api.Error).Code != "E_PERMISSION_DENIED" {
		t.Fatalf("伪造工作区必须拒绝: %v", err)
	}
	if _, err = db.Exec(`UPDATE devices SET revoked_at=UTC_TIMESTAMP(3) WHERE id=?`, stateDeviceOne); err != nil {
		t.Fatal(err)
	}
	if _, err = service.ListProfileStates(ctx, auth, stateProfile, "", 20); err == nil || err.(*api.Error).Code != "E_SYNC_KEY_REQUIRED" {
		t.Fatalf("撤销设备不得继续读取登录态: %v", err)
	}
}

func setupProfileStateWorkspace(t *testing.T, db *sql.DB, userID, workspaceID, deviceID string) {
	t.Helper()
	for _, cleanup := range []struct {
		query string
		id    string
	}{
		{"DELETE FROM profile_state_checkpoints WHERE workspace_id=?", workspaceID},
		{"DELETE FROM sync_devices WHERE workspace_id=?", workspaceID},
		{"DELETE FROM sync_workspace_state WHERE workspace_id=?", workspaceID},
		{"DELETE FROM personal_workspaces WHERE id=?", workspaceID},
		{"DELETE FROM devices WHERE user_id=?", userID},
		{"DELETE FROM users WHERE id=?", userID},
	} {
		if _, err := db.Exec(cleanup.query, cleanup.id); err != nil {
			t.Fatalf("清理登录态测试数据失败: %v", err)
		}
	}
	statements := []struct {
		query string
		args  []any
	}{
		{`INSERT INTO users (id,email,display_name,password_hash,status,created_at,updated_at)
			VALUES (?,?,'Profile State Test','not-used','active',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))`,
			[]any{userID, userID + "@profile-state.test"}},
		{`INSERT INTO personal_workspaces (id,owner_user_id,created_at)
			VALUES (?,?,UTC_TIMESTAMP(3))`, []any{workspaceID, userID}},
		{`INSERT INTO sync_workspace_state (workspace_id,key_mode,updated_at)
			VALUES (?,'recovery',UTC_TIMESTAMP(3))`, []any{workspaceID}},
	}
	for _, statement := range statements {
		if _, err := db.Exec(statement.query, statement.args...); err != nil {
			t.Fatalf("初始化登录态测试工作区失败: %v", err)
		}
	}
	setupProfileStateDevice(t, db, userID, workspaceID, deviceID)
}

func setupProfileStateDevice(t *testing.T, db *sql.DB, userID, workspaceID, deviceID string) {
	t.Helper()
	if _, err := db.Exec(`INSERT INTO devices (id,user_id,name,platform,created_at)
		VALUES (?,?,'Profile State Test Device','macos',UTC_TIMESTAMP(3))`, deviceID, userID); err != nil {
		t.Fatalf("初始化登录态测试设备失败: %v", err)
	}
	if _, err := db.Exec(`INSERT INTO sync_devices
		(workspace_id,device_id,wrapped_workspace_key,key_version,authorized_at,updated_at)
		VALUES (?,?,'wrapped-workspace-key',1,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))`,
		workspaceID, deviceID); err != nil {
		t.Fatalf("初始化登录态设备密钥失败: %v", err)
	}
}

func profileStateObject(workspaceID, deviceID string, generation int64) api.ProfileStateSyncObject {
	object := api.ProfileStateSyncObject{Descriptor: api.ProfileStateSyncDescriptor{
		WorkspaceID: workspaceID, ProfileID: stateProfile, DeviceID: deviceID, StateGeneration: generation,
		CapturedAt: fmt.Sprintf("2026-12-03T01:02:%02d.000Z", generation), Reason: "close", SchemaVersion: 1,
		Summary: api.ProfileStateSummary{CookieCount: 1}, PlaintextBytes: 100,
	}, Envelope: api.SyncCipherEnvelope{Ciphertext: "Y2lwaGVydGV4dA==", WrappedKey: "d3JhcHBlZC1rZXk=",
		IV: "aXYtdmFsdWU=", KeyVersion: 1, SchemaVersion: 1}}
	object.Envelope.PayloadHash, _ = ProfileStatePayloadHash(object.Descriptor, object.Envelope)
	return object
}
