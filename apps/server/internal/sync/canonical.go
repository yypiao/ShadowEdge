package sync

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"sort"

	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
)

func PayloadHash(envelope api.SyncCipherEnvelope) (string, error) {
	// 固定字段顺序与旧 Node 服务的 JSON.stringify 顺序一致。
	canonical, err := json.Marshal(struct {
		Ciphertext    string `json:"ciphertext"`
		WrappedKey    string `json:"wrappedKey"`
		IV            string `json:"iv"`
		KeyVersion    int    `json:"keyVersion"`
		SchemaVersion int    `json:"schemaVersion"`
	}{envelope.Ciphertext, envelope.WrappedKey, envelope.IV, envelope.KeyVersion, envelope.SchemaVersion})
	if err != nil {
		return "", err
	}
	digest := sha256.Sum256(canonical)
	return hex.EncodeToString(digest[:]), nil
}

func ManifestHash(objects []api.SyncObject) (string, error) {
	sorted := append([]api.SyncObject(nil), objects...)
	sort.Slice(sorted, func(i, j int) bool {
		left := sorted[i].ResourceType + ":" + sorted[i].ResourceID
		right := sorted[j].ResourceType + ":" + sorted[j].ResourceID
		return left < right
	})
	canonical := make([]string, 0, len(sorted))
	for _, object := range sorted {
		canonical = append(canonical, object.ResourceType+":"+object.ResourceID+":"+
			formatInt(object.Revision)+":"+object.Envelope.PayloadHash)
	}
	encoded, err := json.Marshal(canonical)
	if err != nil {
		return "", err
	}
	digest := sha256.Sum256(encoded)
	return hex.EncodeToString(digest[:]), nil
}

func formatInt(value int64) string {
	if value == 0 {
		return "0"
	}
	negative := value < 0
	if negative {
		value = -value
	}
	var buffer [24]byte
	index := len(buffer)
	for value > 0 {
		index--
		buffer[index] = byte('0' + value%10)
		value /= 10
	}
	if negative {
		index--
		buffer[index] = '-'
	}
	return string(buffer[index:])
}

func validateEnvelope(envelope api.SyncCipherEnvelope) error {
	expected, err := PayloadHash(envelope)
	if err != nil {
		return err
	}
	if envelope.PayloadHash != expected {
		return api.NewError("E_INVALID_INPUT", "同步密文校验和不匹配")
	}
	return nil
}
