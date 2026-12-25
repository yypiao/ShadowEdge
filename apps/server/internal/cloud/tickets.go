package cloud

import (
	"crypto/rand"
	"encoding/base64"
	"sync"
	"time"

	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
)

type ticketKind string

const (
	ticketLaunch       ticketKind = "launch"
	ticketAutofill     ticketKind = "autofill"
	ticketProbe        ticketKind = "probe"
	ticketProfileCheck ticketKind = "profile_check"
)

type ticketEntry struct {
	Kind       ticketKind
	Owner      OwnerScope
	UserID     string
	DeviceID   string
	ResourceID string
	ProfileID  string
	ExpiresAt  time.Time
}

// ticketStore 管理 30 秒单次有效票据，确保 Web 层不接触代理密码或账号明文。
type ticketStore struct {
	mu      sync.Mutex
	entries map[string]ticketEntry
}

func newTicketStore() *ticketStore {
	return &ticketStore{entries: make(map[string]ticketEntry)}
}

func (s *ticketStore) issue(entry ticketEntry, ttl time.Duration) (string, time.Time, error) {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", time.Time{}, err
	}
	token := base64.RawURLEncoding.EncodeToString(buf)
	expiresAt := time.Now().UTC().Add(ttl)
	entry.ExpiresAt = expiresAt

	s.mu.Lock()
	now := time.Now().UTC()
	if len(s.entries) > 2048 {
		for k, v := range s.entries {
			if now.After(v.ExpiresAt) {
				delete(s.entries, k)
			}
		}
	}
	s.entries[token] = entry
	s.mu.Unlock()
	return token, expiresAt, nil
}

func (s *ticketStore) consume(token string, expectedKind ticketKind, userID string) (ticketEntry, error) {
	if token == "" {
		return ticketEntry{}, api.NewError("E_TICKET_INVALID", "操作票据无效")
	}
	s.mu.Lock()
	entry, ok := s.entries[token]
	if ok {
		delete(s.entries, token)
	}
	s.mu.Unlock()
	if !ok || entry.Kind != expectedKind || entry.UserID != userID {
		return ticketEntry{}, api.NewError("E_TICKET_INVALID", "操作票据无效或已被使用")
	}
	if time.Now().UTC().After(entry.ExpiresAt) {
		return ticketEntry{}, api.NewError("E_TICKET_EXPIRED", "操作票据已过期，请重新发起")
	}
	return entry, nil
}
