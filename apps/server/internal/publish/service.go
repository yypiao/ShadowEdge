package publish

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
)

type Task struct {
	ID               string          `json:"id"`
	WorkspaceID      string          `json:"workspaceId"`
	ProfileID        string          `json:"profileId"`
	SourceProduct    string          `json:"sourceProduct"`
	ExternalJobID    *string         `json:"externalJobId,omitempty"`
	IdempotencyKey   string          `json:"idempotencyKey"`
	Platform         string          `json:"platform"`
	Payload          json.RawMessage `json:"payload"`
	ScheduleAt       string          `json:"scheduleAt"`
	Status           string          `json:"status"`
	AssignedDeviceID *string         `json:"assignedDeviceId,omitempty"`
	Result           json.RawMessage `json:"result,omitempty"`
	ErrorMessage     *string         `json:"errorMessage,omitempty"`
	CallbackURL      *string         `json:"callbackUrl,omitempty"`
	CreatedBy        string          `json:"createdBy"`
	ClaimedAt        *string         `json:"claimedAt,omitempty"`
	CompletedAt      *string         `json:"completedAt,omitempty"`
	CreatedAt        string          `json:"createdAt"`
	UpdatedAt        string          `json:"updatedAt"`
}

type CreateInput struct {
	WorkspaceID    string          `json:"workspaceId"`
	ProfileID      string          `json:"profileId"`
	SourceProduct  string          `json:"sourceProduct"`
	ExternalJobID  string          `json:"externalJobId,omitempty"`
	IdempotencyKey string          `json:"idempotencyKey"`
	Platform       string          `json:"platform,omitempty"`
	Payload        json.RawMessage `json:"payload"`
	ScheduleAt     *time.Time      `json:"scheduleAt,omitempty"`
	CallbackURL    string          `json:"callbackUrl,omitempty"`
	CreatedBy      string          `json:"-"`
}

type StatusUpdateInput struct {
	Status       string          `json:"status"` // uploading | needs_human_action | succeeded | failed
	Result       json.RawMessage `json:"result,omitempty"`
	ErrorMessage string          `json:"errorMessage,omitempty"`
}

type Service struct {
	db *sql.DB
}

func NewService(db *sql.DB) *Service {
	return &Service{db: db}
}

func formatTime(t time.Time) string {
	return t.UTC().Format("2006-01-02T15:04:05.000Z")
}

func nullableTime(t sql.NullTime) *string {
	if !t.Valid {
		return nil
	}
	s := formatTime(t.Time)
	return &s
}

func nullableString(s sql.NullString) *string {
	if !s.Valid || s.String == "" {
		return nil
	}
	v := s.String
	return &v
}

// CreateTask idempotently enqueues a browser publish task for a workspace/profile.
func (s *Service) CreateTask(ctx context.Context, in CreateInput) (Task, error) {
	if strings.TrimSpace(in.WorkspaceID) == "" || strings.TrimSpace(in.ProfileID) == "" {
		return Task{}, api.NewError("E_VALIDATION", "workspaceId 和 profileId 不能为空")
	}
	if strings.TrimSpace(in.IdempotencyKey) == "" {
		return Task{}, api.NewError("E_VALIDATION", "idempotencyKey 不能为空")
	}
	if in.SourceProduct != "lankun" && in.SourceProduct != "shopro" && in.SourceProduct != "shadowedge" {
		return Task{}, api.NewError("E_VALIDATION", "sourceProduct 必须为 lankun / shopro / shadowedge")
	}
	if in.Platform == "" {
		in.Platform = "tiktok"
	}
	if len(in.Payload) == 0 {
		in.Payload = json.RawMessage(`{}`)
	}
	now := time.Now().UTC()
	sched := now
	if in.ScheduleAt != nil && !in.ScheduleAt.IsZero() {
		sched = in.ScheduleAt.UTC()
	}

	// Idempotency check
	existing, err := s.getByIdempotencyKey(ctx, in.WorkspaceID, in.SourceProduct, in.IdempotencyKey)
	if err == nil {
		return existing, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return Task{}, err
	}

	id := uuid.NewString()
	_, err = s.db.ExecContext(ctx, `
		INSERT INTO cloud_publish_tasks
			(id, workspace_id, profile_id, source_product, external_job_id, idempotency_key,
			 platform, payload_json, schedule_at, status, callback_url, created_by, created_at, updated_at)
		VALUES (?, ?, ?, ?, NULLIF(?, ''), ?, ?, ?, ?, 'queued', NULLIF(?, ''), ?, ?, ?)
	`, id, in.WorkspaceID, in.ProfileID, in.SourceProduct, in.ExternalJobID, in.IdempotencyKey,
		in.Platform, []byte(in.Payload), sched, in.CallbackURL, in.CreatedBy, now, now)
	if err != nil {
		return Task{}, err
	}
	return s.GetTask(ctx, in.WorkspaceID, id)
}

