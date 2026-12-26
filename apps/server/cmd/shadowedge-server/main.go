package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/yypiao/ShadowEdge/apps/server/internal/auth"
	"github.com/yypiao/ShadowEdge/apps/server/internal/cloud"
	"github.com/yypiao/ShadowEdge/apps/server/internal/config"
	"github.com/yypiao/ShadowEdge/apps/server/internal/ecoauth"
	"github.com/yypiao/ShadowEdge/apps/server/internal/httpapi"
	"github.com/yypiao/ShadowEdge/apps/server/internal/kernelrelease"
	"github.com/yypiao/ShadowEdge/apps/server/internal/mail"
	"github.com/yypiao/ShadowEdge/apps/server/internal/organization"
	"github.com/yypiao/ShadowEdge/apps/server/internal/publish"
	"github.com/yypiao/ShadowEdge/apps/server/internal/store"
	syncservice "github.com/yypiao/ShadowEdge/apps/server/internal/sync"
)

func main() {
	if err := run(); err != nil {
		slog.Error("ShadowEdge server 启动失败", "error", err)
		os.Exit(1)
	}
}

func run() error {
	cfg, err := config.Load()
	if err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	startupCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	db, err := store.Open(startupCtx, cfg.DatabaseURL)
	if err != nil {
		return err
	}
	defer db.Close()
	keyVault, err := syncservice.NewWorkspaceKeyVault(cfg.SyncMasterKey, cfg.JWTSecret)
	if err != nil {
		return err
	}
	cloudVault, err := cloud.NewSecretVault(cfg.SyncMasterKey, cfg.JWTSecret)
	if err != nil {
		return err
	}
	authService := auth.NewService(db, mail.NewSMTP(cfg.SMTPURL, cfg.MailFrom), cfg)
	syncService := syncservice.NewService(db, keyVault)
	organizationService := organization.NewService(db)
	cloudService := cloud.NewService(db, cloudVault).WithLegacyKeyOpener(keyVault)
	s3Signer, err := kernelrelease.NewS3Signer(kernelrelease.S3Config{
		Endpoint: cfg.KernelS3Endpoint, Region: cfg.KernelS3Region, Bucket: cfg.KernelS3Bucket,
		AccessKeyID: cfg.KernelS3AccessKeyID, SecretAccessKey: cfg.KernelS3SecretAccessKey,
	})
	if err != nil {
		return fmt.Errorf("内核 S3 配置无效: %w", err)
	}
	var kernelSigner kernelrelease.DownloadURLSigner
	if s3Signer != nil {
		kernelSigner = s3Signer
	}
	kernelReleaseService := kernelrelease.NewService(kernelrelease.NewSQLStore(db), cfg.KernelInternalUserIDs, kernelSigner)
	publishService := publish.NewService(db)
	apiServer := httpapi.NewServer(cfg, authService, syncService, organizationService, kernelReleaseService).
		WithCloudService(cloudService).
		WithPublishService(publishService)
	if cfg.EcoPlatformEnabled && cfg.EcoPlatformBaseURL != "" {
		apiServer.WithEcoClient(ecoauth.NewClient(cfg.EcoPlatformBaseURL, cfg.EcoPlatformIssuer, cfg.EcoPlatformInternalSecret))
	}
	server := &http.Server{
		Addr:              fmt.Sprintf("0.0.0.0:%d", cfg.Port),
		Handler:           apiServer.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       60 * time.Second,
		WriteTimeout:      60 * time.Second,
		IdleTimeout:       120 * time.Second,
	}
	errCh := make(chan error, 1)
	go func() {
		slog.Info("ShadowEdge Go server 已启动", "port", cfg.Port)
		errCh <- server.ListenAndServe()
	}()
	select {
	case <-ctx.Done():
		shutdownCtx, shutdownCancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer shutdownCancel()
		return server.Shutdown(shutdownCtx)
	case err := <-errCh:
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	}
}
