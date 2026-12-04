package httpapi

import (
	"context"
	"crypto/subtle"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
	"github.com/yypiao/ShadowEdge/apps/server/internal/kernelrelease"
)

type kernelReleaseAPI interface {
	Latest(ctx context.Context, query kernelrelease.Query) (kernelrelease.CheckResult, error)
	Exact(ctx context.Context, query kernelrelease.Query) (kernelrelease.Info, error)
	Publish(ctx context.Context, input kernelrelease.PublishInput, actor string) (kernelrelease.Info, error)
	SetStatus(ctx context.Context, version string, input kernelrelease.StatusInput) error
}

func (s *Server) latestKernelRelease(w http.ResponseWriter, r *http.Request) {
	if !s.requireKernelReleaseService(w) {
		return
	}
	query, ok := kernelQuery(w, r)
	if !ok || !s.authorizeKernelChannel(w, r, query.Channel) {
		return
	}
	result, err := s.kernels.Latest(r.Context(), query)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	w.Header().Set("Cache-Control", "no-cache")
	writeJSON(w, http.StatusOK, result)
}

func (s *Server) exactKernelRelease(w http.ResponseWriter, r *http.Request) {
	if !s.requireKernelReleaseService(w) {
		return
	}
	query, ok := kernelQuery(w, r)
	if !ok {
		return
	}
	query.Version = chi.URLParam(r, "version")
	if !s.authorizeKernelChannel(w, r, query.Channel) {
		return
	}
	release, err := s.kernels.Exact(r.Context(), query)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	w.Header().Set("Cache-Control", "no-cache")
	writeJSON(w, http.StatusOK, map[string]any{"release": release})
}

func (s *Server) publishKernelRelease(w http.ResponseWriter, r *http.Request) {
	if !s.requireKernelPublishToken(w, r) || !s.requireKernelReleaseService(w) {
		return
	}
	var input kernelrelease.PublishInput
	if !decodeJSON(w, r, &input) {
		return
	}
	release, err := s.kernels.Publish(r.Context(), input, "publish-token")
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"release": release})
}

func (s *Server) updateKernelReleaseStatus(w http.ResponseWriter, r *http.Request) {
	if !s.requireKernelPublishToken(w, r) || !s.requireKernelReleaseService(w) {
		return
	}
	var input kernelrelease.StatusInput
	if !decodeJSON(w, r, &input) {
		return
	}
	version := chi.URLParam(r, "version")
	if err := s.kernels.SetStatus(r.Context(), version, input); err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"version": version, "status": input.Status})
}

func kernelQuery(w http.ResponseWriter, r *http.Request) (kernelrelease.Query, bool) {
	values := r.URL.Query()
	channel := kernelrelease.Channel(strings.TrimSpace(values.Get("channel")))
	if channel == "" {
		channel = kernelrelease.ChannelStable
	}
	query := kernelrelease.Query{
		Channel: channel, Platform: strings.TrimSpace(values.Get("platform")),
		Arch: strings.TrimSpace(values.Get("arch")), AppVersion: strings.TrimSpace(values.Get("appVersion")),
		CurrentVersion: strings.TrimSpace(values.Get("currentVersion")),
	}
	if query.Platform == "" || query.Arch == "" {
		api.WriteError(w, api.NewError("E_INVALID_INPUT", "platform 和 arch 不能为空"))
		return query, false
	}
	return query, true
}

func (s *Server) authorizeKernelChannel(w http.ResponseWriter, r *http.Request, channel kernelrelease.Channel) bool {
	if channel == kernelrelease.ChannelStable {
		return true
	}
	auth, ok := s.requireAuth(w, r)
	if !ok {
		return false
	}
	if _, allowed := s.config.KernelInternalUserIDs[auth.UserID]; !allowed {
		api.WriteError(w, api.NewError("E_PERMISSION_DENIED", "当前账号无权访问该内核渠道"))
		return false
	}
	return true
}

func (s *Server) requireKernelReleaseService(w http.ResponseWriter) bool {
	if s.kernels != nil {
		return true
	}
	api.WriteError(w, api.NewError("E_KERNEL_UPDATE_UNAVAILABLE", "内核发布服务尚未配置"))
	return false
}

func (s *Server) requireKernelPublishToken(w http.ResponseWriter, r *http.Request) bool {
	expected := s.config.KernelPublishToken
	if expected == "" {
		api.WriteError(w, api.NewError("E_KERNEL_UPDATE_UNAVAILABLE", "内核发布接口未启用"))
		return false
	}
	header := r.Header.Get("Authorization")
	provided := strings.TrimPrefix(header, "Bearer ")
	if !strings.HasPrefix(header, "Bearer ") ||
		subtle.ConstantTimeCompare([]byte(provided), []byte(expected)) != 1 {
		api.WriteError(w, api.NewError("E_PERMISSION_DENIED", "内核发布凭证无效"))
		return false
	}
	return true
}
