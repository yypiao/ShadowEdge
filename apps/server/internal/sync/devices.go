package sync

import (
	"context"
	"database/sql"
	"errors"

	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
	"github.com/yypiao/ShadowEdge/apps/server/internal/store"
)

type DeviceInput struct {
	PublicKey           string
	WrappedWorkspaceKey string
	RecoveryWrappedKey  string
	RecoveryKeyHint     string
}

func (s *Service) DeviceState(ctx context.Context, auth api.AuthContext) (api.DeviceState, error) {
	state, err := s.state(ctx, s.db, auth.WorkspaceID, false)
	if err != nil {
		return api.DeviceState{}, err
	}
	var wrapped sql.NullString
	err = s.db.QueryRowContext(ctx,
		"SELECT wrapped_workspace_key FROM sync_devices WHERE workspace_id=? AND device_id=? LIMIT 1",
		auth.WorkspaceID, auth.DeviceID).Scan(&wrapped)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return api.DeviceState{}, err
	}
	keyMode := state.keyMode
	if keyMode == "" {
		keyMode = "account"
	}
	keyStatus := "not-initialized"
	if wrapped.Valid && wrapped.String != "" {
		keyStatus = "ready"
	} else if keyMode == "recovery" && state.recoveryWrappedKey.Valid && state.recoveryWrappedKey.String != "" {
		keyStatus = "recovery-required"
	}
	return api.DeviceState{KeyStatus: keyStatus, KeyMode: keyMode, LatestChangeSeq: state.latestChangeSeq,
		WrappedWorkspaceKey: nullableString(wrapped), RecoveryWrappedKey: nullableString(state.recoveryWrappedKey),
		RecoveryKeyHint: nullableString(state.recoveryKeyHint)}, nil
}

func nullableString(value sql.NullString) *string {
	if !value.Valid {
		return nil
	}
	result := value.String
	return &result
}

type queryRower interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

func (s *Service) state(ctx context.Context, db queryRower, workspaceID string, forUpdate bool) (stateRow, error) {
	query := `SELECT latest_change_seq,active_snapshot_id,recovery_wrapped_key,recovery_key_hint,key_mode,managed_workspace_key
		FROM sync_workspace_state WHERE workspace_id=?`
	if forUpdate {
		query += " FOR UPDATE"
	}
	var state stateRow
	err := db.QueryRowContext(ctx, query, workspaceID).Scan(&state.latestChangeSeq, &state.activeSnapshotID,
		&state.recoveryWrappedKey, &state.recoveryKeyHint, &state.keyMode, &state.managedWorkspaceKey)
	if errors.Is(err, sql.ErrNoRows) {
		return stateRow{}, api.NewError("E_SYNC_NOT_FOUND", "个人同步工作区不存在")
	}
	return state, err
}

