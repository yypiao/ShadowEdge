package sync

import (
	"testing"

	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
)

func TestNodeCanonicalHashCompatibility(t *testing.T) {
	envelope := api.SyncCipherEnvelope{Ciphertext: "Y2lwaGVydGV4dA==", WrappedKey: "d3JhcHBlZC1rZXk=",
		IV: "aXYtdmFsdWU=", KeyVersion: 1, SchemaVersion: 1}
	payloadHash, err := PayloadHash(envelope)
	if err != nil {
		t.Fatal(err)
	}
	const expectedPayload = "62e48cf52b412a3582c659eb89c343b1d9b4cff5a5b14763a387e2d1867fcfa6"
	if payloadHash != expectedPayload {
		t.Fatalf("payloadHash = %s, want %s", payloadHash, expectedPayload)
	}
	envelope.PayloadHash = payloadHash
	objects := []api.SyncObject{
		{ResourceType: "proxy", ResourceID: "b-resource", Revision: 1, Envelope: envelope},
		{ResourceType: "profile", ResourceID: "a-resource", Revision: 1, Envelope: envelope},
	}
	manifestHash, err := ManifestHash(objects)
	if err != nil {
		t.Fatal(err)
	}
	const expectedManifest = "c2d00379c7098cdbd3ed5ead19be61c3e424c381401398f5c14705086f0e82cd"
	if manifestHash != expectedManifest {
		t.Fatalf("manifestHash = %s, want %s", manifestHash, expectedManifest)
	}
}

func TestValidateEnvelope(t *testing.T) {
	envelope := api.SyncCipherEnvelope{Ciphertext: "ciphertext", WrappedKey: "wrapped", IV: "iv",
		KeyVersion: 1, SchemaVersion: 1}
	hash, err := PayloadHash(envelope)
	if err != nil {
		t.Fatal(err)
	}
	envelope.PayloadHash = hash
	if err := validateEnvelope(envelope); err != nil {
		t.Fatal(err)
	}
	envelope.Ciphertext = "changed"
	if err := validateEnvelope(envelope); err == nil {
		t.Fatal("修改后的密文不应通过校验")
	}
}
