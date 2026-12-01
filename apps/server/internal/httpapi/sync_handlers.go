package httpapi

import (
	"net/http"
	"strconv"

	"github.com/go-chi/chi/v5"
	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
	syncservice "github.com/yypiao/ShadowEdge/apps/server/internal/sync"
)

func validIdempotencyKey(value string) bool { return len(value) >= 8 && len(value) <= 120 }

type syncObjectRequest struct {
	WorkspaceID  string                 `json:"workspaceId"`
	ResourceType string                 `json:"resourceType"`
	ResourceID   string                 `json:"resourceId"`
	Revision     int64                  `json:"revision"`
	ChangeSeq    *int64                 `json:"changeSeq"`
	Deleted      *bool                  `json:"deleted"`
	Envelope     api.SyncCipherEnvelope `json:"envelope"`
}

func (input syncObjectRequest) valid() bool {
	return input.Deleted != nil && validObject(input.object())
}

func (input syncObjectRequest) object() api.SyncObject {
	deleted := input.Deleted != nil && *input.Deleted
	return api.SyncObject{WorkspaceID: input.WorkspaceID, ResourceType: input.ResourceType, ResourceID: input.ResourceID,
		Revision: input.Revision, ChangeSeq: input.ChangeSeq, Deleted: deleted, Envelope: input.Envelope}
}

type syncObjectInputRequest struct {
	syncObjectRequest
	BaseChangeSeq *int64 `json:"baseChangeSeq"`
}

func (s *Server) createBinding(w http.ResponseWriter, r *http.Request) {
	claims, ok := s.requireAuth(w, r)
	if !ok {
		return
	}
	var input struct {
		LocalWorkspaceID    string              `json:"localWorkspaceId"`
		DeviceID            string              `json:"deviceId"`
		IdempotencyKey      string              `json:"idempotencyKey"`
		ConfigSchemaVersion int                 `json:"configSchemaVersion"`
		ManifestHash        string              `json:"manifestHash"`
		ResourceCounts      *api.ResourceCounts `json:"resourceCounts"`
	}
	if !decodeJSON(w, r, &input) {
		return
	}
	if !validUUID(input.LocalWorkspaceID) || !validUUID(input.DeviceID) || !validIdempotencyKey(input.IdempotencyKey) ||
		input.ConfigSchemaVersion <= 0 || !hexSHA256.MatchString(input.ManifestHash) || input.ResourceCounts == nil || !validCounts(*input.ResourceCounts) {
		invalid(w)
		return
	}
	result, err := s.sync.CreateBinding(r.Context(), claims, syncservice.BindingInput{LocalWorkspaceID: input.LocalWorkspaceID,
		DeviceID: input.DeviceID, IdempotencyKey: input.IdempotencyKey, ConfigSchemaVersion: input.ConfigSchemaVersion,
		ManifestHash: input.ManifestHash, ResourceCounts: *input.ResourceCounts})
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, result)
}

func (s *Server) confirmBinding(w http.ResponseWriter, r *http.Request) {
	claims, ok := s.requireAuth(w, r)
	if !ok {
		return
	}
	bindingID := chi.URLParam(r, "bindingID")
	var input struct {
		ManifestHash string `json:"manifestHash"`
	}
	if !decodeJSON(w, r, &input) {
		return
	}
	if !validUUID(bindingID) || !hexSHA256.MatchString(input.ManifestHash) {
		invalid(w)
		return
	}
	result, err := s.sync.ConfirmBinding(r.Context(), claims, bindingID, input.ManifestHash)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, result)
}

func (s *Server) getBinding(w http.ResponseWriter, r *http.Request) {
	claims, ok := s.requireAuth(w, r)
	if !ok {
		return
	}
	bindingID := chi.URLParam(r, "bindingID")
	if !validUUID(bindingID) {
		invalid(w)
		return
	}
	result, err := s.sync.GetBinding(r.Context(), claims, bindingID)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, result)
}

func (s *Server) unbind(w http.ResponseWriter, r *http.Request) {
	claims, ok := s.requireAuth(w, r)
	if !ok {
		return
	}
	bindingID := chi.URLParam(r, "bindingID")
	if !validUUID(bindingID) {
		invalid(w)
		return
	}
	if err := s.sync.Unbind(r.Context(), claims, bindingID); err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"unbound": true})
}

func (s *Server) deviceState(w http.ResponseWriter, r *http.Request) {
	claims, ok := s.requireAuth(w, r)
	if !ok {
		return
	}
	result, err := s.sync.DeviceState(r.Context(), claims)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, result)
}

