package sync

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"

	"github.com/go-sql-driver/mysql"
	"github.com/google/uuid"
	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
)

type Service struct {
	db       *sql.DB
	keyVault *WorkspaceKeyVault
}

func NewService(db *sql.DB, keyVault *WorkspaceKeyVault) *Service {
	return &Service{db: db, keyVault: keyVault}
}

type BindingInput struct {
	LocalWorkspaceID    string
	DeviceID            string
	IdempotencyKey      string
	ConfigSchemaVersion int
	ManifestHash        string
	ResourceCounts      api.ResourceCounts
}

func isDuplicate(err error) bool {
	var mysqlErr *mysql.MySQLError
	return errors.As(err, &mysqlErr) && mysqlErr.Number == 1062
}

func (s *Service) CreateBinding(ctx context.Context, auth api.AuthContext, input BindingInput) (api.ConfigurationBinding, error) {
	if input.DeviceID != auth.DeviceID {
		return api.ConfigurationBinding{}, api.NewError("E_PERMISSION_DENIED", "绑定设备与登录设备不一致")
	}
	existing, err := scanBinding(s.db.QueryRowContext(ctx, "SELECT "+bindingColumns+
		" FROM configuration_bindings WHERE user_id=? AND idempotency_key=? LIMIT 1", auth.UserID, input.IdempotencyKey))
	if err == nil {
		if existing.manifestHash != input.ManifestHash || existing.localWorkspaceID != input.LocalWorkspaceID {
			return api.ConfigurationBinding{}, api.NewError("E_CONFIGURATION_BIND_CONFLICT", "相同幂等键对应了不同的配置清单")
		}
		return existing.binding()
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return api.ConfigurationBinding{}, err
	}
	var owner string
	err = s.db.QueryRowContext(ctx,
		"SELECT user_id FROM configuration_bindings WHERE local_workspace_id=? AND unbound_at IS NULL LIMIT 1", input.LocalWorkspaceID).Scan(&owner)
	if err == nil && owner != auth.UserID {
		return api.ConfigurationBinding{}, api.NewError("E_CONFIGURATION_BOUND_TO_OTHER_USER", "此本地工作区已绑定到其他账号")
	}
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return api.ConfigurationBinding{}, err
	}
	id := uuid.NewString()
	counts, err := json.Marshal(input.ResourceCounts)
	if err != nil {
		return api.ConfigurationBinding{}, err
	}
	_, err = s.db.ExecContext(ctx, `INSERT INTO configuration_bindings
		(id,user_id,workspace_id,local_workspace_id,device_id,idempotency_key,config_schema_version,manifest_hash,resource_counts,status,created_at)
		VALUES (?,?,?,?,?,?,?,?,?,'pending',UTC_TIMESTAMP(3))`, id, auth.UserID, auth.WorkspaceID,
		input.LocalWorkspaceID, input.DeviceID, input.IdempotencyKey, input.ConfigSchemaVersion, input.ManifestHash, counts)
	if isDuplicate(err) {
		return api.ConfigurationBinding{}, api.RetryableError("E_CONFIGURATION_BIND_CONFLICT", "绑定请求已存在，请重试读取状态")
	}
	if err != nil {
		return api.ConfigurationBinding{}, err
	}
	return s.GetBinding(ctx, auth, id)
}

func (s *Service) ConfirmBinding(ctx context.Context, auth api.AuthContext, bindingID, expectedManifest string) (api.ConfigurationBinding, error) {
	current, err := s.GetBinding(ctx, auth, bindingID)
	if err != nil {
		return api.ConfigurationBinding{}, err
	}
	if current.ManifestHash != expectedManifest {
		return api.ConfigurationBinding{}, api.NewError("E_CONFIGURATION_BIND_CONFLICT", "绑定期间配置清单已变化")
	}
	if _, err := s.db.ExecContext(ctx, `UPDATE configuration_bindings SET status='bound',confirmed_at=COALESCE(confirmed_at,UTC_TIMESTAMP(3))
		WHERE id=? AND user_id=? AND unbound_at IS NULL`, bindingID, auth.UserID); err != nil {
		return api.ConfigurationBinding{}, err
	}
	return s.GetBinding(ctx, auth, bindingID)
}

func (s *Service) GetBinding(ctx context.Context, auth api.AuthContext, bindingID string) (api.ConfigurationBinding, error) {
	row, err := scanBinding(s.db.QueryRowContext(ctx, "SELECT "+bindingColumns+
		" FROM configuration_bindings WHERE id=? AND user_id=? AND workspace_id=? LIMIT 1", bindingID, auth.UserID, auth.WorkspaceID))
	if errors.Is(err, sql.ErrNoRows) {
		return api.ConfigurationBinding{}, api.NewError("E_CONFIGURATION_BIND_NOT_FOUND", "配置绑定不存在")
	}
	if err != nil {
		return api.ConfigurationBinding{}, err
	}
	return row.binding()
}

func (s *Service) Unbind(ctx context.Context, auth api.AuthContext, bindingID string) error {
	if _, err := s.GetBinding(ctx, auth, bindingID); err != nil {
		return err
	}
	_, err := s.db.ExecContext(ctx,
		"UPDATE configuration_bindings SET unbound_at=UTC_TIMESTAMP(3) WHERE id=? AND unbound_at IS NULL", bindingID)
	return err
}
