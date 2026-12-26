package cloud

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
)

type ProfileStateMeta struct {
	ProfileID      string `json:"profileId"`
	Generation     int64  `json:"generation"`
	DeviceID       string `json:"deviceId"`
	DeviceName     string `json:"deviceName"`
	Reason         string `json:"reason"`
	CookieCount    int    `json:"cookieCount"`
	OriginCount    int    `json:"originCount"`
	OpfsFileCount  int    `json:"opfsFileCount"`
	OpenTabCount   int    `json:"openTabCount"`
	PlaintextBytes int64  `json:"plaintextBytes"`
	CapturedAt     string `json:"capturedAt"`
}

type ProfileStateUploadInput struct {
	Reason        string          `json:"reason"`
	CookieCount   int             `json:"cookieCount"`
	OriginCount   int             `json:"originCount"`
	OpfsFileCount int             `json:"opfsFileCount"`
	OpenTabCount  int             `json:"openTabCount"`
	State         json.RawMessage `json:"state"`
}

type ProfileStateDownloadResult struct {
	Meta  ProfileStateMeta `json:"meta"`
	State json.RawMessage  `json:"state"`
}

func (s *Service) ListProfileStates(ctx context.Context, actor ActorScope, profileID string, limit int) ([]ProfileStateMeta, error) {
	if _, err := s.GetProfile(ctx, actor, profileID); err != nil {
		return nil, err
	}
	if limit <= 0 || limit > 30 {
		limit = 15
	}
	rows, err := s.db.QueryContext(ctx,
		`SELECT profile_id, generation, device_id, device_name, reason, cookie_count, origin_count,
		        opfs_file_count, open_tab_count, plaintext_bytes, captured_at
		 FROM cloud_profile_states
		 WHERE owner_type=? AND owner_id=? AND profile_id=?
		 ORDER BY generation DESC LIMIT ?`,
		actor.Owner.OwnerType, actor.Owner.OwnerID, profileID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []ProfileStateMeta{}
	for rows.Next() {
		var m ProfileStateMeta
		var captured time.Time
		if err := rows.Scan(&m.ProfileID, &m.Generation, &m.DeviceID, &m.DeviceName, &m.Reason,
			&m.CookieCount, &m.OriginCount, &m.OpfsFileCount, &m.OpenTabCount, &m.PlaintextBytes, &captured); err != nil {
			return nil, err
		}
		m.CapturedAt = formatTime(captured)
		out = append(out, m)
	}
	return out, rows.Err()
}

func (s *Service) UploadProfileState(ctx context.Context, actor ActorScope, profileID string, input ProfileStateUploadInput) (ProfileStateMeta, error) {
	if err := requireWriteRole(actor); err != nil {
		return ProfileStateMeta{}, err
	}
	if _, err := s.GetProfile(ctx, actor, profileID); err != nil {
		return ProfileStateMeta{}, err
	}
	if len(input.State) == 0 || !json.Valid(input.State) {
		return ProfileStateMeta{}, api.NewError("E_STORAGE_STATE_FAILED", "登录态快照 JSON 无效")
	}
	reason := input.Reason
	if reason != "close" && reason != "manual" && reason != "restore" {
		reason = "close"
	}
	now := time.Now().UTC()

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return ProfileStateMeta{}, err
	}
	defer func() { _ = tx.Rollback() }()

	var maxGen sql.NullInt64
	_ = tx.QueryRowContext(ctx,
		`SELECT MAX(generation) FROM cloud_profile_states WHERE owner_type=? AND owner_id=? AND profile_id=? FOR UPDATE`,
		actor.Owner.OwnerType, actor.Owner.OwnerID, profileID).Scan(&maxGen)
	nextGen := maxGen.Int64 + 1

	aad := resourceAAD(actor.Owner.OwnerID, "profile-state", fmt.Sprintf("%s:v%d", profileID, nextGen), "profile-cookie")
	env, err := s.vault.Seal(input.State, aad)
	if err != nil {
		return ProfileStateMeta{}, err
	}
	payloadHash := sha256Hex(string(input.State))

	_, err = tx.ExecContext(ctx,
		`INSERT INTO cloud_profile_states
		 (owner_type, owner_id, profile_id, generation, device_id, device_name, reason,
		  cookie_count, origin_count, opfs_file_count, open_tab_count, plaintext_bytes,
		  ciphertext, wrapped_key, iv, key_version, payload_hash, captured_at, created_at)
		 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		actor.Owner.OwnerType, actor.Owner.OwnerID, profileID, nextGen, actor.DeviceID, actor.DeviceName, reason,
		input.CookieCount, input.OriginCount, input.OpfsFileCount, input.OpenTabCount, int64(len(input.State)),
		env.Ciphertext, env.WrappedKey, env.IV, env.KeyVersion, payloadHash, now, now)
	if err != nil {
		return ProfileStateMeta{}, err
	}
	if err := tx.Commit(); err != nil {
		return ProfileStateMeta{}, err
	}
	s.RecordAudit(ctx, actor, "profileState:upload", "profile", profileID,
		fmt.Sprintf("上传云端加密登录态快照 v%d（Cookies %d）", nextGen, input.CookieCount), nil)
	return ProfileStateMeta{
		ProfileID:      profileID,
		Generation:     nextGen,
		DeviceID:       actor.DeviceID,
		DeviceName:     actor.DeviceName,
		Reason:         reason,
		CookieCount:    input.CookieCount,
		OriginCount:    input.OriginCount,
		OpfsFileCount:  input.OpfsFileCount,
		OpenTabCount:   input.OpenTabCount,
		PlaintextBytes: int64(len(input.State)),
		CapturedAt:     formatTime(now),
	}, nil
}

func (s *Service) DownloadProfileState(ctx context.Context, actor ActorScope, profileID string, generation int64) (ProfileStateDownloadResult, error) {
	if _, err := s.GetProfile(ctx, actor, profileID); err != nil {
		return ProfileStateDownloadResult{}, err
	}
	var query string
	var args []any
	if generation > 0 {
		query = `SELECT profile_id, generation, device_id, device_name, reason, cookie_count, origin_count,
		                opfs_file_count, open_tab_count, plaintext_bytes, captured_at,
		                ciphertext, wrapped_key, iv, key_version, payload_hash
		         FROM cloud_profile_states
		         WHERE owner_type=? AND owner_id=? AND profile_id=? AND generation=?`
		args = []any{actor.Owner.OwnerType, actor.Owner.OwnerID, profileID, generation}
	} else {
		query = `SELECT profile_id, generation, device_id, device_name, reason, cookie_count, origin_count,
		                opfs_file_count, open_tab_count, plaintext_bytes, captured_at,
		                ciphertext, wrapped_key, iv, key_version, payload_hash
		         FROM cloud_profile_states
		         WHERE owner_type=? AND owner_id=? AND profile_id=?
		         ORDER BY generation DESC LIMIT 1`
		args = []any{actor.Owner.OwnerType, actor.Owner.OwnerID, profileID}
	}

	var m ProfileStateMeta
	var captured time.Time
	var ct, wk, iv, payloadHash string
	var keyVersion int
	err := s.db.QueryRowContext(ctx, query, args...).Scan(
		&m.ProfileID, &m.Generation, &m.DeviceID, &m.DeviceName, &m.Reason,
		&m.CookieCount, &m.OriginCount, &m.OpfsFileCount, &m.OpenTabCount, &m.PlaintextBytes, &captured,
		&ct, &wk, &iv, &keyVersion, &payloadHash)
	if errors.Is(err, sql.ErrNoRows) {
		return ProfileStateDownloadResult{}, api.NewError("E_STORAGE_STATE_NOT_FOUND", "云端暂无该环境的登录态快照")
	}
	if err != nil {
		return ProfileStateDownloadResult{}, err
	}
	aad := resourceAAD(actor.Owner.OwnerID, "profile-state", fmt.Sprintf("%s:v%d", profileID, m.Generation), "profile-cookie")
	plain, err := s.vault.Open(SecretEnvelope{Ciphertext: ct, WrappedKey: wk, IV: iv, KeyVersion: keyVersion}, aad)
	if err != nil || sha256Hex(string(plain)) != payloadHash {
		return ProfileStateDownloadResult{}, api.NewError("E_CRYPTO_UNSEAL_FAILED", "云端登录态快照校验或解封失败")
	}
	m.CapturedAt = formatTime(captured)
	return ProfileStateDownloadResult{Meta: m, State: json.RawMessage(plain)}, nil
}

func (s *Service) RestoreProfileStateGeneration(ctx context.Context, actor ActorScope, profileID string, targetGeneration int64) (ProfileStateMeta, error) {
	if err := requireWriteRole(actor); err != nil {
		return ProfileStateMeta{}, err
	}
	downloaded, err := s.DownloadProfileState(ctx, actor, profileID, targetGeneration)
	if err != nil {
		return ProfileStateMeta{}, err
	}
	return s.UploadProfileState(ctx, actor, profileID, ProfileStateUploadInput{
		Reason:        "restore",
		CookieCount:   downloaded.Meta.CookieCount,
		OriginCount:   downloaded.Meta.OriginCount,
		OpfsFileCount: downloaded.Meta.OpfsFileCount,
		OpenTabCount:  downloaded.Meta.OpenTabCount,
		State:         downloaded.State,
	})
}