func (s *Service) GetTask(ctx context.Context, workspaceID, taskID string) (Task, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT id, workspace_id, profile_id, source_product, external_job_id, idempotency_key,
		       platform, payload_json, schedule_at, status, assigned_device_id, result_json,
		       error_message, callback_url, created_by, claimed_at, completed_at, created_at, updated_at
		FROM cloud_publish_tasks
		WHERE workspace_id = ? AND id = ?
	`, workspaceID, taskID)
	t, err := scanTask(row)
	if errors.Is(err, sql.ErrNoRows) {
		return Task{}, api.NewError("E_NOT_FOUND", "发布任务不存在")
	}
	return t, err
}

func (s *Service) ListTasks(ctx context.Context, workspaceID, status string, limit int) ([]Task, error) {
	if limit <= 0 || limit > 100 {
		limit = 50
	}
	query := `
		SELECT id, workspace_id, profile_id, source_product, external_job_id, idempotency_key,
		       platform, payload_json, schedule_at, status, assigned_device_id, result_json,
		       error_message, callback_url, created_by, claimed_at, completed_at, created_at, updated_at
		FROM cloud_publish_tasks
		WHERE workspace_id = ?`
	args := []any{workspaceID}
	if status != "" {
		query += ` AND status = ?`
		args = append(args, status)
	}
	query += ` ORDER BY created_at DESC LIMIT ?`
	args = append(args, limit)

	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]Task, 0)
	for rows.Next() {
		t, err := scanTask(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

// ClaimNextTask atomically claims the earliest due queued task whose profile does NOT
// currently have an active cloud_profile_leases lock held by another device.
func (s *Service) ClaimNextTask(ctx context.Context, workspaceID, deviceID string) (*Task, error) {
	now := time.Now().UTC()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	var taskID string
	err = tx.QueryRowContext(ctx, `
		SELECT t.id
		FROM cloud_publish_tasks t
		LEFT JOIN cloud_profile_leases l
		  ON l.profile_id = t.profile_id
		 AND l.status = 'active'
		 AND l.expires_at > ?
		 AND l.holder_device_id != ?
		WHERE t.workspace_id = ?
		  AND t.status = 'queued'
		  AND t.schedule_at <= ?
		  AND l.profile_id IS NULL
		ORDER BY t.schedule_at ASC, t.created_at ASC
		LIMIT 1
		FOR UPDATE SKIP LOCKED
	`, now, deviceID, workspaceID, now).Scan(&taskID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}

	if _, err := tx.ExecContext(ctx, `
		UPDATE cloud_publish_tasks
		SET status = 'claimed', assigned_device_id = ?, claimed_at = ?, updated_at = ?
		WHERE id = ?
	`, deviceID, now, now, taskID); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	t, err := s.GetTask(ctx, workspaceID, taskID)
	if err != nil {
		return nil, err
	}
	return &t, nil
}

func (s *Service) UpdateStatus(ctx context.Context, workspaceID, taskID string, in StatusUpdateInput) (Task, error) {
	switch in.Status {
	case "uploading", "needs_human_action", "succeeded", "failed":
	default:
		return Task{}, api.NewError("E_VALIDATION", "非法任务状态")
	}
	now := time.Now().UTC()
	var completedAt any
	if in.Status == "succeeded" || in.Status == "failed" {
		completedAt = now
	}
	var resultBytes any
	if len(in.Result) > 0 {
		resultBytes = []byte(in.Result)
	}
	res, err := s.db.ExecContext(ctx, `
		UPDATE cloud_publish_tasks
		SET status = ?,
		    result_json = COALESCE(?, result_json),
		    error_message = NULLIF(?, ''),
		    completed_at = COALESCE(?, completed_at),
		    updated_at = ?
		WHERE workspace_id = ? AND id = ? AND status NOT IN ('succeeded','failed','cancelled')
	`, in.Status, resultBytes, in.ErrorMessage, completedAt, now, workspaceID, taskID)
	if err != nil {
		return Task{}, err
	}
	if affected, _ := res.RowsAffected(); affected == 0 {
		return s.GetTask(ctx, workspaceID, taskID)
	}
	return s.GetTask(ctx, workspaceID, taskID)
}

func (s *Service) CancelTask(ctx context.Context, workspaceID, taskID string) (Task, error) {
	now := time.Now().UTC()
	res, err := s.db.ExecContext(ctx, `
		UPDATE cloud_publish_tasks
		SET status = 'cancelled', completed_at = ?, updated_at = ?
		WHERE workspace_id = ? AND id = ? AND status = 'queued'
	`, now, now, workspaceID, taskID)
	if err != nil {
		return Task{}, err
	}
	if affected, _ := res.RowsAffected(); affected == 0 {
		return Task{}, api.NewError("E_CONFLICT", "仅待执行(queued)的任务可取消")
	}
	return s.GetTask(ctx, workspaceID, taskID)
}

func (s *Service) getByIdempotencyKey(ctx context.Context, workspaceID, sourceProduct, key string) (Task, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT id, workspace_id, profile_id, source_product, external_job_id, idempotency_key,
		       platform, payload_json, schedule_at, status, assigned_device_id, result_json,
		       error_message, callback_url, created_by, claimed_at, completed_at, created_at, updated_at
		FROM cloud_publish_tasks
		WHERE workspace_id = ? AND source_product = ? AND idempotency_key = ?
	`, workspaceID, sourceProduct, key)
	return scanTask(row)
}

