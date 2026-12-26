package httpapi

import (
	"encoding/json"
	"net/http"
	"strconv"

	"github.com/go-chi/chi/v5"
	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
	"github.com/yypiao/ShadowEdge/apps/server/internal/cloud"
)

func (s *Server) requireCloudActor(w http.ResponseWriter, r *http.Request) (cloud.ActorScope, bool) {
	if s.cloud == nil {
		api.WriteError(w, api.NewError("E_INTERNAL", "云端控制面服务未启用"))
		return cloud.ActorScope{}, false
	}
	claims, ok := s.requireAuth(w, r)
	if !ok {
		return cloud.ActorScope{}, false
	}
	ownerType := r.Header.Get("X-Owner-Type")
	if ownerType == "" {
		ownerType = r.URL.Query().Get("ownerType")
	}
	ownerID := r.Header.Get("X-Owner-ID")
	if ownerID == "" {
		ownerID = r.URL.Query().Get("ownerId")
	}
	actor, err := s.cloud.ResolveActor(r.Context(), claims, ownerType, ownerID)
	if err != nil {
		api.WriteError(w, err)
		return cloud.ActorScope{}, false
	}
	return actor, true
}

func (s *Server) registerCloudRoutes(router chi.Router) {
	router.Route("/v1/profile-groups", func(r chi.Router) {
		r.Get("/", s.cloudListGroups)
		r.Post("/", s.cloudSaveGroup)
		r.Delete("/{groupID}", s.cloudDeleteGroup)
	})
	router.Route("/v1/proxies", func(r chi.Router) {
		r.Get("/", s.cloudListProxies)
		r.Post("/", s.cloudUpsertProxy)
		r.Delete("/{proxyID}", s.cloudDeleteProxy)
		r.Post("/{proxyID}/probe-ticket", s.cloudIssueProbeTicket)
		r.Put("/{proxyID}/health", s.cloudUpdateProxyHealth)
	})
	router.Route("/v1/profiles", func(r chi.Router) {
		r.Get("/", s.cloudListProfiles)
		r.Post("/", s.cloudCreateProfile)
		r.Post("/launch-tickets/batch", s.cloudBatchLaunchTickets)
		r.Get("/{profileID}", s.cloudGetProfile)
		r.Patch("/{profileID}", s.cloudUpdateProfile)
		r.Delete("/{profileID}", s.cloudSoftDeleteProfile)
		r.Post("/{profileID}/restore", s.cloudRestoreProfile)
		r.Delete("/{profileID}/permanent", s.cloudPermanentDeleteProfile)
		r.Post("/{profileID}/launch-ticket", s.cloudIssueLaunchTicket)
		r.Post("/{profileID}/health-check-ticket", s.cloudIssueProfileHealthCheckTicket)
		r.Post("/{profileID}/lease/force-release", s.cloudForceReleaseLease)
		r.Get("/{profileID}/states", s.cloudListProfileStates)
		r.Post("/{profileID}/states/{generation}/restore", s.cloudRestoreProfileState)
	})
	router.Route("/v1/accounts", func(r chi.Router) {
		r.Get("/", s.cloudListAccounts)
		r.Post("/", s.cloudUpsertAccount)
		r.Delete("/{accountID}", s.cloudDeleteAccount)
		r.Post("/{accountID}/autofill-ticket", s.cloudIssueAutofillTicket)
	})
	router.Route("/v1/rpa/workflows", func(r chi.Router) {
		r.Get("/", s.cloudListRpaWorkflows)
		r.Post("/", s.cloudSaveRpaWorkflow)
		r.Delete("/{workflowID}", s.cloudDeleteRpaWorkflow)
	})
	router.Get("/v1/leases", s.cloudListActiveLeases)
	router.Get("/v1/audit/events", s.cloudListAuditEvents)
	router.Post("/v1/migration/import-local", s.cloudImportLocal)
	s.registerStoreGovernanceRoutes(router)
	s.registerEnterpriseRoutes(router)

	// 仅供本地执行引擎凭一次性票据兑换敏感载荷与租约续期
	router.Route("/v1/runtime", func(r chi.Router) {
		r.Post("/launch-bundle", s.cloudRedeemLaunchBundle)
		r.Post("/leases/{profileID}/heartbeat", s.cloudHeartbeatLease)
		r.Delete("/leases/{profileID}", s.cloudReleaseLease)
		r.Post("/autofill-payload", s.cloudRedeemAutofillPayload)
		r.Post("/probe-proxy", s.cloudRedeemProbeProxy)
		r.Post("/profile-health-bundle", s.cloudRedeemProfileHealthCheckBundle)
		r.Post("/profile-states/{profileID}", s.cloudUploadProfileState)
		r.Get("/profile-states/{profileID}/latest", s.cloudDownloadProfileState)
	})
}

