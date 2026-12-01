package sync

import (
	"context"
	"database/sql"
	"errors"

	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
	"github.com/yypiao/ShadowEdge/apps/server/internal/store"
)

type PushInput struct {
	BaseChangeSeq int64
	Objects       []api.SyncObjectInput
}

type PullResult struct {
	Objects       []api.SyncObject `json:"objects"`
	NextChangeSeq int64            `json:"nextChangeSeq"`
	HasMore       bool             `json:"hasMore"`
}

func (s *Service) Push(ctx context.Context, auth api.AuthContext, input PushInput) (LatestChangeResult, error) {
	if err := s.requireDevice(ctx, auth); err != nil {
		return LatestChangeResult{}, err
	}
	return store.WithTx(ctx, s.db, func(tx *sql.Tx) (LatestChangeResult, error) {
		state, err := s.state(ctx, tx, auth.WorkspaceID, true)
		if err != nil {
			return LatestChangeResult{}, err
		}
		sequence := state.latestChangeSeq
		if sequence != input.BaseChangeSeq {
			return LatestChangeResult{}, api.NewError("E_SYNC_CONFLICT", "本地同步基线已过期，请先拉取云端变更")
		}
		seen := make(map[string]struct{}, len(input.Objects))
		for _, object := range input.Objects {
			key := object.ResourceType + ":" + object.ResourceID
			if _, ok := seen[key]; ok {
				return LatestChangeResult{}, api.NewError("E_INVALID_INPUT", "同一资源不能在一个批次中重复提交")
			}
			seen[key] = struct{}{}
			if object.WorkspaceID != auth.WorkspaceID || object.BaseChangeSeq != input.BaseChangeSeq {
				return LatestChangeResult{}, api.NewError("E_INVALID_INPUT", "同步资源归属或基线无效")
			}
			if err := validateEnvelope(object.Envelope); err != nil {
				return LatestChangeResult{}, err
			}
			var currentRevision int64
			err := tx.QueryRowContext(ctx, `SELECT revision FROM sync_objects
				WHERE workspace_id=? AND resource_type=? AND resource_id=? AND change_seq IS NOT NULL
				ORDER BY revision DESC LIMIT 1 FOR UPDATE`, auth.WorkspaceID, object.ResourceType, object.ResourceID).Scan(&currentRevision)
			if err != nil && !errors.Is(err, sql.ErrNoRows) {
				return LatestChangeResult{}, err
			}
			if object.Revision != currentRevision+1 {
				return LatestChangeResult{}, api.NewError("E_SYNC_CONFLICT", "资源 "+key+" 版本冲突")
			}
			sequence++
			if err := insertObject(ctx, tx, auth.WorkspaceID, object.SyncObject, &sequence, nil); err != nil {
				return LatestChangeResult{}, err
			}
		}
		if _, err := tx.ExecContext(ctx,
			"UPDATE sync_workspace_state SET latest_change_seq=?,updated_at=UTC_TIMESTAMP(3) WHERE workspace_id=?",
			sequence, auth.WorkspaceID); err != nil {
			return LatestChangeResult{}, err
		}
		return LatestChangeResult{LatestChangeSeq: sequence}, nil
	})
}

func (s *Service) Pull(ctx context.Context, auth api.AuthContext, after int64, limit int) (PullResult, error) {
	if err := s.requireDevice(ctx, auth); err != nil {
		return PullResult{}, err
	}
	rows, err := s.db.QueryContext(ctx, "SELECT "+objectColumns+` FROM sync_objects
		WHERE workspace_id=? AND change_seq IS NOT NULL AND change_seq>? ORDER BY change_seq ASC LIMIT ?`,
		auth.WorkspaceID, after, limit+1)
	if err != nil {
		return PullResult{}, err
	}
	defer rows.Close()
	objects := make([]api.SyncObject, 0, limit+1)
	for rows.Next() {
		row, err := scanObject(rows)
		if err != nil {
			return PullResult{}, err
		}
		objects = append(objects, row.object())
	}
	if err := rows.Err(); err != nil {
		return PullResult{}, err
	}
	hasMore := len(objects) > limit
	if hasMore {
		objects = objects[:limit]
	}
	next := after
	if len(objects) > 0 && objects[len(objects)-1].ChangeSeq != nil {
		next = *objects[len(objects)-1].ChangeSeq
	}
	return PullResult{Objects: objects, NextChangeSeq: next, HasMore: hasMore}, nil
}
