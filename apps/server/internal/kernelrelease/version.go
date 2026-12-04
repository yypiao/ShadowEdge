package kernelrelease

import (
	"strconv"
	"strings"

	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
)

// compareAppVersion 比较点分数字版本；预发布后缀按缺失处理，满足当前 0.1.0 客户端。
// 存在 min/max 约束时，非法 App 版本会被拒绝，避免误把不兼容内核发给用户。
func compareAppVersion(left, right string) (int, error) {
	leftParts := strings.Split(trimVersionSuffix(strings.TrimSpace(left)), ".")
	rightParts := strings.Split(trimVersionSuffix(strings.TrimSpace(right)), ".")
	if len(leftParts) == 0 || len(rightParts) == 0 || len(leftParts) > 4 || len(rightParts) > 4 {
		return 0, api.NewError("E_INVALID_INPUT", "App 版本格式无效")
	}
	length := len(leftParts)
	if len(rightParts) > length {
		length = len(rightParts)
	}
	for index := 0; index < length; index++ {
		var leftNumber, rightNumber int
		var err error
		if index < len(leftParts) {
			leftNumber, err = parseVersionPart(leftParts[index])
			if err != nil {
				return 0, err
			}
		}
		if index < len(rightParts) {
			rightNumber, err = parseVersionPart(rightParts[index])
			if err != nil {
				return 0, err
			}
		}
		if leftNumber < rightNumber {
			return -1, nil
		}
		if leftNumber > rightNumber {
			return 1, nil
		}
	}
	return 0, nil
}

func parseVersionPart(value string) (int, error) {
	if value == "" {
		return 0, api.NewError("E_INVALID_INPUT", "App 版本格式无效")
	}
	number, err := strconv.Atoi(value)
	if err != nil || number < 0 {
		return 0, api.NewError("E_INVALID_INPUT", "App 版本格式无效")
	}
	return number, nil
}

func trimVersionSuffix(value string) string {
	if index := strings.IndexAny(value, "-+"); index >= 0 {
		return value[:index]
	}
	return value
}

func compatible(info Info, appVersion string) (bool, error) {
	if appVersion == "" {
		return true, nil
	}
	if info.MinAppVersion != "" {
		comparison, err := compareAppVersion(appVersion, info.MinAppVersion)
		if err != nil {
			return false, err
		}
		if comparison < 0 {
			return false, nil
		}
	}
	if info.MaxAppVersion != "" {
		comparison, err := compareAppVersion(appVersion, info.MaxAppVersion)
		if err != nil {
			return false, err
		}
		if comparison > 0 {
			return false, nil
		}
	}
	return true, nil
}
