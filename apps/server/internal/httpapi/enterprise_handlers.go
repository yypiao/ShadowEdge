package httpapi

import (
	"net/http"

	"github.com/go-chi/chi/v5"
	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
	"github.com/yypiao/ShadowEdge/apps/server/internal/cloud"
)

func (s *Server) registerEnterpriseRoutes(router chi.Router) {
	// Slice 1: Team Security Policy, Device Approvals & Offboarding Handover
	router.Get("/v1/security/policy", s.cloudGetSecurityPolicy)
	router.Put("/v1/security/policy", s.cloudSaveSecurityPolicy)
	router.Get("/v1/security/device-approvals", s.cloudListDeviceApprovals)
	router.Post("/v1/security/device-approvals/request", s.cloudRequestDeviceApproval)
	router.Post("/v1/security/device-approvals/{approvalID}/decide", s.cloudDecideDeviceApproval)
	router.Post("/v1/members/{userID}/handover", s.cloudHandoverMember)

	// Slice 2: Team Bookmarks & Extensions, Store Lock, Temp Grants, Proxy History
	router.Get("/v1/team/bookmarks", s.cloudListTeamBookmarks)
	router.Post("/v1/team/bookmarks", s.cloudSaveTeamBookmark)
	router.Delete("/v1/team/bookmarks/{bookmarkID}", s.cloudDeleteTeamBookmark)
	router.Get("/v1/team/extensions", s.cloudListTeamExtensions)
	router.Post("/v1/team/extensions", s.cloudSaveTeamExtension)
	router.Delete("/v1/team/extensions/{extensionID}", s.cloudDeleteTeamExtension)
	router.Get("/v1/profiles/{profileID}/lock", s.cloudGetProfileLock)
	router.Put("/v1/profiles/{profileID}/lock", s.cloudSetProfileLock)
	router.Post("/v1/profiles/{profileID}/launch-check", s.cloudCheckLaunchGate)
	router.Get("/v1/profiles/{profileID}/temp-grants", s.cloudListTempGrants)
	router.Post("/v1/profiles/{profileID}/temp-grants", s.cloudCreateTempGrant)
	router.Get("/v1/profiles/{profileID}/proxy-history", s.cloudListProfileProxyHistory)

	// Slice 3: Device/IP Marketplace Catalog, Orders & Renewals
	router.Get("/v1/device-market/catalog", s.cloudDeviceMarketCatalog)
	router.Get("/v1/device-market/orders", s.cloudListDeviceOrders)
	router.Post("/v1/device-market/orders", s.cloudPurchaseDeviceOrder)
	router.Post("/v1/device-market/proxies/{proxyID}/renew", s.cloudRenewManagedProxy)

	// User-initiated redacted diagnostic log upload
	router.Post("/v1/diagnostics/reports", s.cloudCreateDiagnosticReport)
	router.Get("/v1/diagnostics/reports", s.cloudListDiagnosticReports)
	router.Get("/v1/diagnostics/reports/{ticketCode}", s.cloudGetDiagnosticReport)
}

func (s *Server) cloudGetSecurityPolicy(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	pol, err := s.cloud.GetSecurityPolicy(r.Context(), actor)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, pol)
}

func (s *Server) cloudSaveSecurityPolicy(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	var pol cloud.SecurityPolicy
	if !decodeJSON(w, r, &pol) {
		return
	}
	saved, err := s.cloud.SaveSecurityPolicy(r.Context(), actor, pol)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, saved)
}

func (s *Server) cloudListDeviceApprovals(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	list, err := s.cloud.ListDeviceApprovals(r.Context(), actor)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"approvals": list})
}