func (s *Server) cloudListGroups(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	items, err := s.cloud.ListGroups(r.Context(), actor)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, items)
}

func (s *Server) cloudSaveGroup(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	var input cloud.ProfileGroupInput
	if !decodeJSON(w, r, &input) {
		invalid(w)
		return
	}
	group, err := s.cloud.SaveGroup(r.Context(), actor, input)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, group)
}

func (s *Server) cloudDeleteGroup(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	groupID := chi.URLParam(r, "groupID")
	if !validUUID(groupID) {
		invalid(w)
		return
	}
	if err := s.cloud.DeleteGroup(r.Context(), actor, groupID); err != nil {
		api.WriteError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) cloudListProxies(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	items, err := s.cloud.ListProxies(r.Context(), actor)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, items)
}

func (s *Server) cloudUpsertProxy(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	var input cloud.ProxyInput
	if !decodeJSON(w, r, &input) {
		invalid(w)
		return
	}
	px, err := s.cloud.UpsertProxy(r.Context(), actor, input)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, px)
}

func (s *Server) cloudDeleteProxy(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	proxyID := chi.URLParam(r, "proxyID")
	if !validUUID(proxyID) {
		invalid(w)
		return
	}
	if err := s.cloud.DeleteProxy(r.Context(), actor, proxyID); err != nil {
		api.WriteError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) cloudUpdateProxyHealth(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	proxyID := chi.URLParam(r, "proxyID")
	if !validUUID(proxyID) {
		invalid(w)
		return
	}
	var health json.RawMessage
	if !decodeJSON(w, r, &health) {
		invalid(w)
		return
	}
	if err := s.cloud.UpdateProxyHealth(r.Context(), actor, proxyID, health); err != nil {
		api.WriteError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) cloudListProfiles(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	items, err := s.cloud.ListProfiles(r.Context(), actor, r.URL.Query().Get("view"))
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, items)
}

func (s *Server) cloudGetProfile(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	profileID := chi.URLParam(r, "profileID")
	if !validUUID(profileID) {
		invalid(w)
		return
	}
	item, err := s.cloud.GetProfile(r.Context(), actor, profileID)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, item)
}

func (s *Server) cloudCreateProfile(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	var input cloud.ProfileCreateInput
	if !decodeJSON(w, r, &input) {
		invalid(w)
		return
	}
	item, err := s.cloud.CreateProfile(r.Context(), actor, input)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, item)
}

func (s *Server) cloudUpdateProfile(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	profileID := chi.URLParam(r, "profileID")
	if !validUUID(profileID) {
		invalid(w)
		return
	}
	var patch cloud.ProfilePatchInput
	if !decodeJSON(w, r, &patch) {
		invalid(w)
		return
	}
	item, err := s.cloud.UpdateProfile(r.Context(), actor, profileID, patch)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, item)
}

func (s *Server) cloudSoftDeleteProfile(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	profileID := chi.URLParam(r, "profileID")
	if !validUUID(profileID) {
		invalid(w)
		return
	}
	if err := s.cloud.SoftDeleteProfile(r.Context(), actor, profileID); err != nil {
		api.WriteError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) cloudRestoreProfile(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	profileID := chi.URLParam(r, "profileID")
	if !validUUID(profileID) {
		invalid(w)
		return
	}
	item, err := s.cloud.RestoreProfile(r.Context(), actor, profileID)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, item)
}

