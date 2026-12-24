package cloud

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"math/big"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
)

const (
	MaxDiagnosticPayloadBytes = 512 * 1024 // 512 KB cap
	DiagnosticRetentionDays   = 14
)

type DiagnosticReportInput struct {
	AppVersion string          `json:"appVersion"`
	Platform   string          `json:"platform"`
	UserNote   string          `json:"userNote"`
	Payload    json.RawMessage `json:"payload"`
}

type DiagnosticReportSummary struct {
	ID         string `json:"id"`
	TicketCode string `json:"ticketCode"`
	UserID     string `json:"userId"`
	DeviceID   string `json:"deviceId"`
	AppVersion string `json:"appVersion"`
	Platform   string `json:"platform"`
	UserNote   string `json:"userNote"`
	SizeBytes  int    `json:"sizeBytes"`
	ExpiresAt  string `json:"expiresAt"`
	CreatedAt  string `json:"createdAt"`
}

type DiagnosticReportDetail struct {
	DiagnosticReportSummary
	Payload json.RawMessage `json:"payload"`
}

func generateDiagnosticCode() string {
	const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
	var b strings.Builder
	b.WriteString("DIAG-")
	for i := 0; i < 6; i++ {
		idx, _ := rand.Int(rand.Reader, big.NewInt(int64(len(alphabet))))
		b.WriteByte(alphabet[idx.Int64()])
	}
	return b.String()
}

func (s *Service) CreateDiagnosticReport(ctx context.Context, actor ActorScope, in DiagnosticReportInput) (DiagnosticReportSummary, error) {
	if len(in.Payload) == 0 {
		return DiagnosticReportSummary{}, api.NewError("E_VALIDATION", "诊断日志内容不能为空")
	}
	if len(in.Payload) > MaxDiagnosticPayloadBytes {
		return DiagnosticReportSummary{}, api.NewError("E_VALIDATION", "诊断日志包超过 512KB 上限")
	}
	note := strings.TrimSpace(in.UserNote)
	if len(note) > 500 {
		note = note[:500]
	}

	now := time.Now().UTC()
	exp := now.Add(DiagnosticRetentionDays * 24 * time.Hour)
	id := uuid.NewString()
	ticketCode := generateDiagnosticCode()

	// Opportunistically purge expired reports (>14 days) to keep storage bounded.
	_, _ = s.db.ExecContext(ctx, `DELETE FROM cloud_diagnostic_reports WHERE expires_at < ? LIMIT 50`, now)

	_, err := s.db.ExecContext(ctx, `
		INSERT INTO cloud_diagnostic_reports
			(id, ticket_code, owner_type, owner_id, user_id, device_id, app_version, platform, user_note, payload_json, expires_at, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`, id, ticketCode, actor.Owner.OwnerType, actor.Owner.OwnerID, actor.UserID, actor.DeviceID,
		strings.TrimSpace(in.AppVersion), strings.TrimSpace(in.Platform), note, string(in.Payload), exp, now)
	if err != nil {
		return DiagnosticReportSummary{}, err
	}
	s.RecordAudit(ctx, actor, "diagnostics:upload", "diagnostic_report", id,
		"用户主动上报脱敏诊断日志："+ticketCode, map[string]any{"ticketCode": ticketCode, "sizeBytes": len(in.Payload)})

	return DiagnosticReportSummary{
		ID:         id,
		TicketCode: ticketCode,
		UserID:     actor.UserID,
		DeviceID:   actor.DeviceID,
		AppVersion: strings.TrimSpace(in.AppVersion),
		Platform:   strings.TrimSpace(in.Platform),
		UserNote:   note,
		SizeBytes:  len(in.Payload),
		ExpiresAt:  formatTime(exp),
		CreatedAt:  formatTime(now),
	}, nil
}

func (s *Service) ListDiagnosticReports(ctx context.Context, actor ActorScope) ([]DiagnosticReportSummary, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, ticket_code, user_id, device_id, app_version, platform, user_note, OCTET_LENGTH(payload_json), expires_at, created_at
		FROM cloud_diagnostic_reports
		WHERE owner_type = ? AND owner_id = ? AND expires_at > UTC_TIMESTAMP(3)
		ORDER BY created_at DESC LIMIT 50
	`, actor.Owner.OwnerType, actor.Owner.OwnerID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []DiagnosticReportSummary{}
	for rows.Next() {
		var item DiagnosticReportSummary
		var exp, created time.Time
		if err := rows.Scan(&item.ID, &item.TicketCode, &item.UserID, &item.DeviceID, &item.AppVersion, &item.Platform, &item.UserNote, &item.SizeBytes, &exp, &created); err != nil {
			return nil, err
		}
		item.ExpiresAt = formatTime(exp)
		item.CreatedAt = formatTime(created)
		out = append(out, item)
	}
	return out, rows.Err()
}

func (s *Service) GetDiagnosticReportByCode(ctx context.Context, actor ActorScope, ticketCode string) (DiagnosticReportDetail, error) {
	var d DiagnosticReportDetail
	var payloadStr string
	var exp, created time.Time
	err := s.db.QueryRowContext(ctx, `
		SELECT id, ticket_code, user_id, device_id, app_version, platform, user_note, payload_json, expires_at, created_at
		FROM cloud_diagnostic_reports
		WHERE ticket_code = ? AND owner_type = ? AND owner_id = ?
	`, strings.ToUpper(strings.TrimSpace(ticketCode)), actor.Owner.OwnerType, actor.Owner.OwnerID).Scan(
		&d.ID, &d.TicketCode, &d.UserID, &d.DeviceID, &d.AppVersion, &d.Platform, &d.UserNote, &payloadStr, &exp, &created,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return DiagnosticReportDetail{}, api.NewError("E_NOT_FOUND", "诊断单不存在或已过期清理")
	}
	if err != nil {
		return DiagnosticReportDetail{}, err
	}
	d.SizeBytes = len(payloadStr)
	d.Payload = json.RawMessage(payloadStr)
	d.ExpiresAt = formatTime(exp)
	d.CreatedAt = formatTime(created)
	return d, nil
}
