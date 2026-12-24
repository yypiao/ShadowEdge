package cloud

import (
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log/slog"
	"strings"
	"sync"
)

// LegacyWorkspaceKeyOpener 解封 sync_workspace_state.managed_workspace_key，返回 64 位 hex 工作区 KEK。
type LegacyWorkspaceKeyOpener interface {
	Open(serialized string) (string, error)
}

type legacySyncRow struct {
	ResourceType  string
	ResourceID    string
	Revision      int64
	SchemaVersion int
	Ciphertext    string
	WrappedKey    string
	IV            string
	Deleted       bool
}

var (
	legacyBackfillDone sync.Map
	legacyBackfillMu   sync.Mutex
)

// EnsureLegacyBackfilled 幂等把旧版个人云同步表（sync_objects）中的活跃资源迁移到新的 cloud_* 权威表。
// 绝不修改或删除 sync_objects，确保旧版客户端继续兼容；且若云端新表已有同 UUID 记录则不覆盖。
func (s *Service) EnsureLegacyBackfilled(ctx context.Context, actor ActorScope) {
	if s.legacyKeyOpener == nil || actor.Owner.OwnerType != "personal" {
		return
	}
	wsID := actor.Owner.OwnerID
	if _, already := legacyBackfillDone.Load(wsID); already {
		return
	}
	legacyBackfillMu.Lock()
	defer legacyBackfillMu.Unlock()
	if _, already := legacyBackfillDone.Load(wsID); already {
		return
	}

	var managedKey sql.NullString
	err := s.db.QueryRowContext(ctx,
		`SELECT managed_workspace_key FROM sync_workspace_state WHERE workspace_id=? AND key_mode='account'`,
		wsID).Scan(&managedKey)
	if err != nil || !managedKey.Valid || managedKey.String == "" {
		legacyBackfillDone.Store(wsID, true)
		return
	}

	wsKeyHex, err := s.legacyKeyOpener.Open(managedKey.String)
	if err != nil {
		slog.Warn("解封旧版工作区同步密钥失败，跳过自动回填", "workspaceId", wsID, "error", err)
		return
	}
	wsKeyBytes, err := hex.DecodeString(strings.TrimSpace(wsKeyHex))
	if err != nil || len(wsKeyBytes) != 32 {
		return
	}

	// 读取每个 (resource_type, resource_id) 最新 revision 的记录
	rows, err := s.db.QueryContext(ctx,
		`SELECT o.resource_type, o.resource_id, o.revision, o.schema_version,
		        o.ciphertext, o.wrapped_key, o.iv, o.deleted
		 FROM sync_objects o
		 INNER JOIN (
		   SELECT resource_type, resource_id, MAX(revision) AS max_rev
		   FROM sync_objects
		   WHERE workspace_id=? AND staging_snapshot_id IS NULL
		   GROUP BY resource_type, resource_id
		 ) latest
		   ON latest.resource_type = o.resource_type
		  AND latest.resource_id = o.resource_id
		  AND latest.max_rev = o.revision
		 WHERE o.workspace_id=?`, wsID, wsID)
	if err != nil {
		slog.Warn("查询旧版 sync_objects 失败", "workspaceId", wsID, "error", err)
		return
	}
	defer rows.Close()

	var items []legacySyncRow
	for rows.Next() {
		var r legacySyncRow
		if err := rows.Scan(&r.ResourceType, &r.ResourceID, &r.Revision, &r.SchemaVersion,
			&r.Ciphertext, &r.WrappedKey, &r.IV, &r.Deleted); err != nil {
			continue
		}
		if !r.Deleted {
			items = append(items, r)
		}
	}

	// 按依赖顺序回填：profile-group -> proxy -> profile -> account-credential -> rpa-workflow
	order := map[string]int{
		"profile-group":      1,
		"proxy":              2,
		"profile":            3,
		"account-credential": 4,
		"rpa-workflow":       5,
	}
	for pass := 1; pass <= 5; pass++ {
		for _, item := range items {
			if order[item.ResourceType] != pass {
				continue
			}
			plain, err := unsealLegacySyncObject(wsKeyBytes, wsID, item)
			if err != nil {
				slog.Warn("解封旧版同步对象失败", "type", item.ResourceType, "id", item.ResourceID, "error", err)
				continue
			}
			s.importOneLegacyObject(ctx, actor, item.ResourceType, item.ResourceID, plain)
		}
	}

	legacyBackfillDone.Store(wsID, true)
}