func (s *Server) cloudPermanentDeleteProfile(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	profileID := chi.URLParam(r, "profileID")
	if !validUUID(profileID) {
		invalid(w)
		return
	}
	if err := s.cloud.PermanentDeleteProfile(r.Context(), actor, profileID); err != nil {
		api.WriteError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) cloudIssueLaunchTicket(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	profileID := chi.URLParam(r, "profileID")
	if !validUUID(profileID) {
		invalid(w)
		return
	}
	ticket, err := s.cloud.IssueLaunchTicket(r.Context(), actor, profileID)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, ticket)
}

func (s *Server) cloudBatchLaunchTickets(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	var input struct {
		ProfileIDs []string `json:"profileIds"`
	}
	if !decodeJSON(w, r, &input) || len(input.ProfileIDs) == 0 || len(input.ProfileIDs) > 30 {
		invalid(w)
		return
	}
	type batchItem struct {
		ProfileID string                    `json:"profileId"`
		Ok        bool                      `json:"ok"`
		Value     *cloud.LaunchTicketResult `json:"value,omitempty"`
		Error     *api.Error                `json:"error,omitempty"`
	}
	results := make([]batchItem, 0, len(input.ProfileIDs))
	for _, id := range input.ProfileIDs {
		ticket, err := s.cloud.IssueLaunchTicket(r.Context(), actor, id)
		if err != nil {
			var apiErr *api.Error
			if e, ok := err.(*api.Error); ok {
				apiErr = e
			} else {
				apiErr = api.NewError("E_INTERNAL", err.Error())
			}
			results = append(results, batchItem{ProfileID: id, Ok: false, Error: apiErr})
			continue
		}
		results = append(results, batchItem{ProfileID: id, Ok: true, Value: &ticket})
	}
	writeJSON(w, http.StatusOK, results)
}

func (s *Server) cloudForceReleaseLease(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	profileID := chi.URLParam(r, "profileID")
	if !validUUID(profileID) {
		invalid(w)
		return
	}
	if err := s.cloud.ForceReleaseLease(r.Context(), actor, profileID); err != nil {
		api.WriteError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) cloudRedeemLaunchBundle(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	var input struct {
		LaunchTicket string `json:"launchTicket"`
	}
	if !decodeJSON(w, r, &input) || input.LaunchTicket == "" {
		invalid(w)
		return
	}
	bundle, err := s.cloud.RedeemLaunchBundle(r.Context(), actor, input.LaunchTicket)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, bundle)
}

func (s *Server) cloudHeartbeatLease(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	profileID := chi.URLParam(r, "profileID")
	if !validUUID(profileID) {
		invalid(w)
		return
	}
	var input struct {
		LeaseToken string `json:"leaseToken"`
	}
	if !decodeJSON(w, r, &input) || input.LeaseToken == "" {
		invalid(w)
		return
	}
	res, err := s.cloud.HeartbeatLease(r.Context(), actor, profileID, input.LeaseToken)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) cloudReleaseLease(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	profileID := chi.URLParam(r, "profileID")
	if !validUUID(profileID) {
		invalid(w)
		return
	}
	leaseToken := r.Header.Get("X-Lease-Token")
	if err := s.cloud.ReleaseLease(r.Context(), actor, profileID, leaseToken); err != nil {
		api.WriteError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) cloudListAccounts(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	items, err := s.cloud.ListAccounts(r.Context(), actor, r.URL.Query().Get("profileId"))
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, items)
}

func (s *Server) cloudUpsertAccount(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	var input cloud.AccountInput
	if !decodeJSON(w, r, &input) {
		invalid(w)
		return
	}
	item, err := s.cloud.UpsertAccount(r.Context(), actor, input)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, item)
}

func (s *Server) cloudDeleteAccount(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	accountID := chi.URLParam(r, "accountID")
	if !validUUID(accountID) {
		invalid(w)
		return
	}
	if err := s.cloud.DeleteAccount(r.Context(), actor, accountID); err != nil {
		api.WriteError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) cloudIssueAutofillTicket(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	accountID := chi.URLParam(r, "accountID")
	if !validUUID(accountID) {
		invalid(w)
		return
	}
	res, err := s.cloud.IssueAutofillTicket(r.Context(), actor, accountID)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) cloudRedeemAutofillPayload(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	var input struct {
		AutofillTicket string `json:"autofillTicket"`
	}
	if !decodeJSON(w, r, &input) || input.AutofillTicket == "" {
		invalid(w)
		return
	}
	payload, err := s.cloud.RedeemAutofillPayload(r.Context(), actor, input.AutofillTicket)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, payload)
}

