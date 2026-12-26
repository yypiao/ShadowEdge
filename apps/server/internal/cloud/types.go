package cloud

import "encoding/json"

type OwnerScope struct {
	OwnerType string `json:"ownerType"`
	OwnerID   string `json:"ownerId"`
}

type ActorScope struct {
	Owner       OwnerScope
	UserID      string
	DisplayName string
	DeviceID    string
	DeviceName  string
	Role        string // owner | admin | leader | operator | auditor
}

type ProfileGroup struct {
	ID        string  `json:"id"`
	OwnerType string  `json:"ownerType"`
	OwnerID   string  `json:"ownerId"`
	Name      string  `json:"name"`
	Color     *string `json:"color,omitempty"`
	SortOrder int     `json:"sortOrder"`
	CreatedAt string  `json:"createdAt"`
	UpdatedAt string  `json:"updatedAt"`
}

type ProfileGroupInput struct {
	ID        string  `json:"id,omitempty"`
	Name      string  `json:"name"`
	Color     *string `json:"color,omitempty"`
	SortOrder int     `json:"sortOrder"`
}

type Proxy struct {
	ID            string          `json:"id"`
	OwnerType     string          `json:"ownerType"`
	OwnerID       string          `json:"ownerId"`
	Label         string          `json:"label"`
	Protocol      string          `json:"protocol"`
	Host          string          `json:"host"`
	Port          int             `json:"port"`
	Username      *string         `json:"username,omitempty"`
	HasSecret     bool            `json:"hasSecret"`
	Source        string          `json:"source"`
	SecretVisible bool            `json:"secretVisible"`
	ExpiresAt     *string         `json:"expiresAt,omitempty"`
	ProviderRef   *string         `json:"providerRef,omitempty"`
	Provider      string          `json:"provider"`
	ExternalRef   *string         `json:"externalRef,omitempty"`
	Tags          []string        `json:"tags"`
	LastHealth    json.RawMessage `json:"lastHealth,omitempty"`
	LastCheckedAt *string         `json:"lastCheckedAt,omitempty"`
	CreatedAt     string          `json:"createdAt"`
	UpdatedAt     string          `json:"updatedAt"`
}

type ProxyInput struct {
	ID            string   `json:"id,omitempty"`
	Label         string   `json:"label"`
	Protocol      string   `json:"protocol"`
	Host          string   `json:"host"`
	Port          int      `json:"port"`
	Username      *string  `json:"username,omitempty"`
	Password      *string  `json:"password,omitempty"`
	Provider        string   `json:"provider,omitempty"`
	ExternalRef     *string  `json:"externalRef,omitempty"`
	ClashNodeConfig *string  `json:"clashNodeConfig,omitempty"`
	Tags            []string `json:"tags,omitempty"`
	Source        string   `json:"source,omitempty"`
	SecretVisible *bool    `json:"secretVisible,omitempty"`
	ExpiresAt     *string  `json:"expiresAt,omitempty"`
	ProviderRef   *string  `json:"providerRef,omitempty"`
}

type ProfileLease struct {
	ProfileID         string `json:"profileId"`
	OwnerType         string `json:"ownerType"`
	OwnerID           string `json:"ownerId"`
	HolderUserID      string `json:"holderUserId"`
	HolderDisplayName string `json:"holderDisplayName"`
	HolderDeviceID    string `json:"holderDeviceId"`
	HolderDeviceName  string `json:"holderDeviceName"`
	ProfileRevision   int64  `json:"profileRevision"`
	AcquiredAt        string `json:"acquiredAt"`
	HeartbeatAt       string `json:"heartbeatAt"`
	ExpiresAt         string `json:"expiresAt"`
	Status            string `json:"status"`
}

type Profile struct {
	ID                     string          `json:"id"`
	OwnerType              string          `json:"ownerType"`
	OwnerID                string          `json:"ownerId"`
	GroupID                *string         `json:"groupId,omitempty"`
	Name                   string          `json:"name"`
	Notes                  *string         `json:"notes,omitempty"`
	PlatformTag            *string         `json:"platformTag,omitempty"`
	PlatformSiteID         *string         `json:"platformSiteId,omitempty"`
	Tags                   []string        `json:"tags"`
	Favorite               bool            `json:"favorite"`
	DisplayOrder           int             `json:"displayOrder"`
	Kernel                 string          `json:"kernel"`
	KernelVersion          *string         `json:"kernelVersion,omitempty"`
	Fingerprint            json.RawMessage `json:"fingerprint"`
	Appearance             json.RawMessage `json:"appearance,omitempty"`
	StartupUrls            []string        `json:"startupUrls"`
	ProxyID                *string         `json:"proxyId,omitempty"`
	ProxyUpstreamIDs       []string        `json:"proxyUpstreamIds"`
	BackupProxyID          *string         `json:"backupProxyId,omitempty"`
	BackupProxyUpstreamIDs []string        `json:"backupProxyUpstreamIds"`
	ProxyFailover          json.RawMessage `json:"proxyFailover,omitempty"`
	ProxyResourceRoutes    json.RawMessage `json:"proxyResourceRoutes"`
	Revision               int64           `json:"revision"`
	BillingStatus          string          `json:"billingStatus"`
	Lease                  *ProfileLease   `json:"lease,omitempty"`
	LatestStateGeneration  int64           `json:"latestStateGeneration,omitempty"`
	LastUsedAt             *string         `json:"lastUsedAt,omitempty"`
	DeletedAt              *string         `json:"deletedAt,omitempty"`
	CreatedAt              string          `json:"createdAt"`
	UpdatedAt              string          `json:"updatedAt"`
}

