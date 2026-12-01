package api

type User struct {
	ID              string  `json:"id"`
	Email           string  `json:"email"`
	DisplayName     string  `json:"displayName"`
	Status          string  `json:"status"`
	EmailVerifiedAt *string `json:"emailVerifiedAt,omitempty"`
	CreatedAt       string  `json:"createdAt"`
	UpdatedAt       string  `json:"updatedAt"`
}

type PersonalWorkspace struct {
	ID          string `json:"id"`
	OwnerUserID string `json:"ownerUserId"`
	CreatedAt   string `json:"createdAt"`
}

type AuthSessionInfo struct {
	User            User              `json:"user"`
	Workspace       PersonalWorkspace `json:"workspace"`
	DeviceID        string            `json:"deviceId"`
	AccessExpiresAt string            `json:"accessExpiresAt"`
}

type TokenResponse struct {
	Session      AuthSessionInfo `json:"session"`
	AccessToken  string          `json:"accessToken"`
	RefreshToken string          `json:"refreshToken"`
}

type AuthGrant struct {
	SessionID    string
	RefreshToken string
	User         User
	Workspace    PersonalWorkspace
	DeviceID     string
}

type AuthContext struct {
	UserID      string
	WorkspaceID string
	DeviceID    string
	SessionID   string
}

type ResourceCounts struct {
	Profiles      int `json:"profiles"`
	Proxies       int `json:"proxies"`
	ProfileGroups int `json:"profileGroups"`
	RpaWorkflows  int `json:"rpaWorkflows"`
}

type ConfigurationBinding struct {
	ID                  string         `json:"id"`
	UserID              string         `json:"userId"`
	WorkspaceID         string         `json:"workspaceId"`
	LocalWorkspaceID    string         `json:"localWorkspaceId"`
	DeviceID            string         `json:"deviceId"`
	IdempotencyKey      string         `json:"idempotencyKey"`
	ConfigSchemaVersion int            `json:"configSchemaVersion"`
	ManifestHash        string         `json:"manifestHash"`
	ResourceCounts      ResourceCounts `json:"resourceCounts"`
	Status              string         `json:"status"`
	CreatedAt           string         `json:"createdAt"`
	ConfirmedAt         *string        `json:"confirmedAt,omitempty"`
	UnboundAt           *string        `json:"unboundAt,omitempty"`
}

type SyncCipherEnvelope struct {
	Ciphertext    string `json:"ciphertext"`
	WrappedKey    string `json:"wrappedKey"`
	IV            string `json:"iv"`
	PayloadHash   string `json:"payloadHash"`
	KeyVersion    int    `json:"keyVersion"`
	SchemaVersion int    `json:"schemaVersion"`
}

type SyncObject struct {
	WorkspaceID  string             `json:"workspaceId"`
	ResourceType string             `json:"resourceType"`
	ResourceID   string             `json:"resourceId"`
	Revision     int64              `json:"revision"`
	ChangeSeq    *int64             `json:"changeSeq,omitempty"`
	Deleted      bool               `json:"deleted"`
	Envelope     SyncCipherEnvelope `json:"envelope"`
}

type SyncObjectInput struct {
	SyncObject
	BaseChangeSeq int64 `json:"baseChangeSeq"`
}

type DeviceState struct {
	KeyStatus           string  `json:"keyStatus"`
	KeyMode             string  `json:"keyMode"`
	LatestChangeSeq     int64   `json:"latestChangeSeq"`
	WrappedWorkspaceKey *string `json:"wrappedWorkspaceKey,omitempty"`
	RecoveryWrappedKey  *string `json:"recoveryWrappedKey,omitempty"`
	RecoveryKeyHint     *string `json:"recoveryKeyHint,omitempty"`
}