func (s *Server) cloudIssueProbeTicket(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	proxyID := chi.URLParam(r, "proxyID")
	if !validUUID(proxyID) {
		invalid(w)
		return
	}
	res, err := s.cloud.IssueProbeTicket(r.Context(), actor, proxyID)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) cloudRedeemProbeProxy(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	var input struct {
		ProbeTicket string `json:"probeTicket"`
	}
	if !decodeJSON(w, r, &input) || input.ProbeTicket == "" {
		invalid(w)
		return
	}
	px, err := s.cloud.RedeemProbeProxy(r.Context(), actor, input.ProbeTicket)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, px)
}

func (s *Server) cloudIssueProfileHealthCheckTicket(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	profileID := chi.URLParam(r, "profileID")
	if !validUUID(profileID) {
		invalid(w)
		return
	}
	res, err := s.cloud.IssueProfileHealthCheckTicket(r.Context(), actor, profileID)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) cloudRedeemProfileHealthCheckBundle(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	var input struct {
		CheckTicket string `json:"checkTicket"`
	}
	if !decodeJSON(w, r, &input) || input.CheckTicket == "" {
		invalid(w)
		return
	}
	bundle, err := s.cloud.RedeemProfileHealthCheckBundle(r.Context(), actor, input.CheckTicket)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, bundle)
}

func (s *Server) cloudListRpaWorkflows(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	items, err := s.cloud.ListRpaWorkflows(r.Context(), actor)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, items)
}

func (s *Server) cloudSaveRpaWorkflow(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	var input cloud.RpaWorkflowInput
	if !decodeJSON(w, r, &input) {
		invalid(w)
		return
	}
	item, err := s.cloud.SaveRpaWorkflow(r.Context(), actor, input)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, item)
}

func (s *Server) cloudDeleteRpaWorkflow(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	workflowID := chi.URLParam(r, "workflowID")
	if !validUUID(workflowID) {
		invalid(w)
		return
	}
	if err := s.cloud.DeleteRpaWorkflow(r.Context(), actor, workflowID); err != nil {
		api.WriteError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) cloudListActiveLeases(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	items, err := s.cloud.ListActiveLeases(r.Context(), actor)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, items)
}

func (s *Server) cloudListAuditEvents(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	items, err := s.cloud.ListAuditEvents(r.Context(), actor, limit)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, items)
}

func (s *Server) cloudImportLocal(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	var input cloud.ImportLocalInput
	if !decodeJSON(w, r, &input) {
		invalid(w)
		return
	}
	res, err := s.cloud.ImportLocalWorkspace(r.Context(), actor, input)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) cloudListProfileStates(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	profileID := chi.URLParam(r, "profileID")
	if !validUUID(profileID) {
		invalid(w)
		return
	}
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	items, err := s.cloud.ListProfileStates(r.Context(), actor, profileID, limit)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, items)
}

func (s *Server) cloudUploadProfileState(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	profileID := chi.URLParam(r, "profileID")
	if !validUUID(profileID) {
		invalid(w)
		return
	}
	var input cloud.ProfileStateUploadInput
	if !decodeJSON(w, r, &input) {
		invalid(w)
		return
	}
	meta, err := s.cloud.UploadProfileState(r.Context(), actor, profileID, input)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, meta)
}

func (s *Server) cloudDownloadProfileState(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	profileID := chi.URLParam(r, "profileID")
	if !validUUID(profileID) {
		invalid(w)
		return
	}
	gen, _ := strconv.ParseInt(r.URL.Query().Get("generation"), 10, 64)
	res, err := s.cloud.DownloadProfileState(r.Context(), actor, profileID, gen)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) cloudRestoreProfileState(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	profileID := chi.URLParam(r, "profileID")
	gen, err := strconv.ParseInt(chi.URLParam(r, "generation"), 10, 64)
	if !validUUID(profileID) || err != nil || gen <= 0 {
		invalid(w)
		return
	}
	meta, err := s.cloud.RestoreProfileStateGeneration(r.Context(), actor, profileID, gen)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, meta)
}
