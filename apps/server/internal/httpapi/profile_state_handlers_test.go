package httpapi

import (
	"testing"

	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
)

func TestProfileStateObjectValidation(t *testing.T) {
	valid := api.ProfileStateSyncObject{Descriptor: api.ProfileStateSyncDescriptor{
		WorkspaceID: "11111111-1111-4111-8111-111111111112", ProfileID: "22222222-2222-4222-8222-222222222222",
		DeviceID: "33333333-3333-4333-8333-333333333333", StateGeneration: 7,
		CapturedAt: "2026-12-03T01:02:07.000Z", Reason: "close", SchemaVersion: 1,
		Summary: api.ProfileStateSummary{CookieCount: 1}, PlaintextBytes: 100,
	}, Envelope: api.SyncCipherEnvelope{Ciphertext: "Y2lwaGVydGV4dA==", WrappedKey: "d3JhcHBlZC1rZXk=",
		IV: "aXYtdmFsdWU=", PayloadHash: "5f768ef778a7d8824033d86306ff2e4f8c5dbf1030d957f23e524e518bb1a367",
		KeyVersion: 1, SchemaVersion: 1}}
	if !validProfileStateObject(valid) {
		t.Fatal("完整登录态检查点应通过结构校验")
	}

	tests := []struct {
		name   string
		mutate func(*api.ProfileStateSyncObject)
	}{
		{"无效环境", func(object *api.ProfileStateSyncObject) { object.Descriptor.ProfileID = "invalid" }},
		{"无效代际", func(object *api.ProfileStateSyncObject) { object.Descriptor.StateGeneration = 0 }},
		{"非规范时间", func(object *api.ProfileStateSyncObject) { object.Descriptor.CapturedAt = "2026-12-03T01:02:07.123456Z" }},
		{"无效原因", func(object *api.ProfileStateSyncObject) { object.Descriptor.Reason = "automatic" }},
		{"负数摘要", func(object *api.ProfileStateSyncObject) { object.Descriptor.Summary.CookieCount = -1 }},
		{"无效摘要哈希", func(object *api.ProfileStateSyncObject) { object.Envelope.PayloadHash = "invalid" }},
		{"错误密钥版本", func(object *api.ProfileStateSyncObject) { object.Envelope.KeyVersion = 2 }},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			object := valid
			test.mutate(&object)
			if validProfileStateObject(object) {
				t.Fatal("无效登录态检查点不得通过结构校验")
			}
		})
	}
}
