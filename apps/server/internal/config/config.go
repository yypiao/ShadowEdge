package config

import (
	"bufio"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

type Config struct {
	Port                     int
	CORSOrigins              []string
	DatabaseURL              string
	JWTSecret                string
	SyncMasterKey            string
	SMTPURL                  string
	MailFrom                 string
	RequireEmailVerification bool
	TrustProxy               bool
	AccessTokenSeconds       int64
	RefreshTokenSeconds      int64
	KernelPublishToken       string
	KernelInternalUserIDs    map[string]struct{}
	KernelS3Endpoint         string
	KernelS3Region           string
	KernelS3Bucket           string
	KernelS3AccessKeyID       string
	KernelS3SecretAccessKey   string
	EcoPlatformEnabled        bool
	EcoPlatformBaseURL        string
	EcoPlatformIssuer         string
	EcoPlatformInternalSecret string
}

func Load() (Config, error) {
	loadRepositoryEnv()
	port, err := strconv.Atoi(env("PORT", "8787"))
	if err != nil || port < 1 || port > 65535 {
		return Config{}, errors.New("PORT 必须是有效端口号")
	}
	cfg := Config{
		Port: port, DatabaseURL: os.Getenv("DATABASE_URL"), JWTSecret: os.Getenv("JWT_SECRET"),
		SyncMasterKey: os.Getenv("SYNC_MASTER_KEY"), SMTPURL: os.Getenv("SMTP_URL"), MailFrom: env("MAIL_FROM", "ShadowEdge <no-reply@localhost>"),
		RequireEmailVerification: boolEnv("AUTH_REQUIRE_EMAIL_VERIFICATION"),
		TrustProxy:               boolEnv("TRUST_PROXY"), AccessTokenSeconds: 15 * 60, RefreshTokenSeconds: 30 * 24 * 60 * 60,
		KernelPublishToken: os.Getenv("KERNEL_PUBLISH_TOKEN"), KernelInternalUserIDs: parseIDSet(os.Getenv("KERNEL_INTERNAL_USER_IDS")),
		KernelS3Endpoint: os.Getenv("KERNEL_S3_ENDPOINT"), KernelS3Region: os.Getenv("KERNEL_S3_REGION"),
		KernelS3Bucket: os.Getenv("KERNEL_S3_BUCKET"), KernelS3AccessKeyID: os.Getenv("KERNEL_S3_ACCESS_KEY"),
		KernelS3SecretAccessKey: os.Getenv("KERNEL_S3_SECRET_KEY"),
		EcoPlatformEnabled:      boolEnv("ECO_PLATFORM_ENABLED"),
		EcoPlatformBaseURL:      strings.TrimRight(os.Getenv("ECO_PLATFORM_BASE_URL"), "/"),
		EcoPlatformIssuer:       strings.TrimRight(os.Getenv("ECO_PLATFORM_ISSUER"), "/"),
		EcoPlatformInternalSecret: os.Getenv("ECO_PLATFORM_INTERNAL_SECRET"),
	}
	if cfg.KernelPublishToken != "" && len(cfg.KernelPublishToken) < 32 {
		return Config{}, errors.New("KERNEL_PUBLISH_TOKEN 至少需要 32 位；留空则禁用内核发布接口")
	}
	for origin := range strings.SplitSeq(os.Getenv("CORS_ORIGIN"), ",") {
		if value := strings.TrimSpace(origin); value != "" {
			cfg.CORSOrigins = append(cfg.CORSOrigins, value)
		}
	}
	if cfg.DatabaseURL == "" {
		return Config{}, errors.New("DATABASE_URL 未配置")
	}
	if len(cfg.JWTSecret) < 32 {
		return Config{}, errors.New("JWT_SECRET 至少需要 32 位")
	}
	if cfg.SyncMasterKey != "" && !validMasterKey(cfg.SyncMasterKey) {
		return Config{}, errors.New("SYNC_MASTER_KEY 必须为 64 位十六进制字符串")
	}
	if cfg.RequireEmailVerification && cfg.SMTPURL == "" {
		return Config{}, errors.New("启用邮箱验证时必须配置 SMTP_URL")
	}
	return cfg, nil
}

func env(key, fallback string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return fallback
}

func boolEnv(key string) bool {
	value := os.Getenv(key)
	return value != "" && strings.EqualFold(value, "true")
}

func parseIDSet(value string) map[string]struct{} {
	result := map[string]struct{}{}
	for item := range strings.SplitSeq(value, ",") {
		if id := strings.TrimSpace(item); id != "" {
			result[id] = struct{}{}
		}
	}
	return result
}

func loadRepositoryEnv() {
	candidates := []string{".env", filepath.Join("..", "..", ".env")}
	for _, candidate := range candidates {
		file, err := os.Open(candidate)
		if err != nil {
			continue
		}
		scanner := bufio.NewScanner(file)
		for scanner.Scan() {
			line := strings.TrimSpace(scanner.Text())
			if line == "" || strings.HasPrefix(line, "#") {
				continue
			}
			key, value, ok := strings.Cut(line, "=")
			key = strings.TrimSpace(key)
			if !ok || key == "" || os.Getenv(key) != "" {
				continue
			}
			value = strings.TrimSpace(value)
			if len(value) >= 2 && ((value[0] == '\'' && value[len(value)-1] == '\'') || (value[0] == '"' && value[len(value)-1] == '"')) {
				value = value[1 : len(value)-1]
			}
			_ = os.Setenv(key, value)
		}
		_ = file.Close()
		return
	}
}

func validMasterKey(value string) bool {
	if len(value) != 64 {
		return false
	}
	for _, char := range value {
		if !((char >= '0' && char <= '9') || (char >= 'a' && char <= 'f') || (char >= 'A' && char <= 'F')) {
			return false
		}
	}
	return true
}
