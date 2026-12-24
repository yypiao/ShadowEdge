package httpapi

import (
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/golang-jwt/jwt/v5"
	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
	"github.com/yypiao/ShadowEdge/apps/server/internal/auth"
	"github.com/yypiao/ShadowEdge/apps/server/internal/cloud"
	"github.com/yypiao/ShadowEdge/apps/server/internal/config"
	"github.com/yypiao/ShadowEdge/apps/server/internal/ecoauth"
	"github.com/yypiao/ShadowEdge/apps/server/internal/organization"
	"github.com/yypiao/ShadowEdge/apps/server/internal/publish"
	syncservice "github.com/yypiao/ShadowEdge/apps/server/internal/sync"
)

type Server struct {
	config        config.Config
	auth          *auth.Service
	sync          *syncservice.Service
	organizations *organization.Service
	kernels       kernelReleaseAPI
	cloud         *cloud.Service
	ecoClient     *ecoauth.Client
	publish       *publish.Service
}

func (s *Server) WithCloudService(cloudService *cloud.Service) *Server {
	s.cloud = cloudService
	return s
}

func (s *Server) WithEcoClient(client *ecoauth.Client) *Server {
	s.ecoClient = client
	return s
}

func (s *Server) WithPublishService(publishService *publish.Service) *Server {
	s.publish = publishService
	return s
}

func NewServer(cfg config.Config, authService *auth.Service, syncService *syncservice.Service,
	organizationService *organization.Service, kernelServices ...kernelReleaseAPI) *Server {
	var kernels kernelReleaseAPI
	if len(kernelServices) > 0 {
		kernels = kernelServices[0]
	}
	return &Server{config: cfg, auth: authService, sync: syncService, organizations: organizationService, kernels: kernels}
}

func (s *Server) Handler() http.Handler {
	router := chi.NewRouter()
	limiter := newRateLimiter()
	router.Use(s.baseMiddleware)
	router.Use(limiter.middleware("global", 300))
	router.Get("/healthz", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok", "ts": time.Now().UTC().Format(time.RFC3339Nano)})
	})
	router.Route("/v1/auth", func(r chi.Router) {
		r.With(limiter.middleware("register", 5)).Post("/register", s.register)
		r.With(limiter.middleware("verify-email", 10)).Post("/verify-email", s.verifyEmail)
		r.With(limiter.middleware("resend", 5)).Post("/resend-verification", s.resendVerification)
		r.With(limiter.middleware("login", 10)).Post("/login", s.login)
		r.With(limiter.middleware("refresh", 30)).Post("/refresh", s.refresh)
		r.Post("/logout", s.logout)
		r.With(limiter.middleware("forgot", 5)).Post("/password/forgot", s.forgotPassword)
		r.With(limiter.middleware("reset", 10)).Post("/password/reset", s.resetPassword)
		r.Get("/me", s.me)
	})
	router.Route("/v1/organizations", func(r chi.Router) {
		r.Post("/", s.createOrganization)
		r.Get("/current", s.currentOrganization)
		r.Get("/invitations", s.pendingOrganizationInvitations)
		r.Post("/invitations/{invitationID}/accept", s.acceptOrganizationInvitation)
		r.Get("/current/members", s.organizationDirectory)
		r.Post("/current/invitations", s.inviteOrganizationMember)
		r.Patch("/current/members/{membershipID}", s.updateOrganizationMember)
		r.Post("/current/members/{membershipID}/status", s.setOrganizationMemberStatus)
		r.Delete("/current/members/{membershipID}", s.removeOrganizationMember)
		r.Delete("/current/invitations/{invitationID}", s.revokeOrganizationInvitation)
	})
	router.Route("/v1/personal-sync", func(r chi.Router) {
		r.Post("/bindings", s.createBinding)
		r.Post("/bindings/{bindingID}/confirm", s.confirmBinding)
		r.Get("/bindings/{bindingID}", s.getBinding)
		r.Delete("/bindings/{bindingID}", s.unbind)
		r.Get("/state", s.deviceState)
		r.Put("/devices/current", s.registerDevice)
		r.Post("/snapshots", s.createSnapshot)
		r.Post("/snapshots/{snapshotID}/commit", s.commitSnapshot)
		r.Post("/changes", s.pushChanges)
		r.Get("/changes", s.pullChanges)
		r.Put("/profile-states", s.putProfileState)
		r.Get("/profile-states", s.listProfileStates)
	})
	router.Route("/v1/kernel/releases", func(r chi.Router) {
		r.Get("/latest", s.latestKernelRelease)
		r.Get("/{version}", s.exactKernelRelease)
	})
	router.Route("/v1/admin/kernel/releases", func(r chi.Router) {
		r.Post("/", s.publishKernelRelease)
		r.Post("/{version}/status", s.updateKernelReleaseStatus)
	})
	if s.cloud != nil {
		s.registerCloudRoutes(router)
	}
	if s.publish != nil {
		s.registerPublishRoutes(router)
	}
	return router
}

func (s *Server) tokenResponse(grant api.AuthGrant) (api.TokenResponse, error) {
	now := time.Now()
	expiresAt := now.Add(time.Duration(s.config.AccessTokenSeconds) * time.Second)
	claims := authClaims{SessionID: grant.SessionID, WorkspaceID: grant.Workspace.ID, DeviceID: grant.DeviceID,
		RegisteredClaims: jwt.RegisteredClaims{Subject: grant.User.ID, IssuedAt: jwt.NewNumericDate(now), ExpiresAt: jwt.NewNumericDate(expiresAt)}}
	accessToken, err := jwt.NewWithClaims(jwt.SigningMethodHS256, claims).SignedString([]byte(s.config.JWTSecret))
	if err != nil {
		return api.TokenResponse{}, err
	}
	return api.TokenResponse{Session: api.AuthSessionInfo{User: grant.User, Workspace: grant.Workspace,
		DeviceID: grant.DeviceID, AccessExpiresAt: expiresAt.UTC().Format("2006-01-02T15:04:05.000Z")},
		AccessToken: accessToken, RefreshToken: grant.RefreshToken}, nil
}
