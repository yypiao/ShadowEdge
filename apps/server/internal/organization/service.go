package organization

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
	"github.com/yypiao/ShadowEdge/apps/server/internal/store"
)

type Service struct {
	db *sql.DB
}

func NewService(db *sql.DB) *Service { return &Service{db: db} }

type membershipRecord struct {
	id, orgID, userID, role, scopeMode, status string
	includeUngrouped                           bool
	joinedAt, createdAt, updatedAt             sql.NullTime
}

type organizationRecord struct {
	id, name             string
	createdAt, updatedAt time.Time
}

func formatTime(value time.Time) string {
	return value.UTC().Format("2006-01-02T15:04:05.000Z")
}

func nullableTime(value sql.NullTime) *string {
	if !value.Valid {
		return nil
	}
	formatted := formatTime(value.Time)
	return &formatted
}

func (record membershipRecord) membership(groupIDs []string) Membership {
	scope := ProfileScope{Mode: record.scopeMode}
	if record.scopeMode == "groups" {
		scope.GroupIDs = groupIDs
		include := record.includeUngrouped
		scope.IncludeUngrouped = &include
	}
	return Membership{
		ID: record.id, OrgID: record.orgID, UserID: record.userID, Role: record.role,
		TeamIDs: []string{}, ProfileScope: scope, Status: record.status,
		JoinedAt: nullableTime(record.joinedAt), CreatedAt: formatTime(record.createdAt.Time),
		UpdatedAt: formatTime(record.updatedAt.Time),
	}
}

func (record organizationRecord) organization() Organization {
	return Organization{ID: record.id, Name: record.name, CreatedAt: formatTime(record.createdAt), UpdatedAt: formatTime(record.updatedAt)}
}

const membershipColumns = `id,org_id,user_id,role,profile_scope_mode,include_ungrouped,status,
	joined_at,created_at,updated_at`

const joinedMembershipColumns = `m.id,m.org_id,m.user_id,m.role,m.profile_scope_mode,m.include_ungrouped,m.status,
	m.joined_at,m.created_at,m.updated_at`

func membershipScanTargets(record *membershipRecord) []any {
	return []any{&record.id, &record.orgID, &record.userID, &record.role, &record.scopeMode,
		&record.includeUngrouped, &record.status, &record.joinedAt, &record.createdAt, &record.updatedAt}
}

func scanMembership(scanner interface{ Scan(...any) error }) (membershipRecord, error) {
	var record membershipRecord
	err := scanner.Scan(membershipScanTargets(&record)...)
	return record, err
}

