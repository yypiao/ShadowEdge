package api

import (
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
)

type Error struct {
	Code      string         `json:"code"`
	Message   string         `json:"message"`
	Details   map[string]any `json:"details,omitempty"`
	Retryable bool           `json:"retryable"`
}

func (e *Error) Error() string { return e.Message }

func NewError(code, message string) *Error {
	return &Error{Code: code, Message: message}
}

func RetryableError(code, message string) *Error {
	return &Error{Code: code, Message: message, Retryable: true}
}

func errorStatus(code string) int {
	switch code {
	case "E_PERMISSION_DENIED", "E_ORG_MEMBERSHIP_REQUIRED", "E_ORG_MEMBER_SUSPENDED",
		"E_PROFILE_FROZEN", "E_PROXY_EXPIRED", "E_PROXY_SECRET_HIDDEN", "E_QUOTA_EXCEEDED":
		return http.StatusForbidden
	case "E_ORG_NOT_FOUND", "E_ORG_MEMBER_NOT_FOUND", "E_ORG_INVITATION_NOT_FOUND",
		"E_PROFILE_NOT_FOUND", "E_PROXY_NOT_FOUND", "E_ACCOUNT_NOT_FOUND",
		"E_PROFILE_GROUP_NOT_FOUND", "E_RPA_WORKFLOW_NOT_FOUND", "E_LEASE_NOT_FOUND":
		return http.StatusNotFound
	case "E_KERNEL_VERSION_NOT_FOUND":
		return http.StatusNotFound
	case "E_KERNEL_RELEASE_REVOKED":
		return http.StatusGone
	case "E_KERNEL_UPDATE_INCOMPATIBLE", "E_LEASE_CONFLICT", "E_PROXY_IN_USE":
		return http.StatusConflict
	case "E_ORG_MEMBER_EXISTS", "E_ORG_INVITATION_EXISTS", "E_ORG_CONCURRENT_UPDATE",
		"E_ORG_INVITATION_INVALID_STATE", "E_ORG_LAST_OWNER":
		return http.StatusConflict
	case "E_AUTH_REQUIRED", "E_AUTH_SESSION_EXPIRED", "E_TICKET_INVALID", "E_TICKET_EXPIRED":
		return http.StatusUnauthorized
	case "E_SYNC_CONFLICT", "E_SYNC_STATE_CONFLICT", "E_CONFIGURATION_BIND_CONFLICT":
		return http.StatusConflict
	case "E_AUTH_RATE_LIMITED":
		return http.StatusTooManyRequests
	case "E_KERNEL_UPDATE_UNAVAILABLE":
		return http.StatusServiceUnavailable
	case "E_KERNEL_UPDATE_DOWNLOAD_FAILED":
		return http.StatusBadGateway
	default:
		return http.StatusBadRequest
	}
}

func WriteError(w http.ResponseWriter, err error) {
	var apiErr *Error
	if !errors.As(err, &apiErr) {
		slog.Error("未处理异常", "error", err)
		apiErr = RetryableError("E_INTERNAL", "服务器内部错误")
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusInternalServerError)
		_ = json.NewEncoder(w).Encode(apiErr)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(errorStatus(apiErr.Code))
	_ = json.NewEncoder(w).Encode(apiErr)
}
