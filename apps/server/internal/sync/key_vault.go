package sync

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"

	"golang.org/x/crypto/hkdf"
)

const workspaceKeyPurpose = "sync-workspace-key"

type WorkspaceKeyVault struct {
	kek []byte
}

type sealedWorkspaceKey struct {
	Ciphertext string `json:"ciphertext"`
	WrappedKey string `json:"wrappedKey"`
	IV         string `json:"iv"`
}

func NewWorkspaceKeyVault(masterKeyHex, jwtSecret string) (*WorkspaceKeyVault, error) {
	var key []byte
	if masterKeyHex != "" {
		decoded, err := hex.DecodeString(masterKeyHex)
		if err != nil || len(decoded) != 32 {
			return nil, errors.New("SYNC_MASTER_KEY 必须为 64 位十六进制字符串")
		}
		key = decoded
	} else {
		key = make([]byte, 32)
		reader := hkdf.New(sha256.New, []byte(jwtSecret), []byte("shadowedge-account-sync"), []byte("workspace-key-vault-v1"))
		if _, err := io.ReadFull(reader, key); err != nil {
			return nil, err
		}
	}
	return &WorkspaceKeyVault{kek: key}, nil
}

func GenerateWorkspaceKey() (string, error) {
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		return "", err
	}
	return hex.EncodeToString(key), nil
}

func (v *WorkspaceKeyVault) Seal(workspaceKeyHex string) (string, error) {
	dek := make([]byte, 32)
	iv := make([]byte, 12)
	wrapIV := make([]byte, 12)
	if _, err := rand.Read(dek); err != nil {
		return "", err
	}
	if _, err := rand.Read(iv); err != nil {
		return "", err
	}
	if _, err := rand.Read(wrapIV); err != nil {
		return "", err
	}
	dekGCM, err := gcm(dek)
	if err != nil {
		return "", err
	}
	kekGCM, err := gcm(v.kek)
	if err != nil {
		return "", err
	}
	ciphertext := dekGCM.Seal(nil, iv, []byte(workspaceKeyHex), []byte(workspaceKeyPurpose))
	wrappedKey := kekGCM.Seal(nil, wrapIV, dek, nil)
	wrappedKey = append(wrappedKey, wrapIV...)
	encoded, err := json.Marshal(sealedWorkspaceKey{
		Ciphertext: base64.StdEncoding.EncodeToString(ciphertext),
		WrappedKey: base64.StdEncoding.EncodeToString(wrappedKey),
		IV:         base64.StdEncoding.EncodeToString(iv),
	})
	return string(encoded), err
}

func (v *WorkspaceKeyVault) Open(serialized string) (string, error) {
	var sealed sealedWorkspaceKey
	if err := json.Unmarshal([]byte(serialized), &sealed); err != nil {
		return "", err
	}
	wrapped, err := base64.StdEncoding.DecodeString(sealed.WrappedKey)
	if err != nil || len(wrapped) != 60 {
		return "", errors.New("账号工作区密钥包裹格式无效")
	}
	kekGCM, err := gcm(v.kek)
	if err != nil {
		return "", err
	}
	dek, err := kekGCM.Open(nil, wrapped[48:60], wrapped[:48], nil)
	if err != nil {
		return "", err
	}
	dekGCM, err := gcm(dek)
	if err != nil {
		return "", err
	}
	iv, err := base64.StdEncoding.DecodeString(sealed.IV)
	if err != nil || len(iv) != 12 {
		return "", errors.New("账号工作区密钥 IV 无效")
	}
	ciphertext, err := base64.StdEncoding.DecodeString(sealed.Ciphertext)
	if err != nil {
		return "", err
	}
	plaintext, err := dekGCM.Open(nil, iv, ciphertext, []byte(workspaceKeyPurpose))
	if err != nil {
		return "", err
	}
	if len(plaintext) != 64 {
		return "", errors.New("账号工作区密钥长度无效")
	}
	if _, err := hex.DecodeString(string(plaintext)); err != nil {
		return "", errors.New("账号工作区密钥内容无效")
	}
	return string(plaintext), nil
}

func gcm(key []byte) (cipher.AEAD, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

type DevicePublicKey struct {
	KTY string `json:"kty"`
	CRV string `json:"crv"`
	X   string `json:"x"`
}

func ParseDevicePublicKey(serialized string) (DevicePublicKey, error) {
	var key DevicePublicKey
	if err := json.Unmarshal([]byte(serialized), &key); err != nil || key.KTY != "OKP" || key.CRV != "X25519" || key.X == "" {
		return DevicePublicKey{}, errors.New("设备公钥格式无效")
	}
	decoded, err := base64.RawURLEncoding.DecodeString(key.X)
	if err != nil || len(decoded) != 32 {
		return DevicePublicKey{}, errors.New("设备公钥格式无效")
	}
	return key, nil
}

type deviceWrappedKey struct {
	Version            int             `json:"version"`
	EphemeralPublicKey DevicePublicKey `json:"ephemeralPublicKey"`
	IV                 string          `json:"iv"`
	Ciphertext         string          `json:"ciphertext"`
}

func WrapWorkspaceKeyForDevice(workspaceKeyHex string, recipient DevicePublicKey) (string, error) {
	workspaceKey, err := hex.DecodeString(workspaceKeyHex)
	if err != nil || len(workspaceKey) != 32 {
		return "", errors.New("工作区密钥格式无效")
	}
	recipientBytes, _ := base64.RawURLEncoding.DecodeString(recipient.X)
	recipientKey, err := ecdh.X25519().NewPublicKey(recipientBytes)
	if err != nil {
		return "", err
	}
	ephemeral, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		return "", err
	}
	shared, err := ephemeral.ECDH(recipientKey)
	if err != nil {
		return "", err
	}
	kek := make([]byte, 32)
	reader := hkdf.New(sha256.New, shared, nil, []byte("shadowedge-device-wrap-v1:"+recipient.X))
	if _, err := io.ReadFull(reader, kek); err != nil {
		return "", err
	}
	aead, err := gcm(kek)
	if err != nil {
		return "", err
	}
	iv := make([]byte, 12)
	if _, err := rand.Read(iv); err != nil {
		return "", err
	}
	ciphertext := aead.Seal(nil, iv, workspaceKey, []byte("shadowedge-device:"+recipient.X))
	wrapped := deviceWrappedKey{Version: 1, EphemeralPublicKey: DevicePublicKey{KTY: "OKP", CRV: "X25519",
		X: base64.RawURLEncoding.EncodeToString(ephemeral.PublicKey().Bytes())},
		IV: base64.StdEncoding.EncodeToString(iv), Ciphertext: base64.StdEncoding.EncodeToString(ciphertext)}
	encoded, err := json.Marshal(wrapped)
	if err != nil {
		return "", fmt.Errorf("编码设备密钥包裹失败: %w", err)
	}
	return string(encoded), nil
}
