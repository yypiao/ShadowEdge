package httpapi

import (
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
	"github.com/yypiao/ShadowEdge/apps/server/internal/cloud"
)

func (s *Server) registerStoreGovernanceRoutes(router chi.Router) {
	// Batch import (<=300 stores)
	router.Get("/v1/profiles/batch-import/template", s.cloudDownloadBatchTemplate)
	router.Post("/v1/profiles/batch-import/validate", s.cloudValidateBatchImport)
	router.Post("/v1/profiles/batch-import/commit", s.cloudCommitBatchImport)

	// Per-store governance (account protection, concurrency limit, 2FA additional accounts)
	router.Get("/v1/profiles/{profileID}/governance", s.cloudGetProfileGovernance)
	router.Put("/v1/profiles/{profileID}/governance", s.cloudSaveProfileGovernance)
	router.Get("/v1/profiles/{profileID}/additional-accounts", s.cloudListAdditionalAccounts)
	router.Post("/v1/profiles/{profileID}/additional-accounts", s.cloudUpsertAdditionalAccount)
	router.Delete("/v1/profiles/{profileID}/additional-accounts/{accountID}", s.cloudDeleteAdditionalAccount)

	// Bidirectional Store <-> Member authorization
	router.Get("/v1/profiles/{profileID}/grants", s.cloudListProfileGrants)
	router.Post("/v1/profiles/{profileID}/grants", s.cloudGrantMembersToProfile)
	router.Get("/v1/members/{userID}/grants", s.cloudListMemberGrants)
	router.Post("/v1/members/{userID}/grants", s.cloudGrantProfilesToMember)

	// Bidirectional Proxy <-> Store binding & association risk check
	router.Get("/v1/proxies/{proxyID}/profiles", s.cloudListProxyBoundProfiles)
	router.Post("/v1/proxies/{proxyID}/bind-profiles", s.cloudBindProfilesToProxy)
}

func (s *Server) resolveMaxProfilesQuota(r *http.Request, workspaceID string) int {
	if s.ecoClient == nil {
		return 0
	}
	header := r.Header.Get("Authorization")
	if !strings.HasPrefix(header, "Bearer ") {
		return 0
	}
	claims, err := s.ecoClient.VerifyAccessToken(r.Context(), strings.TrimPrefix(header, "Bearer "))
	if err != nil {
		return 0
	}
	dec, err := s.ecoClient.ResolveAuthz(r.Context(), claims.Subject, claims.SessionID, workspaceID)
	if err != nil || dec.Entitlement == nil {
		return 0
	}
	if raw, ok := dec.Entitlement.Features["max_profiles"]; ok {
		if n, ok := raw.(float64); ok && n > 0 {
			return int(n)
		}
	}
	return 0
}

func (s *Server) cloudDownloadBatchTemplate(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/csv; charset=utf-8")
	w.Header().Set("Content-Disposition", `attachment; filename="shadowedge-batch-stores-template.csv"`)
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte(cloud.BatchImportTemplateCSV()))
}

func (s *Server) cloudValidateBatchImport(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	var req struct {
		Rows []cloud.BatchImportRow `json:"rows"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	existing, err := s.cloud.CountActiveProfiles(r.Context(), actor)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	quota := s.resolveMaxProfilesQuota(r, actor.Owner.OwnerID)
	report := cloud.ValidateBatchImportRows(req.Rows, existing, quota)
	writeJSON(w, http.StatusOK, report)
}

func (s *Server) cloudCommitBatchImport(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	var req struct {
		Rows []cloud.BatchImportRow `json:"rows"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	quota := s.resolveMaxProfilesQuota(r, actor.Owner.OwnerID)
	created, report, err := s.cloud.CommitBatchImport(r.Context(), actor, req.Rows, quota)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{
			"error":  err.Error(),
			"report": report,
		})
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"created": created, "report": report})
}

func (s *Server) cloudGetProfileGovernance(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	gov, err := s.cloud.GetProfileGovernance(r.Context(), actor, chi.URLParam(r, "profileID"))
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, gov)
}

func (s *Server) cloudSaveProfileGovernance(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	var req struct {
		AccountProtection  bool `json:"accountProtection"`
		MaxConcurrentUsers int  `json:"maxConcurrentUsers"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	gov, err := s.cloud.SaveProfileGovernance(r.Context(), actor, chi.URLParam(r, "profileID"), req.AccountProtection, req.MaxConcurrentUsers)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, gov)
}

func (s *Server) cloudListAdditionalAccounts(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	list, err := s.cloud.ListAdditionalAccounts(r.Context(), actor, chi.URLParam(r, "profileID"))
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"accounts": list})
}

func (s *Server) cloudUpsertAdditionalAccount(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	var req cloud.AdditionalAccountInput
	if !decodeJSON(w, r, &req) {
		return
	}
	acc, err := s.cloud.UpsertAdditionalAccount(r.Context(), actor, chi.URLParam(r, "profileID"), req)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, acc)
}

func (s *Server) cloudDeleteAdditionalAccount(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	if err := s.cloud.DeleteAdditionalAccount(r.Context(), actor, chi.URLParam(r, "profileID"), chi.URLParam(r, "accountID")); err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) cloudListProfileGrants(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	list, err := s.cloud.ListProfileGrants(r.Context(), actor, chi.URLParam(r, "profileID"))
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"grants": list})
}

func (s *Server) cloudGrantMembersToProfile(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	var req struct {
		UserIDs                   []string `json:"userIds"`
		IncludeAdditionalAccounts bool     `json:"includeAdditionalAccounts"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	list, err := s.cloud.GrantMembersToProfile(r.Context(), actor, chi.URLParam(r, "profileID"), req.UserIDs, req.IncludeAdditionalAccounts)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"grants": list})
}

func (s *Server) cloudListMemberGrants(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	list, err := s.cloud.ListMemberGrants(r.Context(), actor, chi.URLParam(r, "userID"))
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"grants": list})
}

func (s *Server) cloudGrantProfilesToMember(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	var req struct {
		ProfileIDs                []string `json:"profileIds"`
		IncludeAdditionalAccounts bool     `json:"includeAdditionalAccounts"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	list, err := s.cloud.GrantProfilesToMember(r.Context(), actor, chi.URLParam(r, "userID"), req.ProfileIDs, req.IncludeAdditionalAccounts)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"grants": list})
}

func (s *Server) cloudListProxyBoundProfiles(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	list, err := s.cloud.ListProxyBoundProfiles(r.Context(), actor, chi.URLParam(r, "proxyID"))
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"profiles": list, "count": len(list)})
}

func (s *Server) cloudBindProfilesToProxy(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	var req struct {
		ProfileIDs      []string `json:"profileIds"`
		AcknowledgeRisk bool     `json:"acknowledgeRisk"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	risk, err := s.cloud.BindProfilesToProxy(r.Context(), actor, chi.URLParam(r, "proxyID"), req.ProfileIDs, req.AcknowledgeRisk)
	if err != nil {
		writeJSON(w, http.StatusConflict, map[string]any{"error": err.Error(), "risk": risk})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "risk": risk})
}
