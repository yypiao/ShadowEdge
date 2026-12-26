package cloud

import (
	"testing"
	"time"
)

func TestCheckLoginHoursAndURLPolicy(t *testing.T) {
	win := LoginHoursWindow{
		Enabled:   true,
		StartTime: "09:00",
		EndTime:   "19:00",
		Timezone:  "UTC",
		Weekdays:  []int{1, 2, 3, 4, 5}, // Mon-Fri
	}
	// Monday 10:30 UTC -> allowed
	monAllowed := time.Date(2026, 12, 21, 10, 30, 0, 0, time.UTC)
	if !CheckLoginHoursAllowed(win, monAllowed) {
		t.Fatal("expected Monday 10:30 to be allowed")
	}
	// Monday 22:00 UTC -> denied
	monLate := time.Date(2026, 12, 21, 22, 0, 0, 0, time.UTC)
	if CheckLoginHoursAllowed(win, monLate) {
		t.Fatal("expected Monday 22:00 to be denied")
	}
	// Sunday 11:00 UTC -> denied
	sun := time.Date(2026, 12, 20, 11, 0, 0, 0, time.UTC)
	if CheckLoginHoursAllowed(win, sun) {
		t.Fatal("expected Sunday to be denied")
	}

	pol := SecurityPolicy{
		DisableDevTools: true,
		URLBlocklist:    []string{"/payout", "bank-account"},
		URLAllowlist:    []string{"seller.tiktok.com", "sellercentral.amazon.com"},
	}
	if !CheckURLAllowed(pol, "https://seller.tiktok.com/orders") {
		t.Fatal("expected seller.tiktok.com/orders to be allowed")
	}
	if CheckURLAllowed(pol, "https://seller.tiktok.com/finance/payout") {
		t.Fatal("expected blocked /payout path to be denied")
	}
	if CheckURLAllowed(pol, "https://random-unlisted-site.com") {
		t.Fatal("expected non-allowlisted site to be denied when allowlist is set")
	}
}

func TestDefaultDeviceMarketCatalogFilter(t *testing.T) {
	all := DefaultDeviceMarketCatalog("")
	if len(all) < 4 {
		t.Fatalf("expected >=4 SKUs, got %d", len(all))
	}
	tk := DefaultDeviceMarketCatalog("tiktok")
	if len(tk) == 0 {
		t.Fatal("expected tiktok recommended SKUs")
	}
}
