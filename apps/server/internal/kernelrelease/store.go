package kernelrelease

import (
	"context"
	"database/sql"
	"errors"
	"fmt"

	"github.com/go-sql-driver/mysql"
	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
)

type SQLStore struct {
	db *sql.DB
}

func NewSQLStore(db *sql.DB) *SQLStore {
	return &SQLStore{db: db}
}

const releaseSelect = `
	SELECT r.release_code, r.release_version, r.chromium_version, r.patch_revision,
		COALESCE(r.release_notes, ''), r.severity,
		COALESCE(r.min_app_version, ''), COALESCE(r.max_app_version, ''),
		r.published_at, r.status,
		a.platform, a.arch, a.file_name, a.size_bytes, a.sha256, a.download_url
	FROM kernel_releases r
	JOIN kernel_artifacts a ON a.release_code = r.release_code
`

type rowScanner interface {
	Scan(dest ...any) error
}

func scanRelease(row rowScanner) (Info, error) {
	var info Info
	var publishedAt sql.NullTime
	err := row.Scan(
		&info.ReleaseCode, &info.ReleaseVersion, &info.ChromiumVersion, &info.PatchRevision,
		&info.ReleaseNotes, &info.Severity, &info.MinAppVersion, &info.MaxAppVersion,
		&publishedAt, &info.Status,
		&info.Artifact.Platform, &info.Artifact.Arch, &info.Artifact.FileName,
		&info.Artifact.SizeBytes, &info.Artifact.SHA256, &info.Artifact.DownloadURL,
	)
	if err != nil {
		return Info{}, err
	}
	info.PublishedAt = formatTime(publishedAt.Time)
	return info, nil
}

