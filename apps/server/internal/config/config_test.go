package config

import "testing"

func TestLoad(t *testing.T) {
	t.Chdir(t.TempDir())
	t.Setenv("PORT", "9090")
	t.Setenv("DATABASE_URL", "mysql://user:pass@localhost/shadowedge")
	t.Setenv("JWT_SECRET", "0123456789abcdef0123456789abcdef")
	t.Setenv("CORS_ORIGIN", "https://app.example.com, https://admin.example.com")
	t.Setenv("AUTH_REQUIRE_EMAIL_VERIFICATION", "false")
	t.Setenv("TRUST_PROXY", "true")
	t.Setenv("SMTP_URL", "")
	t.Setenv("SYNC_MASTER_KEY", "")
	cfg, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Port != 9090 || len(cfg.CORSOrigins) != 2 || !cfg.TrustProxy || cfg.RequireEmailVerification ||
		cfg.AccessTokenSeconds != 900 || cfg.RefreshTokenSeconds != 2592000 {
		t.Fatalf("配置加载不正确: %+v", cfg)
	}
}

func TestLoadRejectsWeakJWTSecret(t *testing.T) {
	t.Chdir(t.TempDir())
	t.Setenv("DATABASE_URL", "mysql://user:pass@localhost/shadowedge")
	t.Setenv("JWT_SECRET", "short")
	t.Setenv("AUTH_REQUIRE_EMAIL_VERIFICATION", "false")
	if _, err := Load(); err == nil {
		t.Fatal("弱 JWT_SECRET 应被拒绝")
	}
}
