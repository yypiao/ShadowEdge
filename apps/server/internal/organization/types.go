package organization

// ProfileScope 是成员在组织内的环境数据范围。
// all 包含未分组；groups 只有 includeUngrouped=true 时才包含未分组。
type ProfileScope struct {
	Mode             string   `json:"mode"`
	GroupIDs         []string `json:"groupIds,omitempty"`
	IncludeUngrouped *bool    `json:"includeUngrouped,omitempty"`
}

type Organization struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	CreatedAt string `json:"createdAt"`
	UpdatedAt string `json:"updatedAt"`
}

type Membership struct {
	ID     string `json:"id"`
	OrgID  string `json:"orgId"`
	UserID string `json:"userId"`
	Role   string `json:"role"`
	// 当前 MVP 不接受成员级权限覆盖；保留空数组以符合 Core 契约。
	TeamIDs      []string     `json:"teamIds"`
	ProfileScope ProfileScope `json:"profileScope"`
	Status       string       `json:"status"`
	JoinedAt     *string      `json:"joinedAt,omitempty"`
	CreatedAt    string       `json:"createdAt"`
	UpdatedAt    string       `json:"updatedAt"`
}

type MemberView struct {
	Membership  Membership `json:"membership"`
	Email       string     `json:"email"`
	DisplayName string     `json:"displayName"`
	LastSeenAt  *string    `json:"lastSeenAt,omitempty"`
}

type Invitation struct {
	ID           string       `json:"id"`
	OrgID        string       `json:"orgId"`
	Email        string       `json:"email"`
	DisplayName  *string      `json:"displayName,omitempty"`
	Role         string       `json:"role"`
	ProfileScope ProfileScope `json:"profileScope"`
	Status       string       `json:"status"`
	InvitedBy    string       `json:"invitedBy"`
	CreatedAt    string       `json:"createdAt"`
	ExpiresAt    string       `json:"expiresAt"`
	AcceptedAt   *string      `json:"acceptedAt,omitempty"`
	RevokedAt    *string      `json:"revokedAt,omitempty"`
}

type PendingInvitation struct {
	Invitation
	OrganizationName string `json:"organizationName"`
}

type CurrentContext struct {
	Organization Organization `json:"organization"`
	Membership   Membership   `json:"membership"`
	MemberCount  int          `json:"memberCount"`
}

type CurrentResult struct {
	Status  string          `json:"status"`
	Context *CurrentContext `json:"context,omitempty"`
}

type Directory struct {
	Members     []MemberView `json:"members"`
	Invitations []Invitation `json:"invitations"`
}

type InviteInput struct {
	Email        string       `json:"email"`
	DisplayName  *string      `json:"displayName"`
	Role         string       `json:"role"`
	ProfileScope ProfileScope `json:"profileScope"`
}

type UpdateMemberInput struct {
	Role              *string       `json:"role"`
	ProfileScope      *ProfileScope `json:"profileScope"`
	ExpectedUpdatedAt string        `json:"expectedUpdatedAt"`
}

type MemberStatusInput struct {
	Status            string `json:"status"`
	ExpectedUpdatedAt string `json:"expectedUpdatedAt"`
}

type RemoveMemberInput struct {
	ExpectedUpdatedAt string `json:"expectedUpdatedAt"`
}

type actor struct {
	org        Organization
	membership Membership
}