func (s *SQLStore) ListPublished(ctx context.Context, query Query) ([]Info, error) {
	rows, err := s.db.QueryContext(ctx, releaseSelect+`
		JOIN kernel_channel_releases c ON c.release_code = r.release_code
		WHERE c.channel = ? AND c.enabled = TRUE AND r.status = 'published'
			AND a.platform = ? AND a.arch = ?
		ORDER BY r.release_code DESC
		LIMIT 100`, string(query.Channel), query.Platform, query.Arch)
	if err != nil {
		return nil, fmt.Errorf("查询内核发布版本: %w", err)
	}
	defer rows.Close()
	var result []Info
	for rows.Next() {
		info, scanErr := scanRelease(rows)
		if scanErr != nil {
			return nil, scanErr
		}
		result = append(result, info)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return result, nil
}

func (s *SQLStore) FindExact(ctx context.Context, query Query) (Info, error) {
	row := s.db.QueryRowContext(ctx, releaseSelect+`
		JOIN kernel_channel_releases c ON c.release_code = r.release_code
		WHERE r.release_version = ? AND a.platform = ? AND a.arch = ?
			AND c.channel = ? AND c.enabled = TRUE
		LIMIT 1`, query.Version, query.Platform, query.Arch, string(query.Channel))
	info, err := scanRelease(row)
	if errors.Is(err, sql.ErrNoRows) {
		return Info{}, api.NewError("E_KERNEL_VERSION_NOT_FOUND", "指定内核版本不存在或未发布到当前渠道")
	}
	if err != nil {
		return Info{}, fmt.Errorf("查询指定内核版本: %w", err)
	}
	return info, nil
}

func (s *SQLStore) SaveRelease(ctx context.Context, input PublishInput, actor string) (Info, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Info{}, err
	}
	defer func() { _ = tx.Rollback() }()

	var releaseCode int64
	var existingChromium string
	var existingPatch int
	var existingMin, existingMax, existingStatus string
	err = tx.QueryRowContext(ctx, `
		SELECT release_code, chromium_version, patch_revision,
			COALESCE(min_app_version, ''), COALESCE(max_app_version, ''), status
		FROM kernel_releases WHERE release_version = ? FOR UPDATE`, input.ReleaseVersion).
		Scan(&releaseCode, &existingChromium, &existingPatch, &existingMin, &existingMax, &existingStatus)
	if errors.Is(err, sql.ErrNoRows) {
		result, insertErr := tx.ExecContext(ctx, `
			INSERT INTO kernel_releases (
				release_version, chromium_version, patch_revision, release_notes, severity,
				min_app_version, max_app_version, status, created_by, created_at, published_at
			) VALUES (?, ?, ?, ?, ?, NULLIF(?, ''), NULLIF(?, ''), ?, ?, UTC_TIMESTAMP(3),
				CASE WHEN ? = 'published' THEN UTC_TIMESTAMP(3) ELSE NULL END)`,
			input.ReleaseVersion, input.ChromiumVersion, input.PatchRevision, input.ReleaseNotes,
			string(input.Severity), input.MinAppVersion, input.MaxAppVersion, string(input.Status), actor,
			string(input.Status))
		if insertErr != nil {
			return Info{}, duplicateOrInternal(insertErr)
		}
		releaseCode, err = result.LastInsertId()
		if err != nil {
			return Info{}, err
		}
	} else if err != nil {
		return Info{}, err
	} else {
		if existingChromium != input.ChromiumVersion || existingPatch != input.PatchRevision ||
			existingMin != input.MinAppVersion || existingMax != input.MaxAppVersion {
			return Info{}, api.NewError("E_INVALID_INPUT", "同一 releaseVersion 的 Chromium、补丁或 App 兼容范围不可变更")
		}
		if existingStatus != string(StatusDraft) && existingStatus != string(StatusPublished) {
			return Info{}, api.NewError("E_INVALID_INPUT", "暂停、撤销或已替代的版本不能直接追加产物")
		}
		if input.Status == StatusPublished && existingStatus == string(StatusDraft) {
			if _, err = tx.ExecContext(ctx, `
				UPDATE kernel_releases SET status = 'published', published_at = UTC_TIMESTAMP(3)
				WHERE release_code = ?`, releaseCode); err != nil {
				return Info{}, err
			}
		}
	}

	var existingURL, existingSHA string
	var existingSize int64
	err = tx.QueryRowContext(ctx, `
		SELECT download_url, size_bytes, sha256 FROM kernel_artifacts
		WHERE release_code = ? AND platform = ? AND arch = ? FOR UPDATE`,
		releaseCode, input.Artifact.Platform, input.Artifact.Arch).
		Scan(&existingURL, &existingSize, &existingSHA)
	if errors.Is(err, sql.ErrNoRows) {
		_, err = tx.ExecContext(ctx, `
			INSERT INTO kernel_artifacts (
				release_code, platform, arch, file_name, download_url,
				size_bytes, sha256, created_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(3))`,
			releaseCode, input.Artifact.Platform, input.Artifact.Arch, input.Artifact.FileName,
			input.Artifact.DownloadURL, input.Artifact.SizeBytes, input.Artifact.SHA256)
		if err != nil {
			return Info{}, duplicateOrInternal(err)
		}
	} else if err != nil {
		return Info{}, err
	} else if existingURL != input.Artifact.DownloadURL || existingSize != input.Artifact.SizeBytes ||
		existingSHA != input.Artifact.SHA256 {
		return Info{}, api.NewError("E_INVALID_INPUT", "同一版本和平台的产物不可覆盖；请提升 releaseVersion")
	}
	for _, channel := range input.Channels {
		_, err = tx.ExecContext(ctx, `
			INSERT INTO kernel_channel_releases (release_code, channel, enabled, promoted_by, promoted_at)
			VALUES (?, ?, TRUE, ?, UTC_TIMESTAMP(3))
			ON DUPLICATE KEY UPDATE enabled = TRUE, promoted_by = VALUES(promoted_by),
				promoted_at = UTC_TIMESTAMP(3)`, releaseCode, string(channel), actor)
		if err != nil {
			return Info{}, err
		}
	}
	if err = tx.Commit(); err != nil {
		return Info{}, err
	}
	query := Query{
		Channel: input.Channels[0], Platform: input.Artifact.Platform, Arch: input.Artifact.Arch,
		Version: input.ReleaseVersion,
	}
	return s.FindExact(ctx, query)
}

func (s *SQLStore) UpdateStatus(ctx context.Context, version string, status Status, reason string) error {
	result, err := s.db.ExecContext(ctx, `
		UPDATE kernel_releases SET status = ?,
			published_at = CASE WHEN ? = 'published' THEN COALESCE(published_at, UTC_TIMESTAMP(3)) ELSE published_at END,
			revoked_at = CASE WHEN ? = 'revoked' THEN UTC_TIMESTAMP(3) ELSE revoked_at END,
			revoke_reason = CASE WHEN ? = 'revoked' THEN ? ELSE revoke_reason END
		WHERE release_version = ?`, string(status), string(status), string(status), string(status), reason, version)
	if err != nil {
		return err
	}
	affected, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if affected == 0 {
		return api.NewError("E_KERNEL_VERSION_NOT_FOUND", "内核版本不存在")
	}
	return nil
}

func duplicateOrInternal(err error) error {
	var mysqlError *mysql.MySQLError
	if errors.As(err, &mysqlError) && mysqlError.Number == 1062 {
		return api.NewError("E_INVALID_INPUT", "版本或该平台产物已存在，不能覆盖")
	}
	return err
}
