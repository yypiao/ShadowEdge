package kernelrelease

import (
	"context"
	"net/url"
	"testing"
)

func TestS3SignerPresignsOnlyConfiguredBucketObject(t *testing.T) {
	signer, err := NewS3Signer(S3Config{
		Endpoint: "https://s3.example.test/", Region: "us-east-1", Bucket: "shadowedge-kernel",
		AccessKeyID: "test-access", SecretAccessKey: "test-secret",
	})
	if err != nil {
		t.Fatal(err)
	}
	raw := "s3://shadowedge-kernel/releases/v1/macos-arm64/kernel.zip"
	signed, err := signer.SignDownloadURL(context.Background(), raw)
	if err != nil {
		t.Fatal(err)
	}
	parsed, err := url.Parse(signed)
	if err != nil {
		t.Fatal(err)
	}
	if parsed.Host != "s3.example.test" || parsed.Path != "/shadowedge-kernel/releases/v1/macos-arm64/kernel.zip" {
		t.Fatalf("签名地址不正确: %s", signed)
	}
	if parsed.Query().Get("X-Amz-Signature") == "" || parsed.Query().Get("X-Amz-Expires") != "900" {
		t.Fatalf("缺少短期签名或有效期: %s", signed)
	}
	if _, err := signer.SignDownloadURL(context.Background(), "s3://other-bucket/kernel.zip"); err == nil {
		t.Fatal("不能签署未配置的桶")
	}
	if _, err := signer.SignDownloadURL(context.Background(), "s3://shadowedge-kernel/a/../kernel.zip"); err == nil {
		t.Fatal("不能签署路径穿越对象键")
	}
}

func TestS3SignerDisabledUnlessComplete(t *testing.T) {
	signer, err := NewS3Signer(S3Config{})
	if err != nil || signer != nil {
		t.Fatalf("空配置应禁用签名: signer=%v err=%v", signer, err)
	}
	_, err = NewS3Signer(S3Config{Endpoint: "https://s3.example.test", Bucket: "shadowedge-kernel"})
	if err == nil {
		t.Fatal("不完整配置应拒绝启动")
	}
}

func TestExactReleaseSignsS3Artifact(t *testing.T) {
	signer, err := NewS3Signer(S3Config{
		Endpoint: "https://s3.example.test", Bucket: "shadowedge-kernel",
		AccessKeyID: "test-access", SecretAccessKey: "test-secret",
	})
	if err != nil {
		t.Fatal(err)
	}
	store := &fakeStore{exact: Info{
		ReleaseVersion: "v1", Status: StatusPublished,
		Artifact: Artifact{
			Platform: "macos", Arch: "arm64",
			DownloadURL: "s3://shadowedge-kernel/releases/v1/kernel.zip",
		},
	}}
	service := NewService(store, nil, signer)
	info, err := service.Exact(context.Background(), Query{
		Channel: ChannelStable, Version: "v1", Platform: "macos", Arch: "arm64",
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(info.Artifact.DownloadURL) < 8 || info.Artifact.DownloadURL[:8] != "https://" ||
		info.Artifact.DownloadURL == store.exact.Artifact.DownloadURL {
		t.Fatalf("精确版本应返回临时 HTTPS 地址，got %q", info.Artifact.DownloadURL)
	}
}
