package httpapi

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/yypiao/ShadowEdge/apps/server/internal/config"
)

func TestDemoResourceRoutesAreNotRegistered(t *testing.T) {
	handler := NewServer(config.Config{}, nil, nil, nil).Handler()
	tests := []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/v1/profiles"},
		{http.MethodGet, "/v1/profiles/11111111-1111-4111-8111-111111111111"},
		{http.MethodPost, "/v1/profiles/11111111-1111-4111-8111-111111111111/launch"},
		{http.MethodGet, "/v1/proxies"},
	}
	for _, test := range tests {
		t.Run(test.method+" "+test.path, func(t *testing.T) {
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, httptest.NewRequest(test.method, test.path, nil))
			if response.Code != http.StatusNotFound {
				t.Fatalf("演示路由不得注册：got %d, want %d", response.Code, http.StatusNotFound)
			}
		})
	}
}
