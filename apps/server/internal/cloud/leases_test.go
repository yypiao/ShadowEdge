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
