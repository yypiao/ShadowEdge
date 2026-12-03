package organization

import (
	"strings"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
)

const maxGroupsPerScope = 500

func normalizeAndValidateScope(scope ProfileScope) (ProfileScope, error) {
	scope.Mode = strings.TrimSpace(scope.Mode)
	switch scope.Mode {
	case "all", "none":
		scope.GroupIDs = nil
		scope.IncludeUngrouped = nil
		return scope, nil
	case "groups":
		if scope.IncludeUngrouped == nil {
			return ProfileScope{}, api.NewError("E_ORG_PROFILE_SCOPE_INVALID", "指定分组时必须说明是否包含未分组环境")
		}
		if len(scope.GroupIDs) == 0 && !*scope.IncludeUngrouped {
			return ProfileScope{}, api.NewError("E_ORG_PROFILE_SCOPE_INVALID", "请至少选择一个分组，或选择暂不授权")
		}
		if len(scope.GroupIDs) > maxGroupsPerScope {
			return ProfileScope{}, api.NewError("E_ORG_PROFILE_SCOPE_INVALID", "授权分组数量超过上限")
		}
		seen := make(map[string]struct{}, len(scope.GroupIDs))
		groups := make([]string, 0, len(scope.GroupIDs))
		for _, id := range scope.GroupIDs {
			if _, err := uuid.Parse(id); err != nil {
				return ProfileScope{}, api.NewError("E_ORG_PROFILE_SCOPE_INVALID", "环境分组标识无效")
			}
			if _, exists := seen[id]; exists {
				return ProfileScope{}, api.NewError("E_ORG_PROFILE_SCOPE_INVALID", "环境分组不能重复")
			}
			seen[id] = struct{}{}
			groups = append(groups, id)
		}
		scope.GroupIDs = groups
		return scope, nil
	default:
		return ProfileScope{}, api.NewError("E_ORG_PROFILE_SCOPE_INVALID", "环境授权范围无效")
	}
}

func validOrganizationName(name string) bool {
	name = strings.TrimSpace(name)
	return utf8.RuneCountInString(name) >= 1 && utf8.RuneCountInString(name) <= 80
}

func validRole(role string, assignableOnly bool) bool {
	switch role {
	case "owner":
		return !assignableOnly
	case "admin", "leader", "operator", "auditor":
		return true
	default:
		return false
	}
}

func canAssignRole(actorRole, targetRole string) bool {
	if !validRole(targetRole, true) {
		return false
	}
	if actorRole == "owner" {
		return true
	}
	return actorRole == "admin" && (targetRole == "leader" || targetRole == "operator" || targetRole == "auditor")
}

func canManageMember(actorRole, targetRole string) bool {
	if actorRole == "owner" {
		return targetRole == "admin" || targetRole == "leader" || targetRole == "operator" || targetRole == "auditor"
	}
	if actorRole == "admin" {
		return targetRole == "leader" || targetRole == "operator" || targetRole == "auditor"
	}
	return false
}
