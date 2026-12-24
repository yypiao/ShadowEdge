package httpapi

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/yypiao/ShadowEdge/apps/server/internal/cloud"
	"github.com/yypiao/ShadowEdge/apps/server/internal/config"
)

func TestCloudRoutesRequireAuthWhenEnabled(t *testing.T) {
	vault, err := cloud.NewSecretVault("", "super-secret-jwt-key-with-at-least-32-chars")
	if err != nil {
		t.Fatal(err)
	}
	svc := cloud.NewService(nil, vault)
	handler := NewServer(config.Config{JWTSecret: "super-secret-jwt-key-with-at-least-32-chars"}, nil, nil, nil).
		WithCloudService(svc).Handler()

	paths := []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/v1/profiles"},
		{http.MethodGet, "/v1/proxies"},
		{http.MethodGet, "/v1/profile-groups"},
		{http.MethodGet, "/v1/accounts"},
		{http.MethodGet, "/v1/leases"},
		{http.MethodGet, "/v1/audit/events"},
		{http.MethodPost, "/v1/runtime/launch-bundle"},
	}
	for _, tc := range paths {
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(tc.method, tc.path, nil))
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("%s %s: expected 401 without token, got %d", tc.method, tc.path, rec.Code)
		}
	}
}
