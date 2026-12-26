package httpapi

import (
	"net/http"
	"strconv"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
	"github.com/yypiao/ShadowEdge/apps/server/internal/publish"
)

type publishCaller struct {
	UserID        string
	WorkspaceID   string
	DeviceID      string
	SourceProduct string
}

func (s *Server) registerPublishRoutes(router chi.Router) {
	router.Route("/v1/publish-tasks", func(r chi.Router) {
		r.Post("/", s.createPublishTask)
		r.Get("/", s.listPublishTasks)
		r.Post("/claim", s.claimNextPublishTask)
		r.Get("/{taskID}", s.getPublishTask)
		r.Post("/{taskID}/status", s.updatePublishTaskStatus)
		r.Post("/{taskID}/cancel", s.cancelPublishTask)
	})
}

// requirePublishCaller accepts either an Eco Platform M2M token (from Lankun/Shopro-AI)
// or a normal authenticated ShadowEdge user/device token.
func (s *Server) requirePublishCaller(w http.ResponseWriter, r *http.Request) (publishCaller, bool) {
	header := r.Header.Get("Authorization")
	if strings.HasPrefix(header, "Bearer ") && s.ecoClient != nil {
		raw := strings.TrimPrefix(header, "Bearer ")
		if m2m, err := s.ecoClient.VerifyM2MToken(r.Context(), raw); err == nil {
			return publishCaller{
				UserID:        m2m.Subject,
				WorkspaceID:   m2m.WorkspaceID,
				SourceProduct: m2m.ActorProduct,
			}, true
		}
	}
	authCtx, ok := s.requireAuth(w, r)
	if !ok {
		return publishCaller{}, false
	}
	return publishCaller{
		UserID:        authCtx.UserID,
		WorkspaceID:   authCtx.WorkspaceID,
		DeviceID:      authCtx.DeviceID,
		SourceProduct: "shadowedge",
	}, true
}

func (s *Server) createPublishTask(w http.ResponseWriter, r *http.Request) {
	caller, ok := s.requirePublishCaller(w, r)
	if !ok {
		return
	}
	var in publish.CreateInput
	if !decodeJSON(w, r, &in) {
		return
	}
	in.WorkspaceID = caller.WorkspaceID
	in.CreatedBy = caller.UserID
	if in.SourceProduct == "" || caller.SourceProduct != "shadowedge" {
		in.SourceProduct = caller.SourceProduct
	}
	task, err := s.publish.CreateTask(r.Context(), in)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, task)
}

func (s *Server) listPublishTasks(w http.ResponseWriter, r *http.Request) {
	caller, ok := s.requirePublishCaller(w, r)
	if !ok {
		return
	}
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	tasks, err := s.publish.ListTasks(r.Context(), caller.WorkspaceID, r.URL.Query().Get("status"), limit)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"tasks": tasks})
}

func (s *Server) getPublishTask(w http.ResponseWriter, r *http.Request) {
	caller, ok := s.requirePublishCaller(w, r)
	if !ok {
		return
	}
	task, err := s.publish.GetTask(r.Context(), caller.WorkspaceID, chi.URLParam(r, "taskID"))
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, task)
}

func (s *Server) claimNextPublishTask(w http.ResponseWriter, r *http.Request) {
	authCtx, ok := s.requireAuth(w, r)
	if !ok {
		return
	}
	deviceID := authCtx.DeviceID
	if deviceID == "" {
		deviceID = strings.TrimSpace(r.Header.Get("X-Device-ID"))
	}
	if deviceID == "" {
		api.WriteError(w, api.NewError("E_VALIDATION", "缺少设备标识 deviceId"))
		return
	}
	task, err := s.publish.ClaimNextTask(r.Context(), authCtx.WorkspaceID, deviceID)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	if task == nil {
		writeJSON(w, http.StatusOK, map[string]any{"task": nil})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"task": task})
}

func (s *Server) updatePublishTaskStatus(w http.ResponseWriter, r *http.Request) {
	authCtx, ok := s.requireAuth(w, r)
	if !ok {
		return
	}
	var in publish.StatusUpdateInput
	if !decodeJSON(w, r, &in) {
		return
	}
	task, err := s.publish.UpdateStatus(r.Context(), authCtx.WorkspaceID, chi.URLParam(r, "taskID"), in)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, task)
}

func (s *Server) cancelPublishTask(w http.ResponseWriter, r *http.Request) {
	caller, ok := s.requirePublishCaller(w, r)
	if !ok {
		return
	}
	task, err := s.publish.CancelTask(r.Context(), caller.WorkspaceID, chi.URLParam(r, "taskID"))
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, task)
}