type rowScanner interface {
	Scan(dest ...any) error
}

func scanTask(row rowScanner) (Task, error) {
	var t Task
	var extID, devID, errMsg, cbURL sql.NullString
	var payloadRaw, resultRaw []byte
	var schedAt, createdAt, updatedAt time.Time
	var claimedAt, completedAt sql.NullTime
	if err := row.Scan(
		&t.ID, &t.WorkspaceID, &t.ProfileID, &t.SourceProduct, &extID, &t.IdempotencyKey,
		&t.Platform, &payloadRaw, &schedAt, &t.Status, &devID, &resultRaw,
		&errMsg, &cbURL, &t.CreatedBy, &claimedAt, &completedAt, &createdAt, &updatedAt,
	); err != nil {
		return Task{}, err
	}
	t.ExternalJobID = nullableString(extID)
	t.AssignedDeviceID = nullableString(devID)
	t.ErrorMessage = nullableString(errMsg)
	t.CallbackURL = nullableString(cbURL)
	t.Payload = json.RawMessage(payloadRaw)
	if len(resultRaw) > 0 {
		t.Result = json.RawMessage(resultRaw)
	}
	t.ScheduleAt = formatTime(schedAt)
	t.ClaimedAt = nullableTime(claimedAt)
	t.CompletedAt = nullableTime(completedAt)
	t.CreatedAt = formatTime(createdAt)
	t.UpdatedAt = formatTime(updatedAt)
	return t, nil
}
