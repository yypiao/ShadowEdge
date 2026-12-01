package httpapi

import (
	"net/http"
	"strings"

	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
	"github.com/yypiao/ShadowEdge/apps/server/internal/auth"
)

type deviceRequest struct {
	DeviceID string `json:"deviceId"`
	Name     string `json:"name"`
	Platform string `json:"platform"`
}

func validDevice(device deviceRequest) bool {
	return (device.DeviceID == "" || validUUID(device.DeviceID)) && validText(device.Name, 1, 120) &&
		(device.Platform == "windows" || device.Platform == "macos" || device.Platform == "linux")
}

func (s *Server) register(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Email       string `json:"email"`
		DisplayName string `json:"displayName"`
		Password    string `json:"password"`
	}
	if !decodeJSON(w, r, &input) {
		return
	}
	if !validEmail(input.Email) || !validText(input.DisplayName, 1, 120) || !validPassword(input.Password) {
		invalid(w)
		return
	}
	required, err := s.auth.Register(r.Context(), input.Email, input.DisplayName, input.Password)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"email": strings.ToLower(strings.TrimSpace(input.Email)), "verificationRequired": required})
}

func (s *Server) verifyEmail(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Email string `json:"email"`
		Code  string `json:"code"`
	}
	if !decodeJSON(w, r, &input) {
		return
	}
	if !validEmail(input.Email) || !sixDigits.MatchString(input.Code) {
		invalid(w)
		return
	}
	verifiedAt, err := s.auth.VerifyEmail(r.Context(), input.Email, input.Code)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"email": strings.ToLower(strings.TrimSpace(input.Email)), "verifiedAt": verifiedAt})
}

func (s *Server) resendVerification(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Email string `json:"email"`
	}
	if !decodeJSON(w, r, &input) {
		return
	}
	if !validEmail(input.Email) {
		invalid(w)
		return
	}
	if err := s.auth.ResendVerification(r.Context(), input.Email); err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"accepted": true})
}

func (s *Server) login(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Email    string        `json:"email"`
		Password string        `json:"password"`
		Device   deviceRequest `json:"device"`
	}
	if !decodeJSON(w, r, &input) {
		return
	}
	if !validEmail(input.Email) || !validPassword(input.Password) || !validDevice(input.Device) {
		invalid(w)
		return
	}
	grant, err := s.auth.Login(r.Context(), input.Email, input.Password,
		auth.DeviceInput{DeviceID: input.Device.DeviceID, Name: input.Device.Name, Platform: input.Device.Platform})
	if err != nil {
		api.WriteError(w, err)
		return
	}
	response, err := s.tokenResponse(grant)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, response)
}

func (s *Server) refresh(w http.ResponseWriter, r *http.Request) {
	var input struct {
		RefreshToken string `json:"refreshToken"`
	}
	if !decodeJSON(w, r, &input) {
		return
	}
	if len(input.RefreshToken) < 20 {
		invalid(w)
		return
	}
	grant, err := s.auth.Refresh(r.Context(), input.RefreshToken)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	response, err := s.tokenResponse(grant)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, response)
}

func (s *Server) logout(w http.ResponseWriter, r *http.Request) {
	claims, ok := s.requireAuth(w, r)
	if !ok {
		return
	}
	if err := s.auth.Logout(r.Context(), claims.SessionID); err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"loggedOut": true})
}

func (s *Server) forgotPassword(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Email string `json:"email"`
	}
	if !decodeJSON(w, r, &input) {
		return
	}
	if !validEmail(input.Email) {
		invalid(w)
		return
	}
	if err := s.auth.ForgotPassword(r.Context(), input.Email); err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"accepted": true})
}

func (s *Server) resetPassword(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Token       string `json:"token"`
		NewPassword string `json:"newPassword"`
	}
	if !decodeJSON(w, r, &input) {
		return
	}
	if len(input.Token) < 6 || !validPassword(input.NewPassword) {
		invalid(w)
		return
	}
	resetAt, err := s.auth.ResetPassword(r.Context(), input.Token, input.NewPassword)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"resetAt": resetAt})
}

func (s *Server) me(w http.ResponseWriter, r *http.Request) {
	claims, ok := s.requireAuth(w, r)
	if !ok {
		return
	}
	user, workspace, err := s.auth.Me(r.Context(), claims.UserID)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"user": user, "workspace": workspace, "deviceId": claims.DeviceID})
}