type ProfileCreateInput struct {
	ID                     string          `json:"id,omitempty"`
	Name                   string          `json:"name"`
	GroupID                *string         `json:"groupId,omitempty"`
	Notes                  *string         `json:"notes,omitempty"`
	PlatformTag            *string         `json:"platformTag,omitempty"`
	PlatformSiteID         *string         `json:"platformSiteId,omitempty"`
	Tags                   []string        `json:"tags,omitempty"`
	Favorite               bool            `json:"favorite"`
	Kernel                 string          `json:"kernel,omitempty"`
	KernelVersion          *string         `json:"kernelVersion,omitempty"`
	Fingerprint            json.RawMessage `json:"fingerprint"`
	Appearance             json.RawMessage `json:"appearance,omitempty"`
	StartupUrls            []string        `json:"startupUrls,omitempty"`
	ProxyID                *string         `json:"proxyId,omitempty"`
	ProxyUpstreamIDs       []string        `json:"proxyUpstreamIds,omitempty"`
	BackupProxyID          *string         `json:"backupProxyId,omitempty"`
	BackupProxyUpstreamIDs []string        `json:"backupProxyUpstreamIds,omitempty"`
	ProxyFailover          json.RawMessage `json:"proxyFailover,omitempty"`
	ProxyResourceRoutes    json.RawMessage `json:"proxyResourceRoutes,omitempty"`
}

type ProfilePatchInput struct {
	Name                   *string         `json:"name,omitempty"`
	GroupID                *string         `json:"groupId,omitempty"`
	ClearGroupID           bool            `json:"clearGroupId,omitempty"`
	Notes                  *string         `json:"notes,omitempty"`
	PlatformTag            *string         `json:"platformTag,omitempty"`
	PlatformSiteID         *string         `json:"platformSiteId,omitempty"`
	Tags                   *[]string       `json:"tags,omitempty"`
	Favorite               *bool           `json:"favorite,omitempty"`
	DisplayOrder           *int            `json:"displayOrder,omitempty"`
	KernelVersion          *string         `json:"kernelVersion,omitempty"`
	Fingerprint            json.RawMessage `json:"fingerprint,omitempty"`
	Appearance             json.RawMessage `json:"appearance,omitempty"`
	StartupUrls            *[]string       `json:"startupUrls,omitempty"`
	ProxyID                *string         `json:"proxyId,omitempty"`
	ClearProxyID           bool            `json:"clearProxyId,omitempty"`
	ProxyUpstreamIDs       *[]string       `json:"proxyUpstreamIds,omitempty"`
	BackupProxyID          *string         `json:"backupProxyId,omitempty"`
	ClearBackupProxyID     bool            `json:"clearBackupProxyId,omitempty"`
	BackupProxyUpstreamIDs *[]string       `json:"backupProxyUpstreamIds,omitempty"`
	ProxyFailover          json.RawMessage `json:"proxyFailover,omitempty"`
	ProxyResourceRoutes    json.RawMessage `json:"proxyResourceRoutes,omitempty"`
}

type Account struct {
	ID               string  `json:"id"`
	OwnerType        string  `json:"ownerType"`
	OwnerID          string  `json:"ownerId"`
	ProfileID        string  `json:"profileId"`
	Label            string  `json:"label"`
	SiteOrigin       string  `json:"siteOrigin"`
	UsernameMasked   string  `json:"usernameMasked"`
	HasPassword      bool    `json:"hasPassword"`
	HasTotp          bool    `json:"hasTotp"`
	HasPasskey       bool    `json:"hasPasskey"`
	LastAutofilledAt *string `json:"lastAutofilledAt,omitempty"`
	CreatedAt        string  `json:"createdAt"`
	UpdatedAt        string  `json:"updatedAt"`
}

type AccountInput struct {
	ID         string  `json:"id,omitempty"`
	ProfileID  string  `json:"profileId"`
	Label      string  `json:"label"`
	SiteOrigin string  `json:"siteOrigin"`
	Username   string  `json:"username"`
	Password   *string `json:"password,omitempty"`
	TotpSecret *string `json:"totpSecret,omitempty"`
}

