package cloud

import (
	"reflect"
	"testing"
)

func TestCollectProfileProxyIDsSkipsBuiltinsAndOrphanUpstreams(t *testing.T) {
	strPtr := func(s string) *string { return &s }

	t.Run("skips builtin:local-proxy and builtin:direct across primary, backup, and upstreams", func(t *testing.T) {
		p := Profile{
			ProxyID:                strPtr("proxy-primary"),
			ProxyUpstreamIDs:       []string{"builtin:local-proxy", "proxy-hop-1", "__local_backup__"},
			BackupProxyID:          strPtr("builtin:local-proxy"),
			BackupProxyUpstreamIDs: []string{"proxy-backup-hop"},
		}
		got := collectProfileProxyIDs(p)
		want := []string{"proxy-primary", "proxy-hop-1", "proxy-backup-hop"}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("collectProfileProxyIDs() = %v, want %v", got, want)
		}
	})

	t.Run("ignores orphaned upstreams when primary or backup exit is unset or direct", func(t *testing.T) {
		p := Profile{
			ProxyID:                strPtr("builtin:direct"),
			ProxyUpstreamIDs:       []string{"orphan-primary-hop"},
			BackupProxyID:          nil,
			BackupProxyUpstreamIDs: []string{"orphan-backup-hop"},
		}
		got := collectProfileProxyIDs(p)
		if len(got) != 0 {
			t.Fatalf("collectProfileProxyIDs() = %v, want empty", got)
		}
	})
}

func TestMergeAccountSecretBlobPreservesUntouchedFields(t *testing.T) {
	strPtr := func(s string) *string { return &s }
	existing := &accountSecretBlob{
		Username:   "ops@example.com",
		Password:   "old-pass",
		TotpSecret: "JBSWY3DPEHPK3PXP",
	}

	// Only updating password preserves real username and TOTP secret.
	merged, err := mergeAccountSecretBlob(existing, "", strPtr("new-pass"), nil)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if merged.Username != "ops@example.com" || merged.Password != "new-pass" || merged.TotpSecret != "JBSWY3DPEHPK3PXP" {
		t.Fatalf("unexpected merged blob: %+v", merged)
	}

	// Only updating username preserves password and TOTP secret.
	merged2, err := mergeAccountSecretBlob(existing, "seller@example.com", nil, strPtr(""))
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if merged2.Username != "seller@example.com" || merged2.Password != "old-pass" || merged2.TotpSecret != "JBSWY3DPEHPK3PXP" {
		t.Fatalf("unexpected merged2 blob: %+v", merged2)
	}

	// Creating without existing account still requires username.
	if _, err := mergeAccountSecretBlob(nil, "", strPtr("pw"), nil); err == nil {
		t.Fatalf("expected error when creating account with empty username")
	}
}
