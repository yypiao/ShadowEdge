package httpapi

import (
	"testing"

	"github.com/golang-jwt/jwt/v5"
	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
)

func TestLegacyNodeJWTCompatibility(t *testing.T) {
	// 由旧 Node 服务相同的 HS256 claims 结构生成的固定令牌。
	const token = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMTExMTExMS0xMTExLTQxMTEtODExMS0xMTExMTExMTExMTEiLCJzaWQiOiIyMjIyMjIyMi0yMjIyLTQyMjItODIyMi0yMjIyMjIyMjIyMjIiLCJ3b3Jrc3BhY2VJZCI6IjMzMzMzMzMzLTMzMzMtNDMzMy04MzMzLTMzMzMzMzMzMzMzMyIsImRldmljZUlkIjoiNDQ0NDQ0NDQtNDQ0NC00NDQ0LTg0NDQtNDQ0NDQ0NDQ0NDQ0IiwiaWF0IjoxNzAwMDAwMDAwLCJleHAiOjIwMDAwMDAwMDB9.vlzTlCe5yIThfRW2IGtf26o2oMpZbvaZ0wDjMBRcdaw"
	claims := &authClaims{}
	parsed, err := jwt.ParseWithClaims(token, claims, func(token *jwt.Token) (any, error) {
		return []byte("0123456789abcdef0123456789abcdef"), nil
	}, jwt.WithValidMethods([]string{jwt.SigningMethodHS256.Alg()}))
	if err != nil || !parsed.Valid {
		t.Fatalf("旧 Node 令牌无法验证: %v", err)
	}
	if claims.Subject != "11111111-1111-4111-8111-111111111111" ||
		claims.SessionID != "22222222-2222-4222-8222-222222222222" ||
		claims.WorkspaceID != "33333333-3333-4333-8333-333333333333" ||
		claims.DeviceID != "44444444-4444-4444-8444-444444444444" {
		t.Fatalf("claims 不兼容: %+v", claims)
	}
}

func TestSyncObjectRequestRequiresDeleted(t *testing.T) {
	input := syncObjectRequest{WorkspaceID: "11111111-1111-4111-8111-111111111111", ResourceType: "profile",
		ResourceID: "resource", Revision: 1, Envelope: api.SyncCipherEnvelope{Ciphertext: "cipher", WrappedKey: "key",
			IV: "iv", PayloadHash: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef", KeyVersion: 1, SchemaVersion: 1}}
	if input.valid() {
		t.Fatal("缺少 deleted 字段的对象应被拒绝")
	}
	deleted := false
	input.Deleted = &deleted
	if !input.valid() {
		t.Fatal("完整对象应通过校验")
	}
}