type accountSecretBlob struct {
	Username   string `json:"username"`
	Password   string `json:"password,omitempty"`
	TotpSecret string `json:"totpSecret,omitempty"`
}

type RpaWorkflow struct {
	ID          string          `json:"id"`
	OwnerType   string          `json:"ownerType"`
	OwnerID     string          `json:"ownerId"`
	Name        string          `json:"name"`
	Description *string         `json:"description,omitempty"`
	Version     int             `json:"version"`
	Definition  json.RawMessage `json:"definition"`
	CreatedAt   string          `json:"createdAt"`
	UpdatedAt   string          `json:"updatedAt"`
}

type RpaWorkflowInput struct {
	ID          string          `json:"id,omitempty"`
	Name        string          `json:"name"`
	Description *string         `json:"description,omitempty"`
	Definition  json.RawMessage `json:"definition"`
}

type AuditEvent struct {
	ID               string          `json:"id"`
	OwnerType        string          `json:"ownerType"`
	OwnerID          string          `json:"ownerId"`
	ActorUserID      *string         `json:"actorUserId,omitempty"`
	ActorDisplayName string          `json:"actorDisplayName"`
	Action           string          `json:"action"`
	TargetType       string          `json:"targetType"`
	TargetID         *string         `json:"targetId,omitempty"`
	Detail           string          `json:"detail"`
	Metadata         json.RawMessage `json:"metadata,omitempty"`
	PrevHash         string          `json:"prevHash"`
	EventHash        string          `json:"eventHash"`
	CreatedAt        string          `json:"createdAt"`
}

type LaunchTicketResult struct {
	ProfileID    string `json:"profileId"`
	LaunchTicket string `json:"launchTicket"`
	ExpiresAt    string `json:"expiresAt"`
}

type ResolvedLaunchProxy struct {
	ID          string  `json:"id"`
	Label       string  `json:"label"`
	Protocol    string  `json:"protocol"`
	Host        string  `json:"host"`
	Port        int     `json:"port"`
	Username    *string `json:"username,omitempty"`
	Password    *string `json:"password,omitempty"`
	Provider        string  `json:"provider"`
	ExternalRef     *string `json:"externalRef,omitempty"`
	ClashNodeConfig *string `json:"clashNodeConfig,omitempty"`
	Source          string  `json:"source"`
}

type LaunchBundle struct {
	Profile               Profile                        `json:"profile"`
	ResolvedProxies       map[string]ResolvedLaunchProxy `json:"resolvedProxies"`
	LeaseToken            string                         `json:"leaseToken"`
	LeaseExpiresAt        string                         `json:"leaseExpiresAt"`
	LatestStateGeneration int64                          `json:"latestStateGeneration"`
}

type LeaseHeartbeatResult struct {
	ProfileID      string `json:"profileId"`
	Status         string `json:"status"`
	ExpiresAt      string `json:"expiresAt"`
	ConfigOutdated bool   `json:"configOutdated"`
	LatestRevision int64  `json:"latestRevision"`
}

type AutofillTicketResult struct {
	AccountID      string `json:"accountId"`
	ProfileID      string `json:"profileId"`
	AutofillTicket string `json:"autofillTicket"`
	ExpiresAt      string `json:"expiresAt"`
}

type AutofillPayload struct {
	AccountID  string `json:"accountId"`
	ProfileID  string `json:"profileId"`
	SiteOrigin string `json:"siteOrigin"`
	Username   string `json:"username"`
	Password   string `json:"password,omitempty"`
	TotpSecret string `json:"totpSecret,omitempty"`
}

type ProbeTicketResult struct {
	ProxyID     string `json:"proxyId"`
	ProbeTicket string `json:"probeTicket"`
	ExpiresAt   string `json:"expiresAt"`
}

type ProfileHealthCheckTicketResult struct {
	ProfileID   string `json:"profileId"`
	CheckTicket string `json:"checkTicket"`
	ExpiresAt   string `json:"expiresAt"`
}

type ProfileHealthCheckBundle struct {
	Profile         Profile                        `json:"profile"`
	ResolvedProxies map[string]ResolvedLaunchProxy `json:"resolvedProxies"`
	ProxyErrors     map[string]string              `json:"proxyErrors,omitempty"`
}

type ImportLocalInput struct {
	Groups   []ProfileGroupInput  `json:"groups"`
	Proxies  []ProxyInput         `json:"proxies"`
	Profiles []ProfileCreateInput `json:"profiles"`
	Accounts []AccountInput       `json:"accounts"`
}

type ImportLocalResult struct {
	ImportedGroups   int    `json:"importedGroups"`
	ImportedProxies  int    `json:"importedProxies"`
	ImportedProfiles int    `json:"importedProfiles"`
	ImportedAccounts int    `json:"importedAccounts"`
	MigratedAt       string `json:"migratedAt"`
}