func (s *Service) groupIDs(ctx context.Context, membershipID string) ([]string, error) {
	rows, err := s.db.QueryContext(ctx,
		"SELECT group_id FROM organization_profile_group_grants WHERE membership_id=? ORDER BY group_id", membershipID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	ids := make([]string, 0)
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

func (s *Service) membershipFromRecord(ctx context.Context, record membershipRecord) (Membership, error) {
	ids, err := s.groupIDs(ctx, record.id)
	if err != nil {
		return Membership{}, err
	}
	return record.membership(ids), nil
}

func (s *Service) organizationByID(ctx context.Context, id string) (Organization, error) {
	var record organizationRecord
	err := s.db.QueryRowContext(ctx,
		"SELECT id,name,created_at,updated_at FROM organizations WHERE id=? LIMIT 1", id).Scan(
		&record.id, &record.name, &record.createdAt, &record.updatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return Organization{}, api.NewError("E_ORG_NOT_FOUND", "团队不存在")
	}
	if err != nil {
		return Organization{}, err
	}
	return record.organization(), nil
}

func (s *Service) memberCount(ctx context.Context, orgID string) (int, error) {
	var count int
	err := s.db.QueryRowContext(ctx,
		"SELECT COUNT(*) FROM organization_memberships WHERE org_id=? AND status<>'removed'", orgID).Scan(&count)
	return count, err
}

func (s *Service) contextFor(ctx context.Context, org Organization, membership Membership) (CurrentContext, error) {
	count, err := s.memberCount(ctx, org.ID)
	if err != nil {
		return CurrentContext{}, err
	}
	return CurrentContext{Organization: org, Membership: membership, MemberCount: count}, nil
}

// Current 返回用户当前最早加入的有效团队。多团队切换在后续切片提供。
func (s *Service) Current(ctx context.Context, userID string) (*CurrentContext, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT `+membershipColumns+` FROM organization_memberships
		WHERE user_id=? AND status IN ('active','suspended') ORDER BY created_at ASC LIMIT 20`, userID)
	if err != nil {
		return nil, err
	}
	var records []membershipRecord
	for rows.Next() {
		record, scanErr := scanMembership(rows)
		if scanErr != nil {
			rows.Close()
			return nil, scanErr
		}
		records = append(records, record)
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	var suspended *membershipRecord
	for _, record := range records {
		if record.status != "active" {
			if suspended == nil {
				copy := record
				suspended = &copy
			}
			continue
		}
		membership, err := s.membershipFromRecord(ctx, record)
		if err != nil {
			return nil, err
		}
		org, err := s.organizationByID(ctx, record.orgID)
		if err != nil {
			return nil, err
		}
		context, err := s.contextFor(ctx, org, membership)
		return &context, err
	}
	if suspended != nil {
		return nil, api.NewError("E_ORG_MEMBER_SUSPENDED", "你的团队成员身份已停用，请联系团队管理员")
	}
	return nil, nil
}

func (s *Service) requireManager(ctx context.Context, userID string) (actor, error) {
	current, err := s.Current(ctx, userID)
	if err != nil {
		return actor{}, err
	}
	if current == nil {
		return actor{}, api.NewError("E_ORG_MEMBERSHIP_REQUIRED", "请先创建或加入团队")
	}
	if current.Membership.Role != "owner" && current.Membership.Role != "admin" {
		return actor{}, api.NewError("E_PERMISSION_DENIED", "只有所有者或管理员可以管理团队成员")
	}
	return actor{org: current.Organization, membership: current.Membership}, nil
}

func (s *Service) membershipByID(ctx context.Context, orgID, membershipID string) (membershipRecord, error) {
	record, err := scanMembership(s.db.QueryRowContext(ctx, `SELECT `+membershipColumns+`
		FROM organization_memberships WHERE id=? AND org_id=? AND status<>'removed' LIMIT 1`, membershipID, orgID))
	if errors.Is(err, sql.ErrNoRows) {
		return membershipRecord{}, api.NewError("E_ORG_MEMBER_NOT_FOUND", "团队成员不存在或已移除")
	}
	return record, err
}

func (s *Service) Create(ctx context.Context, userID, name string) (CurrentContext, error) {
	name = strings.TrimSpace(name)
	if !validOrganizationName(name) {
		return CurrentContext{}, api.NewError("E_INVALID_INPUT", "团队名称需为 1–80 个字符")
	}
	orgID, membershipID := uuid.NewString(), uuid.NewString()
	_, err := store.WithTx(ctx, s.db, func(tx *sql.Tx) (struct{}, error) {
		// 锁定用户行，避免并发创建出多个当前团队。
		var lockedUser string
		if err := tx.QueryRowContext(ctx, "SELECT id FROM users WHERE id=? FOR UPDATE", userID).Scan(&lockedUser); err != nil {
			return struct{}{}, err
		}
		var existing int
		if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM organization_memberships
			WHERE user_id=? AND status IN ('active','suspended')`, userID).Scan(&existing); err != nil {
			return struct{}{}, err
		}
		if existing > 0 {
			return struct{}{}, api.NewError("E_ORG_MEMBER_EXISTS", "你已经加入一个团队")
		}
		now := time.Now().UTC()
		if _, err := tx.ExecContext(ctx,
			"INSERT INTO organizations (id,name,created_at,updated_at) VALUES (?,?,?,?)", orgID, name, now, now); err != nil {
			return struct{}{}, err
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO organization_memberships
			(id,org_id,user_id,role,profile_scope_mode,include_ungrouped,status,permission_version,joined_at,created_at,updated_at)
			VALUES (?,?,?,'owner','all',FALSE,'active',1,?,?,?)`,
			membershipID, orgID, userID, now, now, now); err != nil {
			return struct{}{}, err
		}
		return struct{}{}, writeAudit(ctx, tx, orgID, &membershipID, "organization.created", "organization", &orgID,
			map[string]string{"name": name})
	})
	if err != nil {
		return CurrentContext{}, err
	}
	org, err := s.organizationByID(ctx, orgID)
	if err != nil {
		return CurrentContext{}, err
	}
	record, err := s.membershipByID(ctx, orgID, membershipID)
	if err != nil {
		return CurrentContext{}, err
	}
	membership, err := s.membershipFromRecord(ctx, record)
	if err != nil {
		return CurrentContext{}, err
	}
	return s.contextFor(ctx, org, membership)
}
