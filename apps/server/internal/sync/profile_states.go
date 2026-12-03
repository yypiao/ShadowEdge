package sync

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"time"

	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
	"github.com/yypiao/ShadowEdge/apps/server/internal/store"
)

type profileStateCursor struct {
	Generation int64  `json:"generation"`
	DeviceID   string `json:"deviceId"`
}

// ProfileStatePayloadHash 与 packages/sync 的字段顺序保持一致，覆盖元数据和全部密文。
func ProfileStatePayloadHash(descriptor api.ProfileStateSyncDescriptor, envelope api.SyncCipherEnvelope) (string, error) {
	canonical, err := json.Marshal(struct {
		Descriptor api.ProfileStateSyncDescriptor `json:"descriptor"`
		Envelope   struct {
			Ciphertext    string `json:"ciphertext"`
			WrappedKey    string `json:"wrappedKey"`
			IV            string `json:"iv"`
			KeyVersion    int    `json:"keyVersion"`
			SchemaVersion int    `json:"schemaVersion"`
		} `json:"envelope"`
	}{Descriptor: descriptor, Envelope: struct {
		Ciphertext    string `json:"ciphertext"`
		WrappedKey    string `json:"wrappedKey"`
		IV            string `json:"iv"`
		KeyVersion    int    `json:"keyVersion"`
		SchemaVersion int    `json:"schemaVersion"`
	}{envelope.Ciphertext, envelope.WrappedKey, envelope.IV, envelope.KeyVersion, envelope.SchemaVersion}})
	if err != nil {
		return "", err
	}
	digest := sha256.Sum256(canonical)
	return hex.EncodeToString(digest[:]), nil
}

func validateProfileStateEnvelope(object api.ProfileStateSyncObject) error {
	expected, err := ProfileStatePayloadHash(object.Descriptor, object.Envelope)
	if err != nil {
		return err
	}
	if object.Envelope.PayloadHash != expected {
		return api.NewError("E_SYNC_STATE_INVALID", "登录态密文或元数据校验和不匹配")
	}
	return nil
}

func (s *Service) PutProfileState(ctx context.Context, auth api.AuthContext,
	object api.ProfileStateSyncObject) (api.ProfileStateSyncPutResult, error) {
	if object.Descriptor.WorkspaceID != auth.WorkspaceID || object.Descriptor.DeviceID != auth.DeviceID {
		return api.ProfileStateSyncPutResult{}, api.NewError("E_PERMISSION_DENIED", "登录态工作区或上传设备与登录会话不一致")
	}
	if err := validateProfileStateEnvelope(object); err != nil {
		return api.ProfileStateSyncPutResult{}, err
	}
	if err := s.requireDevice(ctx, auth); err != nil {
		return api.ProfileStateSyncPutResult{}, err
	}
	return store.WithTx(ctx, s.db, func(tx *sql.Tx) (api.ProfileStateSyncPutResult, error) {
		var existingHash string
		err := tx.QueryRowContext(ctx, `SELECT payload_hash FROM profile_state_checkpoints
			WHERE workspace_id=? AND profile_id=? AND device_id=? AND state_generation=? FOR UPDATE`,
			auth.WorkspaceID, object.Descriptor.ProfileID, auth.DeviceID, object.Descriptor.StateGeneration).Scan(&existingHash)
		if err == nil {
			if existingHash != object.Envelope.PayloadHash {
				return api.ProfileStateSyncPutResult{}, api.NewError("E_SYNC_STATE_CONFLICT",
					"同一设备的同一登录态代际已存在不同内容，请生成新代际后重试")
			}
			return api.ProfileStateSyncPutResult{Created: false}, nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return api.ProfileStateSyncPutResult{}, err
		}
		descriptor := object.Descriptor
		capturedAt, err := time.Parse(time.RFC3339Nano, descriptor.CapturedAt)
		if err != nil || capturedAt.UTC().Format("2006-01-02T15:04:05.000Z") != descriptor.CapturedAt {
			return api.ProfileStateSyncPutResult{}, api.NewError("E_SYNC_STATE_INVALID", "登录态捕获时间无效")
		}
		_, err = tx.ExecContext(ctx, `INSERT INTO profile_state_checkpoints
			(workspace_id,profile_id,device_id,state_generation,captured_at,reason,schema_version,plaintext_bytes,
			cookie_count,origin_count,indexed_db_count,opfs_file_count,open_tab_count,
			ciphertext,wrapped_key,iv,payload_hash,key_version,created_at)
			VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,UTC_TIMESTAMP(3))`,
			auth.WorkspaceID, descriptor.ProfileID, auth.DeviceID, descriptor.StateGeneration, capturedAt,
			descriptor.Reason, descriptor.SchemaVersion, descriptor.PlaintextBytes,
			descriptor.Summary.CookieCount, descriptor.Summary.OriginCount, descriptor.Summary.IndexedDBCount,
			descriptor.Summary.OpfsFileCount, descriptor.Summary.OpenTabCount,
			object.Envelope.Ciphertext, object.Envelope.WrappedKey, object.Envelope.IV,
			object.Envelope.PayloadHash, object.Envelope.KeyVersion)
		if isDuplicate(err) {
			return api.ProfileStateSyncPutResult{}, api.NewError("E_SYNC_STATE_CONFLICT",
				"登录态代际发生并发写入，请拉取云端版本后重试")
		}
		return api.ProfileStateSyncPutResult{Created: err == nil}, err
	})
}

