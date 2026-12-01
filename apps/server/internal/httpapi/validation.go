package httpapi

import (
	"net/mail"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
)

var (
	hexSHA256     = regexp.MustCompile(`^[a-f0-9]{64}$`)
	sixDigits     = regexp.MustCompile(`^\d{6}$`)
	resourceTypes = map[string]bool{"profile": true, "proxy": true, "profile-group": true,
		"account-credential": true, "rpa-workflow": true, "rpa-schedule": true, "proxy-resource-route": true}
)

func validEmail(value string) bool {
	value = strings.TrimSpace(value)
	if len(value) == 0 || len(value) > 320 {
		return false
	}
	address, err := mail.ParseAddress(value)
	return err == nil && address.Address == value
}

func validPassword(value string) bool {
	length := utf8.RuneCountInString(value)
	return length >= 6 && length <= 128
}

func validText(value string, minimum, maximum int) bool {
	length := utf8.RuneCountInString(strings.TrimSpace(value))
	return length >= minimum && length <= maximum
}

func validCounts(counts api.ResourceCounts) bool {
	return counts.Profiles >= 0 && counts.Proxies >= 0 && counts.ProfileGroups >= 0 && counts.RpaWorkflows >= 0
}

func validEnvelope(envelope api.SyncCipherEnvelope) bool {
	return validText(envelope.Ciphertext, 1, 8_000_000) && validText(envelope.WrappedKey, 1, 4096) &&
		validText(envelope.IV, 1, 128) && hexSHA256.MatchString(envelope.PayloadHash) &&
		envelope.KeyVersion > 0 && envelope.SchemaVersion > 0
}

func validObject(object api.SyncObject) bool {
	return validUUID(object.WorkspaceID) && resourceTypes[object.ResourceType] && validText(object.ResourceID, 1, 128) &&
		object.Revision > 0 && (object.ChangeSeq == nil || *object.ChangeSeq >= 0) && validEnvelope(object.Envelope)
}