func (s *Server) registerDevice(w http.ResponseWriter, r *http.Request) {
	claims, ok := s.requireAuth(w, r)
	if !ok {
		return
	}
	var input struct {
		PublicKey           string `json:"publicKey"`
		WrappedWorkspaceKey string `json:"wrappedWorkspaceKey"`
		RecoveryWrappedKey  string `json:"recoveryWrappedKey"`
		RecoveryKeyHint     string `json:"recoveryKeyHint"`
	}
	if !decodeJSON(w, r, &input) {
		return
	}
	if !validText(input.PublicKey, 20, 8192) ||
		(input.WrappedWorkspaceKey != "" && !validText(input.WrappedWorkspaceKey, 20, 8192)) ||
		(input.RecoveryWrappedKey != "" && !validText(input.RecoveryWrappedKey, 20, 8192)) || len(input.RecoveryKeyHint) > 24 {
		invalid(w)
		return
	}
	result, err := s.sync.RegisterDevice(r.Context(), claims, syncservice.DeviceInput{PublicKey: input.PublicKey,
		WrappedWorkspaceKey: input.WrappedWorkspaceKey, RecoveryWrappedKey: input.RecoveryWrappedKey, RecoveryKeyHint: input.RecoveryKeyHint})
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, result)
}

func (s *Server) createSnapshot(w http.ResponseWriter, r *http.Request) {
	claims, ok := s.requireAuth(w, r)
	if !ok {
		return
	}
	var input struct {
		IdempotencyKey        string              `json:"idempotencyKey"`
		ExpectedBaseChangeSeq *int64              `json:"expectedBaseChangeSeq"`
		ManifestHash          string              `json:"manifestHash"`
		Objects               []syncObjectRequest `json:"objects"`
	}
	if !decodeJSON(w, r, &input) {
		return
	}
	if !validIdempotencyKey(input.IdempotencyKey) || input.ExpectedBaseChangeSeq == nil || *input.ExpectedBaseChangeSeq < 0 ||
		!hexSHA256.MatchString(input.ManifestHash) || input.Objects == nil || len(input.Objects) > 2000 {
		invalid(w)
		return
	}
	objects := make([]api.SyncObject, 0, len(input.Objects))
	for _, object := range input.Objects {
		if !object.valid() {
			invalid(w)
			return
		}
		objects = append(objects, object.object())
	}
	result, err := s.sync.CreateSnapshot(r.Context(), claims, syncservice.SnapshotInput{IdempotencyKey: input.IdempotencyKey,
		ExpectedBaseChangeSeq: *input.ExpectedBaseChangeSeq, ManifestHash: input.ManifestHash, Objects: objects})
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, result)
}

func (s *Server) commitSnapshot(w http.ResponseWriter, r *http.Request) {
	claims, ok := s.requireAuth(w, r)
	if !ok {
		return
	}
	snapshotID := chi.URLParam(r, "snapshotID")
	var input struct {
		ManifestHash string `json:"manifestHash"`
	}
	if !decodeJSON(w, r, &input) {
		return
	}
	if !validUUID(snapshotID) || !hexSHA256.MatchString(input.ManifestHash) {
		invalid(w)
		return
	}
	result, err := s.sync.CommitSnapshot(r.Context(), claims, snapshotID, input.ManifestHash)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, result)
}

func (s *Server) pushChanges(w http.ResponseWriter, r *http.Request) {
	claims, ok := s.requireAuth(w, r)
	if !ok {
		return
	}
	var input struct {
		BaseChangeSeq *int64                   `json:"baseChangeSeq"`
		Objects       []syncObjectInputRequest `json:"objects"`
	}
	if !decodeJSON(w, r, &input) {
		return
	}
	if input.BaseChangeSeq == nil || *input.BaseChangeSeq < 0 || len(input.Objects) < 1 || len(input.Objects) > 500 {
		invalid(w)
		return
	}
	objects := make([]api.SyncObjectInput, 0, len(input.Objects))
	for _, object := range input.Objects {
		if !object.valid() || object.BaseChangeSeq == nil || *object.BaseChangeSeq < 0 {
			invalid(w)
			return
		}
		objects = append(objects, api.SyncObjectInput{SyncObject: object.object(), BaseChangeSeq: *object.BaseChangeSeq})
	}
	result, err := s.sync.Push(r.Context(), claims, syncservice.PushInput{BaseChangeSeq: *input.BaseChangeSeq, Objects: objects})
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, result)
}

func (s *Server) pullChanges(w http.ResponseWriter, r *http.Request) {
	claims, ok := s.requireAuth(w, r)
	if !ok {
		return
	}
	after, limit := int64(0), 200
	var err error
	if value := r.URL.Query().Get("after"); value != "" {
		after, err = strconv.ParseInt(value, 10, 64)
		if err != nil || after < 0 {
			invalid(w)
			return
		}
	}
	if value := r.URL.Query().Get("limit"); value != "" {
		limit, err = strconv.Atoi(value)
		if err != nil || limit < 1 || limit > 500 {
			invalid(w)
			return
		}
	}
	result, err := s.sync.Pull(r.Context(), claims, after, limit)
	if err != nil {
		api.WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, result)
}