func (s *Service) ListProfileStates(ctx context.Context, auth api.AuthContext,
	profileID, cursor string, limit int) (api.ProfileStateSyncListResult, error) {
	if err := s.requireDevice(ctx, auth); err != nil {
		return api.ProfileStateSyncListResult{}, err
	}
	var after *profileStateCursor
	if cursor != "" {
		decoded, err := base64.RawURLEncoding.DecodeString(cursor)
		if err != nil {
			return api.ProfileStateSyncListResult{}, api.NewError("E_INVALID_INPUT", "登录态分页游标无效")
		}
		var value profileStateCursor
		if json.Unmarshal(decoded, &value) != nil || value.Generation <= 0 || value.DeviceID == "" {
			return api.ProfileStateSyncListResult{}, api.NewError("E_INVALID_INPUT", "登录态分页游标无效")
		}
		after = &value
	}
	query := `SELECT workspace_id,profile_id,device_id,state_generation,captured_at,reason,schema_version,
		plaintext_bytes,cookie_count,origin_count,indexed_db_count,opfs_file_count,open_tab_count,
		ciphertext,wrapped_key,iv,payload_hash,key_version FROM profile_state_checkpoints
		WHERE workspace_id=? AND profile_id=?`
	arguments := []any{auth.WorkspaceID, profileID}
	if after != nil {
		query += " AND (state_generation<? OR (state_generation=? AND device_id>?))"
		arguments = append(arguments, after.Generation, after.Generation, after.DeviceID)
	}
	query += " ORDER BY state_generation DESC,device_id ASC LIMIT ?"
	arguments = append(arguments, limit+1)
	rows, err := s.db.QueryContext(ctx, query, arguments...)
	if err != nil {
		return api.ProfileStateSyncListResult{}, err
	}
	defer rows.Close()
	objects := make([]api.ProfileStateSyncObject, 0, limit+1)
	for rows.Next() {
		var object api.ProfileStateSyncObject
		var capturedAt time.Time
		descriptor := &object.Descriptor
		if err := rows.Scan(&descriptor.WorkspaceID, &descriptor.ProfileID, &descriptor.DeviceID,
			&descriptor.StateGeneration, &capturedAt, &descriptor.Reason, &descriptor.SchemaVersion,
			&descriptor.PlaintextBytes, &descriptor.Summary.CookieCount, &descriptor.Summary.OriginCount,
			&descriptor.Summary.IndexedDBCount, &descriptor.Summary.OpfsFileCount, &descriptor.Summary.OpenTabCount,
			&object.Envelope.Ciphertext, &object.Envelope.WrappedKey, &object.Envelope.IV,
			&object.Envelope.PayloadHash, &object.Envelope.KeyVersion); err != nil {
			return api.ProfileStateSyncListResult{}, err
		}
		descriptor.CapturedAt = capturedAt.UTC().Format("2006-01-02T15:04:05.000Z")
		object.Envelope.SchemaVersion = descriptor.SchemaVersion
		if err := validateProfileStateEnvelope(object); err != nil {
			return api.ProfileStateSyncListResult{}, err
		}
		objects = append(objects, object)
	}
	if err := rows.Err(); err != nil {
		return api.ProfileStateSyncListResult{}, err
	}
	result := api.ProfileStateSyncListResult{Objects: objects}
	if len(objects) > limit {
		result.Objects = objects[:limit]
		last := result.Objects[len(result.Objects)-1].Descriptor
		encoded, err := json.Marshal(profileStateCursor{Generation: last.StateGeneration, DeviceID: last.DeviceID})
		if err != nil {
			return api.ProfileStateSyncListResult{}, err
		}
		value := base64.RawURLEncoding.EncodeToString(encoded)
		result.NextCursor = &value
	}
	return result, nil
}
