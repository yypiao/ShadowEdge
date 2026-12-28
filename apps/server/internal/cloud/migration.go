package cloud

import (
	"context"
	"strings"
	"time"

	"github.com/google/uuid"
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
	proxyIDMap := make(map[string]string, len(input.Proxies))
	for _, px := range input.Proxies {
		origID := strings.TrimSpace(px.ID)
		if origID != "" {
			if _, err := uuid.Parse(origID); err != nil {
				// 旧版 clash-verge-<hash> 等非 UUID 代理交由云端生成/复用标准 UUID，并记录映射
				px.ID = ""
			}
		}
		saved, err := s.UpsertProxy(ctx, actor, px)
		if err != nil {
			return res, err
		}
		if origID != "" {
			proxyIDMap[origID] = saved.ID
		}
		proxyIDMap[saved.ID] = saved.ID
		res.ImportedProxies++
	}
	remapProxyPtr := func(ref *string) *string {
		if ref == nil {
			return nil
		}
		raw := strings.TrimSpace(*ref)
		if raw == "" || strings.HasPrefix(raw, "builtin:") {
			return nil
		}
		if mapped, ok := proxyIDMap[raw]; ok {
			return &mapped
		}
		if _, err := uuid.Parse(raw); err != nil {
			return nil
		}
		return &raw
	}
	remapProxyList := func(list []string) []string {
		if len(list) == 0 {
			return nil
		}
		out := make([]string, 0, len(list))
		for _, item := range list {
			raw := strings.TrimSpace(item)
			if raw == "" || strings.HasPrefix(raw, "builtin:") {
				continue
			}
			if mapped, ok := proxyIDMap[raw]; ok {
				out = append(out, mapped)
				continue
			}
			if _, err := uuid.Parse(raw); err == nil {
				out = append(out, raw)
			}
		}
		return out
	}
	for _, p := range input.Profiles {
		if p.ID != "" {
			if _, err := s.GetProfile(ctx, actor, p.ID); err == nil {
				// 已存在同 UUID 环境时跳过覆盖，保持幂等且不破坏云端更新
				continue
			}
		}
		p.ProxyID = remapProxyPtr(p.ProxyID)
		p.BackupProxyID = remapProxyPtr(p.BackupProxyID)
		p.ProxyUpstreamIDs = remapProxyList(p.ProxyUpstreamIDs)
		p.BackupProxyUpstreamIDs = remapProxyList(p.BackupProxyUpstreamIDs)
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