func unsealLegacySyncObject(kek []byte, workspaceID string, item legacySyncRow) ([]byte, error) {
	aad := []byte(fmt.Sprintf("sync-payload:%s:%s:%s:%d:schema-%d",
		workspaceID, item.ResourceType, item.ResourceID, item.Revision, item.SchemaVersion))
	wrapped, err := base64.StdEncoding.DecodeString(item.WrappedKey)
	if err != nil || len(wrapped) != 60 {
		return nil, fmt.Errorf("invalid wrapped key")
	}
	kekGCM, err := newGCM(kek)
	if err != nil {
		return nil, err
	}
	dek, err := kekGCM.Open(nil, wrapped[48:60], wrapped[:48], aad)
	if err != nil {
		return nil, err
	}
	iv, err := base64.StdEncoding.DecodeString(item.IV)
	if err != nil || len(iv) != 12 {
		return nil, fmt.Errorf("invalid iv")
	}
	ct, err := base64.StdEncoding.DecodeString(item.Ciphertext)
	if err != nil {
		return nil, err
	}
	dekGCM, err := newGCM(dek)
	if err != nil {
		return nil, err
	}
	return dekGCM.Open(nil, iv, ct, aad)
}

func (s *Service) importOneLegacyObject(ctx context.Context, actor ActorScope, resourceType, resourceID string, plain []byte) {
	switch resourceType {
	case "profile-group":
		var g struct {
			ID    string  `json:"id"`
			Name  string  `json:"name"`
			Color *string `json:"color"`
		}
		if json.Unmarshal(plain, &g) == nil && g.Name != "" {
			var exists int
			_ = s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM cloud_profile_groups WHERE id=?`, g.ID).Scan(&exists)
			if exists == 0 {
				_, _ = s.SaveGroup(ctx, actor, ProfileGroupInput{ID: g.ID, Name: g.Name, Color: g.Color})
			}
		}

	case "proxy":
		var p struct {
			Credential struct {
				ID          string   `json:"id"`
				Label       string   `json:"label"`
				Protocol    string   `json:"protocol"`
				Host        string   `json:"host"`
				Port        int      `json:"port"`
				Username    *string  `json:"username"`
				Provider    string   `json:"provider"`
				ExternalRef *string  `json:"externalRef"`
				Tags        []string `json:"tags"`
			} `json:"credential"`
			Password *string `json:"password"`
		}
		if json.Unmarshal(plain, &p) == nil && p.Credential.ID != "" {
			var exists int
			_ = s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM cloud_proxies WHERE id=?`, p.Credential.ID).Scan(&exists)
			if exists == 0 {
				_, _ = s.UpsertProxy(ctx, actor, ProxyInput{
					ID:          p.Credential.ID,
					Label:       p.Credential.Label,
					Protocol:    p.Credential.Protocol,
					Host:        p.Credential.Host,
					Port:        p.Credential.Port,
					Username:    p.Credential.Username,
					Password:    p.Password,
					Provider:    p.Credential.Provider,
					ExternalRef: p.Credential.ExternalRef,
					Tags:        p.Credential.Tags,
					Source:      "byo",
				})
			}
		}

	case "profile":
		var prof struct {
			ID                     string          `json:"id"`
			Name                   string          `json:"name"`
			GroupID                *string         `json:"groupId"`
			Notes                  *string         `json:"notes"`
			PlatformTag            *string         `json:"platformTag"`
			PlatformSiteID         *string         `json:"platformSiteId"`
			Tags                   []string        `json:"tags"`
			Favorite               bool            `json:"favorite"`
			Kernel                 string          `json:"kernel"`
			KernelVersion          *string         `json:"kernelVersion"`
			Fingerprint            json.RawMessage `json:"fingerprint"`
			Appearance             json.RawMessage `json:"appearance"`
			StartupUrls            []string        `json:"startupUrls"`
			ProxyID                *string         `json:"proxyId"`
			ProxyUpstreamIDs       []string        `json:"proxyUpstreamIds"`
			ProxyUpstreamID        *string         `json:"proxyUpstreamId"`
			BackupProxyID          *string         `json:"backupProxyId"`
			BackupProxyUpstreamIDs []string        `json:"backupProxyUpstreamIds"`
			BackupProxyUpstreamID  *string         `json:"backupProxyUpstreamId"`
			ProxyFailover          json.RawMessage `json:"proxyFailover"`
		}
		if json.Unmarshal(plain, &prof) == nil && prof.ID != "" && prof.Name != "" {
			var exists int
			_ = s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM cloud_profiles WHERE id=?`, prof.ID).Scan(&exists)
			if exists == 0 {
				upstreams := prof.ProxyUpstreamIDs
				if len(upstreams) == 0 && prof.ProxyUpstreamID != nil && *prof.ProxyUpstreamID != "" {
					upstreams = []string{*prof.ProxyUpstreamID}
				}
				backupUpstreams := prof.BackupProxyUpstreamIDs
				if len(backupUpstreams) == 0 && prof.BackupProxyUpstreamID != nil && *prof.BackupProxyUpstreamID != "" {
					backupUpstreams = []string{*prof.BackupProxyUpstreamID}
				}
				_, _ = s.CreateProfile(ctx, actor, ProfileCreateInput{
					ID:                     prof.ID,
					Name:                   prof.Name,
					GroupID:                prof.GroupID,
					Notes:                  prof.Notes,
					PlatformTag:            prof.PlatformTag,
					PlatformSiteID:         prof.PlatformSiteID,
					Tags:                   prof.Tags,
					Favorite:               prof.Favorite,
					Kernel:                 prof.Kernel,
					KernelVersion:          prof.KernelVersion,
					Fingerprint:            prof.Fingerprint,
					Appearance:             prof.Appearance,
					StartupUrls:            prof.StartupUrls,
					ProxyID:                prof.ProxyID,
					ProxyUpstreamIDs:       upstreams,
					BackupProxyID:          prof.BackupProxyID,
					BackupProxyUpstreamIDs: backupUpstreams,
					ProxyFailover:          prof.ProxyFailover,
				})
			}
		}

	case "account-credential":
		var acc struct {
			Credential struct {
				ID        string `json:"id"`
				ProfileID string `json:"profileId"`
				Label     string `json:"label"`
				Origin    string `json:"origin"`
				Username  string `json:"username"`
			} `json:"credential"`
			Password   *string `json:"password"`
			TotpSecret *string `json:"totpSecret"`
		}
		if json.Unmarshal(plain, &acc) == nil && acc.Credential.ID != "" {
			var exists int
			_ = s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM cloud_accounts WHERE id=?`, acc.Credential.ID).Scan(&exists)
			if exists == 0 {
				_, _ = s.UpsertAccount(ctx, actor, AccountInput{
					ID:         acc.Credential.ID,
					ProfileID:  acc.Credential.ProfileID,
					Label:      acc.Credential.Label,
					SiteOrigin: acc.Credential.Origin,
					Username:   acc.Credential.Username,
					Password:   acc.Password,
					TotpSecret: acc.TotpSecret,
				})
			}
		}

	case "rpa-workflow":
		var wf struct {
			ID          string `json:"id"`
			Name        string `json:"name"`
			Description *string `json:"description"`
		}
		if json.Unmarshal(plain, &wf) == nil && wf.ID != "" && wf.Name != "" {
			var exists int
			_ = s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM cloud_rpa_workflows WHERE id=?`, wf.ID).Scan(&exists)
			if exists == 0 {
				_, _ = s.SaveRpaWorkflow(ctx, actor, RpaWorkflowInput{
					ID:          wf.ID,
					Name:        wf.Name,
					Description: wf.Description,
					Definition:  json.RawMessage(plain),
				})
			}
		}
	}
}
