package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/yypiao/ShadowEdge/apps/server/internal/config"
	"github.com/yypiao/ShadowEdge/apps/server/internal/kernelrelease"
)

type stubKernelAPI struct {
	published kernelrelease.PublishInput
}

func (s *stubKernelAPI) Latest(context.Context, kernelrelease.Query) (kernelrelease.CheckResult, error) {
	return kernelrelease.CheckResult{Release: &kernelrelease.Info{
		ReleaseVersion: "v2", ReleaseCode: 2,
		Artifact: kernelrelease.Artifact{Platform: "macos", Arch: "arm64"},
	}, UpdateAvailable: true, CheckedAt: "2026-12-04T00:00:00Z"}, nil
}
func (s *stubKernelAPI) Exact(context.Context, kernelrelease.Query) (kernelrelease.Info, error) {
	return kernelrelease.Info{ReleaseVersion: "v1"}, nil
}
func (s *stubKernelAPI) Publish(_ context.Context, input kernelrelease.PublishInput, _ string) (kernelrelease.Info, error) {
	s.published = input
	return kernelrelease.Info{ReleaseVersion: input.ReleaseVersion, Status: input.Status}, nil
}
func (s *stubKernelAPI) SetStatus(context.Context, string, kernelrelease.StatusInput) error {
	return nil
}

func TestStableKernelReleaseIsPublicAndValidatesPlatform(t *testing.T) {
	handler := NewServer(config.Config{}, nil, nil, nil, &stubKernelAPI{}).Handler()
	response := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet,
		"/v1/kernel/releases/latest?platform=macos&arch=arm64&appVersion=0.1.0", nil)
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusOK {
		t.Fatalf("stable latest status=%d body=%s", response.Code, response.Body.String())
	}
	var payload map[string]any
	if err := json.Unmarshal(response.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	release, ok := payload["release"].(map[string]any)
	if !ok || release["releaseVersion"] != "v2" {
		t.Fatalf("unexpected response: %s", response.Body.String())
	}

	bad := httptest.NewRecorder()
	handler.ServeHTTP(bad, httptest.NewRequest(http.MethodGet, "/v1/kernel/releases/latest?platform=macos", nil))
	if bad.Code != http.StatusBadRequest {
		t.Fatalf("missing arch should be 400, got %d", bad.Code)
	}
}

func TestDevKernelReleaseRequiresLoginAndAllowlist(t *testing.T) {
	handler := NewServer(config.Config{}, nil, nil, nil, &stubKernelAPI{}).Handler()
	response := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet,
		"/v1/kernel/releases/latest?channel=dev&platform=macos&arch=arm64", nil)
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusUnauthorized {
		t.Fatalf("anonymous dev access should be 401, got %d", response.Code)
	}
}

func TestKernelPublishTokenProtectsAdminAPI(t *testing.T) {
	stub := &stubKernelAPI{}
	cfg := config.Config{KernelPublishToken: strings.Repeat("s", 32)}
	handler := NewServer(cfg, nil, nil, nil, stub).Handler()
	body := `{
		"releaseVersion":"v2","chromiumVersion":"156.0.8078.91","patchRevision":2,
		"severity":"recommended","status":"published","channels":["stable"],
		"artifact":{"platform":"macos","arch":"arm64","fileName":"kernel.zip",
		"sizeBytes":123,"sha256":"5e1eebea6bd558d4c36194e7b53e2d2459b07881f474977df956199eb3ab9da9",
		"downloadUrl":"https://cdn.example.com/kernel.zip"}
	}`
	unauthorized := httptest.NewRecorder()
	handler.ServeHTTP(unauthorized, httptest.NewRequest(http.MethodPost, "/v1/admin/kernel/releases", strings.NewReader(body)))
	if unauthorized.Code != http.StatusForbidden {
		t.Fatalf("missing publish token should be 403, got %d", unauthorized.Code)
	}

	response := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/v1/admin/kernel/releases", strings.NewReader(body))
	request.Header.Set("Authorization", "Bearer "+cfg.KernelPublishToken)
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusCreated {
		t.Fatalf("publish status=%d body=%s", response.Code, response.Body.String())
	}
	if stub.published.ReleaseVersion != "v2" {
		t.Fatal("发布内容未传入服务")
	}
}
