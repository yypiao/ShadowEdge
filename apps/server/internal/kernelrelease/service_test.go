package kernelrelease

import (
	"context"
	"errors"
	"testing"

	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
)

type fakeStore struct {
	published []Info
	exact     Info
}

func (f *fakeStore) ListPublished(context.Context, Query) ([]Info, error) { return f.published, nil }
func (f *fakeStore) FindExact(context.Context, Query) (Info, error)       { return f.exact, nil }
func (f *fakeStore) SaveRelease(_ context.Context, input PublishInput, _ string) (Info, error) {
	return Info{ReleaseVersion: input.ReleaseVersion, Status: input.Status, Artifact: Artifact{
		Platform: input.Artifact.Platform, Arch: input.Artifact.Arch,
	}}, nil
}
func (f *fakeStore) UpdateStatus(context.Context, string, Status, string) error { return nil }

func TestLatestSkipsIncompatibleReleaseAndFallsBack(t *testing.T) {
	store := &fakeStore{published: []Info{
		{ReleaseVersion: "v2", ReleaseCode: 2, MinAppVersion: "0.2.0", Artifact: Artifact{Platform: "macos", Arch: "arm64"}},
		{ReleaseVersion: "v1", ReleaseCode: 1, Artifact: Artifact{Platform: "macos", Arch: "arm64"}},
	}}
	service := NewService(store, nil)
	result, err := service.Latest(context.Background(), Query{
		Channel: ChannelStable, Platform: "macos", Arch: "arm64", AppVersion: "0.1.0", CurrentVersion: "old",
	})
	if err != nil {
		t.Fatal(err)
	}
	if result.Release == nil || result.Release.ReleaseVersion != "v1" {
		t.Fatalf("应回退到最新兼容版本，got %+v", result.Release)
	}
	if !result.UpdateAvailable {
		t.Fatal("旧当前版本应标记可更新")
	}
}

func TestLatestWithoutCompatibleReleaseReturnsNull(t *testing.T) {
	store := &fakeStore{published: []Info{{
		ReleaseVersion: "v2", MinAppVersion: "9.0.0",
	}}}
	service := NewService(store, nil)
	result, err := service.Latest(context.Background(), Query{
		Channel: ChannelStable, Platform: "macos", Arch: "arm64", AppVersion: "0.1.0",
	})
	if err != nil {
		t.Fatal(err)
	}
	if result.Release != nil || result.UpdateAvailable {
		t.Fatalf("无兼容版本时应返回空清单，got %+v", result)
	}
}

func TestExactRejectsRevokedRelease(t *testing.T) {
	store := &fakeStore{exact: Info{ReleaseVersion: "v1", Status: StatusRevoked}}
	service := NewService(store, nil)
	_, err := service.Exact(context.Background(), Query{
		Channel: ChannelStable, Version: "v1", Platform: "macos", Arch: "arm64",
	})
	assertCode(t, err, "E_KERNEL_RELEASE_REVOKED")
}

func TestPublishValidatesArtifactAndChannels(t *testing.T) {
	service := NewService(&fakeStore{}, nil)
	valid := PublishInput{
		ReleaseVersion:  "156.0.8078.91-proxy-lock-r2",
		ChromiumVersion: "156.0.8078.91",
		PatchRevision:   2,
		Severity:        SeverityRecommended,
		Artifact: PublishArtifact{
			Platform: "macos", Arch: "arm64", FileName: "kernel.zip", SizeBytes: 189158842,
			SHA256:      "5e1eebea6bd558d4c36194e7b53e2d2459b07881f474977df956199eb3ab9da9",
			DownloadURL: "https://cdn.example.com/kernel.zip",
		},
		Channels: []Channel{ChannelBeta, ChannelStable},
	}
	if _, err := service.Publish(context.Background(), valid, "test"); err != nil {
		t.Fatalf("合法发布应通过：%v", err)
	}
	invalid := valid
	invalid.Artifact.SHA256 = "not-a-hash"
	if _, err := service.Publish(context.Background(), invalid, "test"); err == nil {
		t.Fatal("无效 SHA-256 必须拒绝")
	}
	invalid = valid
	invalid.Artifact.DownloadURL = "file:///etc/passwd"
	if _, err := service.Publish(context.Background(), invalid, "test"); err == nil {
		t.Fatal("非 HTTP(S) 下载地址必须拒绝")
	}
	invalid = valid
	invalid.Channels = []Channel{ChannelStable, ChannelStable}
	if _, err := service.Publish(context.Background(), invalid, "test"); err == nil {
		t.Fatal("重复渠道必须拒绝")
	}
}

func TestCompareAppVersion(t *testing.T) {
	tests := []struct {
		left, right string
		want        int
	}{
		{"0.1.0", "0.1.0", 0},
		{"0.2.0", "0.1.9", 1},
		{"1.0.0", "2.0.0", -1},
		{"0.2.0-beta.1", "0.2.0", 0},
	}
	for _, test := range tests {
		got, err := compareAppVersion(test.left, test.right)
		if err != nil {
			t.Fatal(err)
		}
		if got != test.want {
			t.Errorf("compareAppVersion(%q,%q)=%d, want %d", test.left, test.right, got, test.want)
		}
	}
}

func assertCode(t *testing.T, err error, code string) {
	t.Helper()
	var apiError *api.Error
	if !errors.As(err, &apiError) || apiError.Code != code {
		t.Fatalf("expected %s, got %v", code, err)
	}
}