func (s *Service) RegisterDevice(ctx context.Context, auth api.AuthContext, input DeviceInput) (api.DeviceState, error) {
	if _, err := s.db.ExecContext(ctx,
		"UPDATE devices SET public_key=?,last_seen_at=UTC_TIMESTAMP(3) WHERE id=? AND user_id=?",
		input.PublicKey, auth.DeviceID, auth.UserID); err != nil {
		return api.DeviceState{}, err
	}
	_, err := store.WithTx(ctx, s.db, func(tx *sql.Tx) (struct{}, error) {
		state, err := s.state(ctx, tx, auth.WorkspaceID, true)
		if err != nil {
			return struct{}{}, err
		}
		keyMode := state.keyMode
		if keyMode == "" {
			keyMode = "account"
		}
		if keyMode == "account" {
			// 老客户端首次同步会提交恢复材料；空工作区可继续旧模式，避免生成客户端无法解开的对象。
			if input.WrappedWorkspaceKey != "" && input.RecoveryWrappedKey != "" {
				if state.managedWorkspaceKey.Valid || state.latestChangeSeq > 0 {
					return struct{}{}, api.NewError("E_SYNC_UNAVAILABLE", "请升级桌面客户端后再同步此账号工作区")
				}
				if _, err := tx.ExecContext(ctx, `UPDATE sync_workspace_state SET key_mode='recovery',recovery_wrapped_key=?,recovery_key_hint=?,updated_at=UTC_TIMESTAMP(3)
					WHERE workspace_id=?`, input.RecoveryWrappedKey, optionalString(input.RecoveryKeyHint), auth.WorkspaceID); err != nil {
					return struct{}{}, err
				}
				return struct{}{}, upsertSyncDevice(ctx, tx, auth, input.WrappedWorkspaceKey)
			}
			workspaceKey := ""
			if state.managedWorkspaceKey.Valid {
				workspaceKey, err = s.keyVault.Open(state.managedWorkspaceKey.String)
			} else {
				workspaceKey, err = GenerateWorkspaceKey()
			}
			if err != nil {
				return struct{}{}, err
			}
			if !state.managedWorkspaceKey.Valid {
				sealed, err := s.keyVault.Seal(workspaceKey)
				if err != nil {
					return struct{}{}, err
				}
				if _, err := tx.ExecContext(ctx,
					"UPDATE sync_workspace_state SET managed_workspace_key=?,updated_at=UTC_TIMESTAMP(3) WHERE workspace_id=?",
					sealed, auth.WorkspaceID); err != nil {
					return struct{}{}, err
				}
			}
			recipient, err := ParseDevicePublicKey(input.PublicKey)
			if err != nil {
				return struct{}{}, api.NewError("E_INVALID_INPUT", err.Error())
			}
			wrapped, err := WrapWorkspaceKeyForDevice(workspaceKey, recipient)
			if err != nil {
				return struct{}{}, err
			}
			return struct{}{}, upsertSyncDevice(ctx, tx, auth, wrapped)
		}
		if !state.recoveryWrappedKey.Valid || state.recoveryWrappedKey.String == "" {
			if input.WrappedWorkspaceKey == "" || input.RecoveryWrappedKey == "" {
				return struct{}{}, api.NewError("E_SYNC_KEY_REQUIRED", "首次同步必须初始化工作区密钥和恢复密钥")
			}
			if _, err := tx.ExecContext(ctx, `UPDATE sync_workspace_state SET recovery_wrapped_key=?,recovery_key_hint=?,updated_at=UTC_TIMESTAMP(3)
				WHERE workspace_id=?`, input.RecoveryWrappedKey, optionalString(input.RecoveryKeyHint), auth.WorkspaceID); err != nil {
				return struct{}{}, err
			}
		}
		if input.WrappedWorkspaceKey != "" {
			return struct{}{}, upsertSyncDevice(ctx, tx, auth, input.WrappedWorkspaceKey)
		}
		return struct{}{}, nil
	})
	if err != nil {
		return api.DeviceState{}, err
	}
	return s.DeviceState(ctx, auth)
}

func optionalString(value string) any {
	if value == "" {
		return nil
	}
	return value
}

func upsertSyncDevice(ctx context.Context, tx *sql.Tx, auth api.AuthContext, wrapped string) error {
	_, err := tx.ExecContext(ctx, `INSERT INTO sync_devices
		(workspace_id,device_id,wrapped_workspace_key,key_version,authorized_at,updated_at)
		VALUES (?,?,?,1,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))
		ON DUPLICATE KEY UPDATE wrapped_workspace_key=VALUES(wrapped_workspace_key),authorized_at=UTC_TIMESTAMP(3),updated_at=UTC_TIMESTAMP(3)`,
		auth.WorkspaceID, auth.DeviceID, wrapped)
	return err
}

func (s *Service) requireDevice(ctx context.Context, auth api.AuthContext) error {
	var wrapped string
	err := s.db.QueryRowContext(ctx, `SELECT sd.wrapped_workspace_key FROM sync_devices sd
		JOIN devices d ON d.id=sd.device_id AND d.user_id=? AND d.revoked_at IS NULL
		WHERE sd.workspace_id=? AND sd.device_id=? AND sd.wrapped_workspace_key IS NOT NULL LIMIT 1`,
		auth.UserID, auth.WorkspaceID, auth.DeviceID).Scan(&wrapped)
	if errors.Is(err, sql.ErrNoRows) {
		return api.NewError("E_SYNC_KEY_REQUIRED", "当前设备尚未获得工作区密钥")
	}
	return err
}
