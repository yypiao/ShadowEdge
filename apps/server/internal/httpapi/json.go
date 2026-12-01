package httpapi

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"

	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
)

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func decodeJSON(w http.ResponseWriter, r *http.Request, target any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, 24<<20)
	decoder := json.NewDecoder(r.Body)
	if err := decoder.Decode(target); err != nil {
		api.WriteError(w, api.NewError("E_INVALID_INPUT", "请求参数无效"))
		return false
	}
	var extra any
	if err := decoder.Decode(&extra); !errors.Is(err, io.EOF) {
		api.WriteError(w, api.NewError("E_INVALID_INPUT", "请求参数无效"))
		return false
	}
	return true
}

func invalid(w http.ResponseWriter) {
	api.WriteError(w, api.NewError("E_INVALID_INPUT", "请求参数无效"))
}