func (s *Server) cloudRequestDeviceApproval(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	var req struct {
		DeviceID   string `json:"deviceId"`
		DeviceName string `json:"deviceName"`
		Platform   string `json:"platform"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	item, err := s.cloud.RequestOrCheckDeviceApproval(r.Context(), actor, req.DeviceID, req.DeviceName, req.Platform)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, item)
}

func (s *Server) cloudDecideDeviceApproval(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	var req struct {
		Decision string `json:"decision"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	if err := s.cloud.DecideDeviceApproval(r.Context(), actor, chi.URLParam(r, "approvalID"), req.Decision); err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) cloudHandoverMember(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	var req struct {
		ToUserID string `json:"toUserId"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	res, err := s.cloud.HandoverMemberResources(r.Context(), actor, chi.URLParam(r, "userID"), req.ToUserID)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) cloudListTeamBookmarks(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	list, err := s.cloud.ListTeamBookmarks(r.Context(), actor)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"bookmarks": list})
}

func (s *Server) cloudSaveTeamBookmark(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	var in cloud.TeamBookmark
	if !decodeJSON(w, r, &in) {
		return
	}
	saved, err := s.cloud.SaveTeamBookmark(r.Context(), actor, in)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, saved)
}

func (s *Server) cloudDeleteTeamBookmark(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	if err := s.cloud.DeleteTeamBookmark(r.Context(), actor, chi.URLParam(r, "bookmarkID")); err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) cloudListTeamExtensions(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	list, err := s.cloud.ListTeamExtensions(r.Context(), actor)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"extensions": list})
}

func (s *Server) cloudSaveTeamExtension(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	var in cloud.TeamExtension
	if !decodeJSON(w, r, &in) {
		return
	}
	saved, err := s.cloud.SaveTeamExtension(r.Context(), actor, in)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, saved)
}

func (s *Server) cloudDeleteTeamExtension(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	if err := s.cloud.DeleteTeamExtension(r.Context(), actor, chi.URLParam(r, "extensionID")); err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) cloudGetProfileLock(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	lock, err := s.cloud.GetProfileLock(r.Context(), actor, chi.URLParam(r, "profileID"))
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, lock)
}

func (s *Server) cloudSetProfileLock(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	var req struct {
		Locked bool   `json:"locked"`
		Reason string `json:"reason"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	lock, err := s.cloud.SetProfileLock(r.Context(), actor, chi.URLParam(r, "profileID"), req.Locked, req.Reason)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, lock)
}

func (s *Server) cloudCheckLaunchGate(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	profileID := chi.URLParam(r, "profileID")
	if err := s.cloud.CheckLaunchSecurityGate(r.Context(), actor, profileID); err != nil {
		api.WriteError(w, err)
		return
	}
	pol, _ := s.cloud.GetSecurityPolicy(r.Context(), actor)
	writeJSON(w, http.StatusOK, map[string]any{
		"allowed":         true,
		"disableDevTools": pol.DisableDevTools && actor.Role != "owner" && actor.Role != "admin",
		"urlBlocklist":    pol.URLBlocklist,
		"urlAllowlist":    pol.URLAllowlist,
		"domBlockRules":   pol.DomBlockRules,
	})
}

func (s *Server) cloudListTempGrants(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	list, err := s.cloud.ListTempGrants(r.Context(), actor, chi.URLParam(r, "profileID"))
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"tempGrants": list})
}

func (s *Server) cloudCreateTempGrant(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	var req struct {
		UserID          string `json:"userId"`
		Reason          string `json:"reason"`
		DurationMinutes int    `json:"durationMinutes"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	grant, err := s.cloud.CreateTempGrant(r.Context(), actor, chi.URLParam(r, "profileID"), req.UserID, req.Reason, req.DurationMinutes)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, grant)
}

func (s *Server) cloudListProfileProxyHistory(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	list, err := s.cloud.ListProfileProxyHistory(r.Context(), actor, chi.URLParam(r, "profileID"))
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"history": list})
}

func (s *Server) cloudDeviceMarketCatalog(w http.ResponseWriter, r *http.Request) {
	items := cloud.DefaultDeviceMarketCatalog(r.URL.Query().Get("platform"))
	writeJSON(w, http.StatusOK, map[string]any{"catalog": items})
}

func (s *Server) cloudListDeviceOrders(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	orders, err := s.cloud.ListDeviceOrders(r.Context(), actor)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"orders": orders})
}

func (s *Server) cloudPurchaseDeviceOrder(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	var req struct {
		SKUCode   string `json:"skuCode"`
		Months    int    `json:"months"`
		Quantity  int    `json:"quantity"`
		AutoRenew bool   `json:"autoRenew"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	order, err := s.cloud.PurchaseDeviceOrder(r.Context(), actor, req.SKUCode, req.Months, req.Quantity, req.AutoRenew)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, order)
}

func (s *Server) cloudRenewManagedProxy(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	var req struct {
		Months int `json:"months"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	nextExp, err := s.cloud.RenewManagedProxy(r.Context(), actor, chi.URLParam(r, "proxyID"), req.Months)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"expiresAt": nextExp})
}

func (s *Server) cloudCreateDiagnosticReport(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	var in cloud.DiagnosticReportInput
	if !decodeJSON(w, r, &in) {
		return
	}
	summary, err := s.cloud.CreateDiagnosticReport(r.Context(), actor, in)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, summary)
}

func (s *Server) cloudListDiagnosticReports(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	list, err := s.cloud.ListDiagnosticReports(r.Context(), actor)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"reports": list})
}

func (s *Server) cloudGetDiagnosticReport(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireCloudActor(w, r)
	if !ok {
		return
	}
	detail, err := s.cloud.GetDiagnosticReportByCode(r.Context(), actor, chi.URLParam(r, "ticketCode"))
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, detail)
}
