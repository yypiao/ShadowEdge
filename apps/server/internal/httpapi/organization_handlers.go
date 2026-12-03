package httpapi

import (
	"errors"
	"net/http"

	"github.com/go-chi/chi/v5"
	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
	"github.com/yypiao/ShadowEdge/apps/server/internal/organization"
)

var assignableOrganizationRoles = map[string]bool{
	"admin": true, "leader": true, "operator": true, "auditor": true,
}

func (s *Server) createOrganization(w http.ResponseWriter, r *http.Request) {
	claims, ok := s.requireAuth(w, r)
	if !ok {
		return
	}
	var input struct {
		Name string `json:"name"`
	}
	if !decodeJSON(w, r, &input) || !validText(input.Name, 1, 80) {
		invalid(w)
		return
	}
	context, err := s.organizations.Create(r.Context(), claims.UserID, input.Name)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, context)
}

func (s *Server) currentOrganization(w http.ResponseWriter, r *http.Request) {
	claims, ok := s.requireAuth(w, r)
	if !ok {
		return
	}
	context, err := s.organizations.Current(r.Context(), claims.UserID)
	if err != nil {
		var apiErr *api.Error
		if errors.As(err, &apiErr) && apiErr.Code == "E_ORG_MEMBER_SUSPENDED" {
			writeJSON(w, http.StatusOK, organization.CurrentResult{Status: "suspended"})
			return
		}
		api.WriteError(w, err)
		return
	}
	if context == nil {
		writeJSON(w, http.StatusOK, organization.CurrentResult{Status: "none"})
		return
	}
	writeJSON(w, http.StatusOK, organization.CurrentResult{Status: "ready", Context: context})
}

func (s *Server) pendingOrganizationInvitations(w http.ResponseWriter, r *http.Request) {
	claims, ok := s.requireAuth(w, r)
	if !ok {
		return
	}
	invitations, err := s.organizations.PendingInvitations(r.Context(), claims.UserID)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, invitations)
}

func (s *Server) acceptOrganizationInvitation(w http.ResponseWriter, r *http.Request) {
	claims, ok := s.requireAuth(w, r)
	if !ok {
		return
	}
	invitationID := chi.URLParam(r, "invitationID")
	if !validUUID(invitationID) {
		invalid(w)
		return
	}
	context, err := s.organizations.AcceptInvitation(r.Context(), claims.UserID, invitationID)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, context)
}

func (s *Server) organizationDirectory(w http.ResponseWriter, r *http.Request) {
	claims, ok := s.requireAuth(w, r)
	if !ok {
		return
	}
	directory, err := s.organizations.Directory(r.Context(), claims.UserID)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, directory)
}

func (s *Server) inviteOrganizationMember(w http.ResponseWriter, r *http.Request) {
	claims, ok := s.requireAuth(w, r)
	if !ok {
		return
	}
	var input organization.InviteInput
	if !decodeJSON(w, r, &input) || !validEmail(input.Email) || !assignableOrganizationRoles[input.Role] {
		invalid(w)
		return
	}
	invitation, err := s.organizations.Invite(r.Context(), claims.UserID, input)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, invitation)
}

func (s *Server) updateOrganizationMember(w http.ResponseWriter, r *http.Request) {
	claims, ok := s.requireAuth(w, r)
	if !ok {
		return
	}
	membershipID := chi.URLParam(r, "membershipID")
	var input organization.UpdateMemberInput
	if !validUUID(membershipID) || !decodeJSON(w, r, &input) || !validText(input.ExpectedUpdatedAt, 1, 64) ||
		(input.Role != nil && !assignableOrganizationRoles[*input.Role]) {
		invalid(w)
		return
	}
	member, err := s.organizations.UpdateMember(r.Context(), claims.UserID, membershipID, input)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, member)
}

func (s *Server) setOrganizationMemberStatus(w http.ResponseWriter, r *http.Request) {
	claims, ok := s.requireAuth(w, r)
	if !ok {
		return
	}
	membershipID := chi.URLParam(r, "membershipID")
	var input organization.MemberStatusInput
	if !validUUID(membershipID) || !decodeJSON(w, r, &input) || !validText(input.ExpectedUpdatedAt, 1, 64) ||
		(input.Status != "active" && input.Status != "suspended") {
		invalid(w)
		return
	}
	member, err := s.organizations.SetMemberStatus(r.Context(), claims.UserID, membershipID, input)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, member)
}

func (s *Server) removeOrganizationMember(w http.ResponseWriter, r *http.Request) {
	claims, ok := s.requireAuth(w, r)
	if !ok {
		return
	}
	membershipID := chi.URLParam(r, "membershipID")
	var input organization.RemoveMemberInput
	if !validUUID(membershipID) || !decodeJSON(w, r, &input) || !validText(input.ExpectedUpdatedAt, 1, 64) {
		invalid(w)
		return
	}
	if err := s.organizations.RemoveMember(r.Context(), claims.UserID, membershipID, input.ExpectedUpdatedAt); err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"removed": true})
}

func (s *Server) revokeOrganizationInvitation(w http.ResponseWriter, r *http.Request) {
	claims, ok := s.requireAuth(w, r)
	if !ok {
		return
	}
	invitationID := chi.URLParam(r, "invitationID")
	if !validUUID(invitationID) {
		invalid(w)
		return
	}
	if err := s.organizations.RevokeInvitation(r.Context(), claims.UserID, invitationID); err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"revoked": true})
}
