package cloud

import (
	"context"
	"time"
)

// ImportLocalWorkspace 幂等导入旧本地 SQLite 的分组、代理、环境与凭据，保留原 UUID 与指纹 Seed。
func (s *Service) ImportLocalWorkspace(ctx context.Context, actor ActorScope, input ImportLocalInput) (ImportLocalResult, error) {
	if err := requireWriteRole(actor); err != nil {
		return ImportLocalResult{}, err
	}
	res := ImportLocalResult{MigratedAt: formatTime(time.Now().UTC())}

	for _, g := range input.Groups {
		if _, err := s.SaveGroup(ctx, actor, g); err != nil {
			return res, err
		}
		res.ImportedGroups++
	}
	for _, px := range input.Proxies {
		if _, err := s.UpsertProxy(ctx, actor, px); err != nil {
			return res, err
		}
		res.ImportedProxies++
	}
	for _, p := range input.Profiles {
		if p.ID != "" {
			if _, err := s.GetProfile(ctx, actor, p.ID); err == nil {
				// 已存在同 UUID 环境时跳过覆盖，保持幂等且不破坏云端更新
				continue
			}
		}
		if _, err := s.CreateProfile(ctx, actor, p); err != nil {
			return res, err
		}
		res.ImportedProfiles++
	}
	for _, a := range input.Accounts {
		if _, err := s.UpsertAccount(ctx, actor, a); err != nil {
			return res, err
		}
		res.ImportedAccounts++
	}
	s.RecordAudit(ctx, actor, "migration:import-local", "workspace", actor.Owner.OwnerID,
		"导入本地存量数据至云端控制面", map[string]any{
			"groups": res.ImportedGroups, "proxies": res.ImportedProxies,
			"profiles": res.ImportedProfiles, "accounts": res.ImportedAccounts,
		})
	return res, nil
}
