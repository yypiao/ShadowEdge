package httpapi

import (
	"net/http"
	"strconv"

	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
)

func (s *Server) putProfileState(w http.ResponseWriter, r *http.Request) {
	claims, ok := s.requireAuth(w, r)
	if !ok {
		return
	}
	var object api.ProfileStateSyncObject
	if !decodeJSON(w, r, &object) {
		return
	}
	if !validProfileStateObject(object) {
		invalid(w)
		return
	}
	result, err := s.sync.PutProfileState(r.Context(), claims, object)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, result)
}

func (s *Server) listProfileStates(w http.ResponseWriter, r *http.Request) {
	claims, ok := s.requireAuth(w, r)
	if !ok {
		return
	}
	profileID := r.URL.Query().Get("profileId")
	if !validUUID(profileID) {
		invalid(w)
		return
	}
	limit := 20
	var err error
	if value := r.URL.Query().Get("limit"); value != "" {
		limit, err = strconv.Atoi(value)
		if err != nil || limit < 1 || limit > 50 {
			invalid(w)
			return
		}
	}
	result, err := s.sync.ListProfileStates(r.Context(), claims, profileID, r.URL.Query().Get("cursor"), limit)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, result)
}
