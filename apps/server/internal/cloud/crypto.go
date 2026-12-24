package cloud

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"strings"

	"golang.org/x/crypto/hkdf"
)

type SecretEnvelope struct {
	Ciphertext string
	WrappedKey string
	IV         string
	KeyVersion int
}

// SecretVault 使用服务端托管主 KEK 包裹逐资源 DEK，对代理密码与账号凭据做 AES-256-GCM 信封加密。
type SecretVault struct {
	kek []byte
}

func NewSecretVault(masterKeyHex, jwtSecret string) (*SecretVault, error) {
	var root []byte
	if masterKeyHex != "" {
		decoded, err := hex.DecodeString(masterKeyHex)
		if err != nil || len(decoded) != 32 {
			return nil, errors.New("SYNC_MASTER_KEY 必须为 64 位十六进制字符串")
		}
		root = decoded
	} else {
		root = []byte(jwtSecret)
	}
	derived := make([]byte, 32)
	reader := hkdf.New(sha256.New, root, []byte("shadowedge-cloud-vault"), []byte("managed-resource-kek-v1"))
	if _, err := io.ReadFull(reader, derived); err != nil {
		return nil, err
	}
	return &SecretVault{kek: derived}, nil
}

func (v *SecretVault) Seal(plaintext []byte, aad string) (SecretEnvelope, error) {
	dek := make([]byte, 32)
	iv := make([]byte, 12)
	wrapIV := make([]byte, 12)
	if _, err := rand.Read(dek); err != nil {
		return SecretEnvelope{}, err
	}
	if _, err := rand.Read(iv); err != nil {
		return SecretEnvelope{}, err
	}
	if _, err := rand.Read(wrapIV); err != nil {
		return SecretEnvelope{}, err
	}
	dekGCM, err := newGCM(dek)
	if err != nil {
		return SecretEnvelope{}, err
	}
	kekGCM, err := newGCM(v.kek)
	if err != nil {
		return SecretEnvelope{}, err
	}
	ct := dekGCM.Seal(nil, iv, plaintext, []byte(aad))
	wrapped := kekGCM.Seal(nil, wrapIV, dek, []byte("wrap:"+aad))
	wrapped = append(wrapped, wrapIV...)
	return SecretEnvelope{
		Ciphertext: base64.StdEncoding.EncodeToString(ct),
		WrappedKey: base64.StdEncoding.EncodeToString(wrapped),
		IV:         base64.StdEncoding.EncodeToString(iv),
		KeyVersion: 1,
	}, nil
}

func (v *SecretVault) Open(env SecretEnvelope, aad string) ([]byte, error) {
	wrapped, err := base64.StdEncoding.DecodeString(env.WrappedKey)
	if err != nil || len(wrapped) != 60 {
		return nil, errors.New("密文 DEK 格式无效")
	}
	kekGCM, err := newGCM(v.kek)
	if err != nil {
		return nil, err
	}
	dek, err := kekGCM.Open(nil, wrapped[48:60], wrapped[:48], []byte("wrap:"+aad))
	if err != nil {
		return nil, errors.New("无法解封资源密钥")
	}
	dekGCM, err := newGCM(dek)
	if err != nil {
		return nil, err
	}
	iv, err := base64.StdEncoding.DecodeString(env.IV)
	if err != nil || len(iv) != 12 {
		return nil, errors.New("密文 IV 无效")
	}
	ct, err := base64.StdEncoding.DecodeString(env.Ciphertext)
	if err != nil {
		return nil, err
	}
	plain, err := dekGCM.Open(nil, iv, ct, []byte(aad))
	if err != nil {
		return nil, errors.New("密文认证失败")
	}
	return plain, nil
}

func newGCM(key []byte) (cipher.AEAD, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

func resourceAAD(ownerID, resourceType, resourceID, purpose string) string {
	return fmt.Sprintf("%s|%s|%s|%s", ownerID, resourceType, resourceID, purpose)
}

func maskUsername(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "—"
	}
	if at := strings.Index(trimmed, "@"); at > 0 {
		local := []rune(trimmed[:at])
		domain := trimmed[at:]
		if len(local) <= 2 {
			return string(local[:1]) + "***" + domain
		}
		return string(local[:2]) + "***" + domain
	}
	runes := []rune(trimmed)
	if len(runes) <= 2 {
		return string(runes[:1]) + "***"
	}
	if len(runes) <= 5 {
		return string(runes[:2]) + "***"
	}
	return string(runes[:3]) + "***" + string(runes[len(runes)-2:])
}

func sha256Hex(parts ...string) string {
	h := sha256.New()
	for _, p := range parts {
		h.Write([]byte(p))
		h.Write([]byte{0})
	}
	return hex.EncodeToString(h.Sum(nil))
}
