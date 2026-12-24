package cloud

import (
	"strings"
	"testing"
)

func TestEvaluateProxyAssociationRisk(t *testing.T) {
	existing := []BoundProfileBrief{
		{ProfileID: "p1", Name: "US-Store-1", PlatformTag: "amazon", PlatformSiteID: "US"},
	}

	// Same platform, different site -> multi_site_notice (allowed for 1-account multi-site)
	r1 := EvaluateProxyAssociationRisk("proxy-1", existing, []BoundProfileBrief{
		{ProfileID: "p2", Name: "UK-Store-1", PlatformTag: "amazon", PlatformSiteID: "UK"},
	})
	if r1.RiskLevel != "multi_site_notice" {
		t.Fatalf("expected multi_site_notice, got %+v", r1)
	}

	// Same platform, SAME site -> high_association_risk
	r2 := EvaluateProxyAssociationRisk("proxy-1", existing, []BoundProfileBrief{
		{ProfileID: "p3", Name: "US-Store-2", PlatformTag: "amazon", PlatformSiteID: "US"},
	})
	if r2.RiskLevel != "high_association_risk" {
		t.Fatalf("expected high_association_risk, got %+v", r2)
	}
}

func TestValidateBatchImportRowsLimitsAndQuota(t *testing.T) {
	if !strings.Contains(BatchImportTemplateCSV(), "所属平台(必填)") {
		t.Fatal("template CSV missing expected header")
	}

	// Enforce 300-row cap
	tooMany := make([]BatchImportRow, MaxBatchImportRows+1)
	rep := ValidateBatchImportRows(tooMany, 0, 1000)
	if !rep.QuotaExceeded {
		t.Fatal("expected >300 rows to be rejected")
	}

	// Enforce max_profiles quota + required fields + intra-batch proxy association warning
	rows := []BatchImportRow{
		{RowNumber: 1, Platform: "tiktok", Site: "UK", StoreName: "UK-1", ProxyID: "px-1", AccountProtection: true, MaxConcurrentUsers: 1},
		{RowNumber: 2, Platform: "tiktok", Site: "UK", StoreName: "UK-2", ProxyID: "px-1", AccountProtection: true, MaxConcurrentUsers: 1},
		{RowNumber: 3, Platform: "", StoreName: "", MaxConcurrentUsers: 1},
	}
	rep2 := ValidateBatchImportRows(rows, 9, 10)
	if !rep2.QuotaExceeded {
		t.Fatal("expected quota exceeded when existing(9)+3 > 10")
	}
	if rep2.ValidRows != 2 || rep2.InvalidRows != 1 {
		t.Fatalf("unexpected valid/invalid counts: %+v", rep2)
	}
	if len(rep2.Rows[1].Warnings) == 0 {
		t.Fatal("expected association warning on row 2 sharing same proxy+platform+site")
	}
}
