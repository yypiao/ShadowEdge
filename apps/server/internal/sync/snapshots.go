package sync

import (
	"context"
	"database/sql"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
	"github.com/yypiao/ShadowEdge/apps/server/internal/store"
)

type SnapshotInput struct {
	IdempotencyKey        string
	ExpectedBaseChangeSeq int64
	ManifestHash          string
	Objects               []api.SyncObject
}

type SnapshotResult struct {
	SnapshotID string `json:"snapshotId"`
	Status     string `json:"status"`
}

type LatestChangeResult struct {
	LatestChangeSeq int64 `json:"latestChangeSeq"`
}

const snapshotColumns = "id,status,expected_object_count,received_object_count,manifest_hash,expected_base_change_seq,expires_at"

func scanSnapshot(scanner interface{ Scan(...any) error }) (snapshotRow, error) {
	var row snapshotRow
	err := scanner.Scan(&row.id, &row.status, &row.expectedObjectCount, &row.receivedObjectCount,
		&row.manifestHash, &row.expectedBaseChangeSeq, &row.expiresAt)
	return row, err
}

func (s *Service) CreateSnapshot(ctx context.Context, auth api.AuthContext, input SnapshotInput) (SnapshotResult, error) {
	if err := s.requireDevice(ctx, auth); err != nil {
		return SnapshotResult{}, err
	}
	manifest, err := ManifestHash(input.Objects)
	if err != nil {
		return SnapshotResult{}, err
	}
	if input.ManifestHash != manifest {
		return SnapshotResult{}, api.NewError("E_INVALID_INPUT", "快照清单校验失败")
	}
	for _, object := range input.Objects {
		if object.WorkspaceID != auth.WorkspaceID || object.Revision != 1 {
			return SnapshotResult{}, api.NewError("E_INVALID_INPUT", "初始快照资源版本无效")
		}
		if err := validateEnvelope(object.Envelope); err != nil {
			return SnapshotResult{}, err
		}
	}
	existing, err := scanSnapshot(s.db.QueryRowContext(ctx, "SELECT "+snapshotColumns+
		" FROM sync_snapshots WHERE workspace_id=? AND idempotency_key=? LIMIT 1", auth.WorkspaceID, input.IdempotencyKey))
	if err == nil {
		if existing.manifestHash != input.ManifestHash {
			return SnapshotResult{}, api.NewError("E_SYNC_CONFLICT", "相同快照幂等键对应了不同清单")
		}
		return SnapshotResult{SnapshotID: existing.id, Status: existing.status}, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return SnapshotResult{}, err
	}
	snapshotID := uuid.NewString()
	_, err = store.WithTx(ctx, s.db, func(tx *sql.Tx) (struct{}, error) {
		state, err := s.state(ctx, tx, auth.WorkspaceID, true)
		if err != nil {
			return struct{}{}, err
		}
		if state.latestChangeSeq != input.ExpectedBaseChangeSeq {
			return struct{}{}, api.NewError("E_SYNC_CONFLICT", "云端配置已变化，请先拉取后再上传")
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO sync_snapshots
			(id,workspace_id,idempotency_key,status,expected_object_count,received_object_count,manifest_hash,created_at,expires_at,expected_base_change_seq)
			VALUES (?,?,?,'uploading',?,?,?,UTC_TIMESTAMP(3),DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 1 HOUR),?)`,
			snapshotID, auth.WorkspaceID, input.IdempotencyKey, len(input.Objects), len(input.Objects),
			input.ManifestHash, input.ExpectedBaseChangeSeq); err != nil {
			return struct{}{}, err
		}
		for _, object := range input.Objects {
			if err := insertObject(ctx, tx, auth.WorkspaceID, object, nil, &snapshotID); err != nil {
				return struct{}{}, err
			}
		}
		return struct{}{}, nil
	})
	if isDuplicate(err) {
		existing, queryErr := scanSnapshot(s.db.QueryRowContext(ctx, "SELECT "+snapshotColumns+
			" FROM sync_snapshots WHERE workspace_id=? AND idempotency_key=? LIMIT 1", auth.WorkspaceID, input.IdempotencyKey))
		if queryErr == nil && existing.manifestHash == input.ManifestHash {
			return SnapshotResult{SnapshotID: existing.id, Status: existing.status}, nil
		}
	}
	if err != nil {
		return SnapshotResult{}, err
	}
	return SnapshotResult{SnapshotID: snapshotID, Status: "uploading"}, nil
}

func (s *Service) CommitSnapshot(ctx context.Context, auth api.AuthContext, snapshotID, expectedManifest string) (LatestChangeResult, error) {
	if err := s.requireDevice(ctx, auth); err != nil {
		return LatestChangeResult{}, err
	}
	return store.WithTx(ctx, s.db, func(tx *sql.Tx) (LatestChangeResult, error) {
		snapshot, err := scanSnapshot(tx.QueryRowContext(ctx, "SELECT "+snapshotColumns+
			" FROM sync_snapshots WHERE id=? AND workspace_id=? FOR UPDATE", snapshotID, auth.WorkspaceID))
		if errors.Is(err, sql.ErrNoRows) {
			return LatestChangeResult{}, api.NewError("E_SYNC_NOT_FOUND", "同步快照不存在")
		}
		if err != nil {
			return LatestChangeResult{}, err
		}
		if snapshot.status == "committed" {
			state, err := s.state(ctx, tx, auth.WorkspaceID, false)
			if err != nil {
				return LatestChangeResult{}, err
			}
			return LatestChangeResult{LatestChangeSeq: state.latestChangeSeq}, nil
		}
		if snapshot.status != "uploading" || snapshot.manifestHash != expectedManifest || !snapshot.expiresAt.After(time.Now()) {
			return LatestChangeResult{}, api.NewError("E_SYNC_CONFLICT", "同步快照状态或清单无效")
		}
		state, err := s.state(ctx, tx, auth.WorkspaceID, true)
		if err != nil {
			return LatestChangeResult{}, err
		}
		sequence := state.latestChangeSeq
		if sequence != snapshot.expectedBaseChangeSeq {
			return LatestChangeResult{}, api.NewError("E_SYNC_CONFLICT", "云端配置已变化，请重新同步")
		}
		rows, err := tx.QueryContext(ctx, "SELECT "+objectColumns+
			" FROM sync_objects WHERE staging_snapshot_id=? ORDER BY resource_type,resource_id FOR UPDATE", snapshotID)
		if err != nil {
			return LatestChangeResult{}, err
		}
		var objects []objectRow
		for rows.Next() {
			object, err := scanObject(rows)
			if err != nil {
				_ = rows.Close()
				return LatestChangeResult{}, err
			}
			objects = append(objects, object)
		}
		if err := rows.Close(); err != nil {
			return LatestChangeResult{}, err
		}
		if len(objects) != snapshot.expectedObjectCount || len(objects) != snapshot.receivedObjectCount {
			return LatestChangeResult{}, api.NewError("E_SYNC_CONFLICT", "同步快照对象数量不完整")
		}
		for _, object := range objects {
			sequence++
			if _, err := tx.ExecContext(ctx, `UPDATE sync_objects SET change_seq=?,staging_snapshot_id=NULL,updated_at=UTC_TIMESTAMP(3)
				WHERE workspace_id=? AND resource_type=? AND resource_id=? AND revision=?`, sequence, auth.WorkspaceID,
				object.resourceType, object.resourceID, object.revision); err != nil {
				return LatestChangeResult{}, err
			}
		}
		if _, err := tx.ExecContext(ctx,
			"UPDATE sync_snapshots SET status='committed',committed_at=UTC_TIMESTAMP(3) WHERE id=?", snapshotID); err != nil {
			return LatestChangeResult{}, err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE sync_workspace_state SET latest_change_seq=?,active_snapshot_id=?,
			sync_enabled_at=COALESCE(sync_enabled_at,UTC_TIMESTAMP(3)),updated_at=UTC_TIMESTAMP(3) WHERE workspace_id=?`,
			sequence, snapshotID, auth.WorkspaceID); err != nil {
			return LatestChangeResult{}, err
		}
		return LatestChangeResult{LatestChangeSeq: sequence}, nil
	})
}
