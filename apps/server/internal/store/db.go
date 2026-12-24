package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"time"

	"github.com/go-sql-driver/mysql"
)

type Migration struct {
	ID         int
	Name       string
	Statements []string
}

func Open(ctx context.Context, databaseURL string) (*sql.DB, error) {
	dsn, err := DSN(databaseURL)
	if err != nil {
		return nil, err
	}
	db, err := sql.Open("mysql", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(10)
	db.SetMaxIdleConns(10)
	db.SetConnMaxLifetime(5 * time.Minute)
	if err := db.PingContext(ctx); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("连接 MySQL 失败: %w", err)
	}
	if err := Migrate(ctx, db); err != nil {
		_ = db.Close()
		return nil, err
	}
	return db, nil
}

func DSN(databaseURL string) (string, error) {
	value, err := url.Parse(databaseURL)
	if err != nil || value.Scheme != "mysql" || value.Host == "" || strings.TrimPrefix(value.Path, "/") == "" {
		return "", errors.New("DATABASE_URL 必须是有效的 mysql:// 连接地址")
	}
	password, _ := value.User.Password()
	cfg := mysql.NewConfig()
	cfg.User = value.User.Username()
	cfg.Passwd = password
	cfg.Net = "tcp"
	cfg.Addr = value.Host
	cfg.DBName = strings.TrimPrefix(value.Path, "/")
	cfg.ParseTime = true
	cfg.Loc = time.UTC
	cfg.Collation = "utf8mb4_0900_ai_ci"
	cfg.Params = map[string]string{}
	for key, values := range value.Query() {
		if len(values) > 0 {
			cfg.Params[key] = values[len(values)-1]
		}
	}
	return cfg.FormatDSN(), nil
}

func Migrate(ctx context.Context, db *sql.DB) error {
	_, err := db.ExecContext(ctx, `CREATE TABLE IF NOT EXISTS schema_migrations (
		id INT PRIMARY KEY, name VARCHAR(120) NOT NULL, applied_at DATETIME(3) NOT NULL
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`)
	if err != nil {
		return err
	}
	rows, err := db.QueryContext(ctx, "SELECT id FROM schema_migrations")
	if err != nil {
		return err
	}
	applied := map[int]bool{}
	for rows.Next() {
		var id int
		if err := rows.Scan(&id); err != nil {
			_ = rows.Close()
			return err
		}
		applied[id] = true
	}
	if err := rows.Close(); err != nil {
		return err
	}
	for _, migration := range migrations {
		if applied[migration.ID] {
			continue
		}
		for _, statement := range migration.Statements {
			if _, err := db.ExecContext(ctx, statement); err != nil {
				return fmt.Errorf("执行 migration %d (%s) 失败: %w", migration.ID, migration.Name, err)
			}
		}
		if _, err := db.ExecContext(ctx,
			"INSERT INTO schema_migrations (id,name,applied_at) VALUES (?,?,UTC_TIMESTAMP(3))",
			migration.ID, migration.Name); err != nil {
			return err
		}
	}
	return nil
}

var migrations = []Migration{
	{ID: 1, Name: "identity_and_personal_sync", Statements: []string{
		`CREATE TABLE IF NOT EXISTS users (
			id CHAR(36) PRIMARY KEY,
			email VARCHAR(320) NOT NULL UNIQUE,
			display_name VARCHAR(120) NOT NULL,
			password_hash TEXT NOT NULL,
			status ENUM('active','disabled') NOT NULL DEFAULT 'active',
			email_verified_at DATETIME(3) NULL,
			created_at DATETIME(3) NOT NULL,
			updated_at DATETIME(3) NOT NULL
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
		`CREATE TABLE IF NOT EXISTS personal_workspaces (
			id CHAR(36) PRIMARY KEY,
			owner_user_id CHAR(36) NOT NULL UNIQUE,
			created_at DATETIME(3) NOT NULL,
			CONSTRAINT fk_workspace_owner FOREIGN KEY (owner_user_id) REFERENCES users(id)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
		`CREATE TABLE IF NOT EXISTS auth_sessions (
			id CHAR(36) PRIMARY KEY,
			user_id CHAR(36) NOT NULL,
			device_id CHAR(36) NOT NULL,
			created_at DATETIME(3) NOT NULL,
			expires_at DATETIME(3) NOT NULL,
			revoked_at DATETIME(3) NULL,
			INDEX idx_auth_session_user (user_id),
			CONSTRAINT fk_auth_session_user FOREIGN KEY (user_id) REFERENCES users(id)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
		`CREATE TABLE IF NOT EXISTS refresh_tokens (
			id CHAR(36) PRIMARY KEY,
			session_id CHAR(36) NOT NULL,
			token_hash CHAR(64) NOT NULL UNIQUE,
			created_at DATETIME(3) NOT NULL,
			expires_at DATETIME(3) NOT NULL,
			rotated_at DATETIME(3) NULL,
			reused_at DATETIME(3) NULL,
			INDEX idx_refresh_session (session_id),
			CONSTRAINT fk_refresh_session FOREIGN KEY (session_id) REFERENCES auth_sessions(id)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
		`CREATE TABLE IF NOT EXISTS devices (
			id CHAR(36) PRIMARY KEY,
			user_id CHAR(36) NOT NULL,
			name VARCHAR(120) NOT NULL,
			platform ENUM('windows','macos','linux') NOT NULL,
			public_key TEXT NULL,
			last_seen_at DATETIME(3) NULL,
			created_at DATETIME(3) NOT NULL,
			revoked_at DATETIME(3) NULL,
			CONSTRAINT fk_device_user FOREIGN KEY (user_id) REFERENCES users(id)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
		`CREATE TABLE IF NOT EXISTS email_challenges (
			id CHAR(36) PRIMARY KEY,
			email VARCHAR(320) NOT NULL,
			purpose ENUM('verify-email','reset-password') NOT NULL,
			secret_hash CHAR(64) NOT NULL,
			attempts INT NOT NULL DEFAULT 0,
			created_at DATETIME(3) NOT NULL,
			expires_at DATETIME(3) NOT NULL,
			consumed_at DATETIME(3) NULL,
			INDEX idx_challenge_email (email,purpose,created_at)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
		`CREATE TABLE IF NOT EXISTS configuration_bindings (
			id CHAR(36) PRIMARY KEY,
			user_id CHAR(36) NOT NULL,
			workspace_id CHAR(36) NOT NULL,
			local_workspace_id CHAR(36) NOT NULL,
			device_id CHAR(36) NOT NULL,
			idempotency_key VARCHAR(120) NOT NULL,
			config_schema_version INT NOT NULL,
			manifest_hash CHAR(64) NOT NULL,
			resource_counts JSON NOT NULL,
			status ENUM('pending','bound','unbound') NOT NULL DEFAULT 'pending',
			created_at DATETIME(3) NOT NULL,
			confirmed_at DATETIME(3) NULL,
			unbound_at DATETIME(3) NULL,
			UNIQUE KEY uq_binding_idempotency (user_id, idempotency_key),
			INDEX idx_binding_workspace (workspace_id),
			CONSTRAINT fk_binding_user FOREIGN KEY (user_id) REFERENCES users(id),
			CONSTRAINT fk_binding_workspace FOREIGN KEY (workspace_id) REFERENCES personal_workspaces(id)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
		`CREATE TABLE IF NOT EXISTS sync_workspace_state (
			workspace_id CHAR(36) PRIMARY KEY,
			latest_change_seq BIGINT NOT NULL DEFAULT 0,
			active_snapshot_id CHAR(36) NULL,
			payload_schema_version INT NOT NULL DEFAULT 1,
			sync_enabled_at DATETIME(3) NULL,
			updated_at DATETIME(3) NOT NULL,
			CONSTRAINT fk_sync_workspace FOREIGN KEY (workspace_id) REFERENCES personal_workspaces(id)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
		`CREATE TABLE IF NOT EXISTS sync_snapshots (
			id CHAR(36) PRIMARY KEY,
			workspace_id CHAR(36) NOT NULL,
			idempotency_key VARCHAR(120) NOT NULL,
			status ENUM('uploading','ready','committed','aborted','expired') NOT NULL,
			expected_object_count INT NOT NULL,
			received_object_count INT NOT NULL DEFAULT 0,
			manifest_hash CHAR(64) NOT NULL,
			created_at DATETIME(3) NOT NULL,
			committed_at DATETIME(3) NULL,
			expires_at DATETIME(3) NOT NULL,
			UNIQUE KEY uq_snapshot_idempotency (workspace_id, idempotency_key),
			INDEX idx_snapshot_workspace (workspace_id),
			CONSTRAINT fk_snapshot_workspace FOREIGN KEY (workspace_id) REFERENCES personal_workspaces(id)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
		`CREATE TABLE IF NOT EXISTS sync_objects (
			workspace_id CHAR(36) NOT NULL,
			resource_type VARCHAR(40) NOT NULL,
			resource_id CHAR(36) NOT NULL,
			revision BIGINT NOT NULL,
			change_seq BIGINT NULL,
			key_version INT NOT NULL,
			ciphertext LONGTEXT NOT NULL,
			wrapped_key TEXT NOT NULL,
			iv TEXT NOT NULL,
			payload_hash CHAR(64) NOT NULL,
			schema_version INT NOT NULL,
			deleted BOOLEAN NOT NULL DEFAULT FALSE,
			staging_snapshot_id CHAR(36) NULL,
			created_at DATETIME(3) NOT NULL,
			updated_at DATETIME(3) NOT NULL,
			PRIMARY KEY (workspace_id, resource_type, resource_id, revision),
			UNIQUE KEY uq_sync_change_seq (workspace_id, change_seq),
			INDEX idx_sync_current (workspace_id, resource_type, resource_id, deleted),
			INDEX idx_sync_staging (staging_snapshot_id),
			CONSTRAINT fk_sync_object_workspace FOREIGN KEY (workspace_id) REFERENCES personal_workspaces(id)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
		`CREATE TABLE IF NOT EXISTS sync_devices (
			workspace_id CHAR(36) NOT NULL,
			device_id CHAR(36) NOT NULL,
			wrapped_workspace_key TEXT NULL,
			recovery_wrapped_key TEXT NULL,
			key_version INT NOT NULL DEFAULT 1,
			authorized_at DATETIME(3) NULL,
			updated_at DATETIME(3) NOT NULL,
			PRIMARY KEY (workspace_id, device_id),
			CONSTRAINT fk_sync_device_workspace FOREIGN KEY (workspace_id) REFERENCES personal_workspaces(id),
			CONSTRAINT fk_sync_device_device FOREIGN KEY (device_id) REFERENCES devices(id)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
	}},
	{ID: 2, Name: "workspace_recovery_and_snapshot_base", Statements: []string{
		"ALTER TABLE sync_workspace_state ADD COLUMN recovery_wrapped_key TEXT NULL",
		"ALTER TABLE sync_workspace_state ADD COLUMN recovery_key_hint VARCHAR(24) NULL",
		"ALTER TABLE sync_snapshots ADD COLUMN expected_base_change_seq BIGINT NOT NULL DEFAULT 0",
		"ALTER TABLE sync_objects MODIFY change_seq BIGINT NULL",
	}},
	{ID: 3, Name: "legacy_sync_resource_identifiers", Statements: []string{
		"ALTER TABLE sync_objects MODIFY resource_id VARCHAR(128) NOT NULL",
	}},
	{ID: 4, Name: "account_managed_workspace_keys", Statements: []string{
		"ALTER TABLE sync_workspace_state ADD COLUMN key_mode VARCHAR(16) NOT NULL DEFAULT 'account'",
		"ALTER TABLE sync_workspace_state ADD COLUMN managed_workspace_key TEXT NULL",
		"UPDATE sync_workspace_state SET key_mode='recovery' WHERE recovery_wrapped_key IS NOT NULL",
	}},
	{ID: 5, Name: "profile_state_sync_checkpoints", Statements: []string{
		`CREATE TABLE IF NOT EXISTS profile_state_checkpoints (
			workspace_id CHAR(36) NOT NULL,
			profile_id CHAR(36) NOT NULL,
			device_id CHAR(36) NOT NULL,
			state_generation BIGINT NOT NULL,
			captured_at DATETIME(3) NOT NULL,
			reason ENUM('manual','close','before-restore') NOT NULL,
			schema_version INT NOT NULL,
			plaintext_bytes BIGINT NOT NULL,
			cookie_count BIGINT NOT NULL,
			origin_count BIGINT NOT NULL,
			indexed_db_count BIGINT NOT NULL,
			opfs_file_count BIGINT NOT NULL,
			open_tab_count BIGINT NOT NULL,
			ciphertext LONGTEXT NOT NULL,
			wrapped_key TEXT NOT NULL,
			iv TEXT NOT NULL,
			payload_hash CHAR(64) NOT NULL,
			key_version INT NOT NULL,
			created_at DATETIME(3) NOT NULL,
			PRIMARY KEY (workspace_id,profile_id,device_id,state_generation),
			INDEX idx_profile_state_page (workspace_id,profile_id,state_generation DESC,device_id),
			CONSTRAINT fk_profile_state_workspace FOREIGN KEY (workspace_id) REFERENCES personal_workspaces(id)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
	}},
	{ID: 6, Name: "organization_control_plane", Statements: []string{
		`CREATE TABLE IF NOT EXISTS organizations (
			id CHAR(36) PRIMARY KEY,
			name VARCHAR(80) NOT NULL,
			created_at DATETIME(3) NOT NULL,
			updated_at DATETIME(3) NOT NULL
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
		`CREATE TABLE IF NOT EXISTS organization_memberships (
			id CHAR(36) PRIMARY KEY,
			org_id CHAR(36) NOT NULL,
			user_id CHAR(36) NOT NULL,
			role ENUM('owner','admin','leader','operator','auditor') NOT NULL,
			profile_scope_mode ENUM('all','groups','none') NOT NULL DEFAULT 'none',
			include_ungrouped BOOLEAN NOT NULL DEFAULT FALSE,
			status ENUM('invited','active','suspended','removed') NOT NULL DEFAULT 'active',
			permission_version BIGINT NOT NULL DEFAULT 1,
			joined_at DATETIME(3) NULL,
			created_at DATETIME(3) NOT NULL,
			updated_at DATETIME(3) NOT NULL,
			UNIQUE KEY uq_org_membership_user (org_id,user_id),
			INDEX idx_org_membership_user_status (user_id,status),
			CONSTRAINT fk_org_membership_org FOREIGN KEY (org_id) REFERENCES organizations(id),
			CONSTRAINT fk_org_membership_user FOREIGN KEY (user_id) REFERENCES users(id)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
		`CREATE TABLE IF NOT EXISTS organization_profile_group_grants (
			org_id CHAR(36) NOT NULL,
			membership_id CHAR(36) NOT NULL,
			group_id CHAR(36) NOT NULL,
			created_at DATETIME(3) NOT NULL,
			PRIMARY KEY (membership_id,group_id),
			INDEX idx_org_group_grant (org_id,group_id),
			CONSTRAINT fk_group_grant_membership FOREIGN KEY (membership_id) REFERENCES organization_memberships(id),
			CONSTRAINT fk_group_grant_org FOREIGN KEY (org_id) REFERENCES organizations(id)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
		`CREATE TABLE IF NOT EXISTS organization_invitations (
			id CHAR(36) PRIMARY KEY,
			org_id CHAR(36) NOT NULL,
			email VARCHAR(320) NOT NULL,
			display_name VARCHAR(120) NULL,
			role ENUM('admin','leader','operator','auditor') NOT NULL,
			profile_scope_mode ENUM('all','groups','none') NOT NULL,
			include_ungrouped BOOLEAN NOT NULL DEFAULT FALSE,
			invited_by CHAR(36) NOT NULL,
			created_at DATETIME(3) NOT NULL,
			expires_at DATETIME(3) NOT NULL,
			accepted_at DATETIME(3) NULL,
			revoked_at DATETIME(3) NULL,
			INDEX idx_org_invitation_email (email,accepted_at,revoked_at,expires_at),
			INDEX idx_org_invitation_org (org_id,created_at),
			CONSTRAINT fk_org_invitation_org FOREIGN KEY (org_id) REFERENCES organizations(id),
			CONSTRAINT fk_org_invitation_actor FOREIGN KEY (invited_by) REFERENCES organization_memberships(id)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
		`CREATE TABLE IF NOT EXISTS organization_invitation_group_grants (
			invitation_id CHAR(36) NOT NULL,
			group_id CHAR(36) NOT NULL,
			created_at DATETIME(3) NOT NULL,
			PRIMARY KEY (invitation_id,group_id),
			CONSTRAINT fk_invitation_group_invitation FOREIGN KEY (invitation_id) REFERENCES organization_invitations(id)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
		`CREATE TABLE IF NOT EXISTS organization_audit_events (
			id CHAR(36) PRIMARY KEY,
			org_id CHAR(36) NOT NULL,
			actor_membership_id CHAR(36) NULL,
			action VARCHAR(80) NOT NULL,
			target_type VARCHAR(30) NOT NULL,
			target_id CHAR(36) NULL,
			metadata_json JSON NULL,
			created_at DATETIME(3) NOT NULL,
			INDEX idx_org_audit_created (org_id,created_at),
			CONSTRAINT fk_org_audit_org FOREIGN KEY (org_id) REFERENCES organizations(id),
			CONSTRAINT fk_org_audit_actor FOREIGN KEY (actor_membership_id) REFERENCES organization_memberships(id)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
	}},
	{ID: 7, Name: "kernel_release_distribution", Statements: []string{
		`CREATE TABLE IF NOT EXISTS kernel_releases (
			release_code BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
			release_version VARCHAR(128) NOT NULL UNIQUE,
			chromium_version VARCHAR(64) NOT NULL,
			patch_revision INT NOT NULL DEFAULT 1,
			release_notes TEXT NULL,
			severity ENUM('optional','recommended','critical') NOT NULL DEFAULT 'optional',
			min_app_version VARCHAR(32) NULL,
			max_app_version VARCHAR(32) NULL,
			status ENUM('draft','published','paused','revoked','superseded') NOT NULL DEFAULT 'draft',
			created_by VARCHAR(120) NOT NULL,
			created_at DATETIME(3) NOT NULL,
			published_at DATETIME(3) NULL,
			revoked_at DATETIME(3) NULL,
			revoke_reason VARCHAR(500) NULL,
			INDEX idx_kernel_release_status (status,release_code)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
		`CREATE TABLE IF NOT EXISTS kernel_artifacts (
			id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
			release_code BIGINT NOT NULL,
			platform VARCHAR(16) NOT NULL,
			arch VARCHAR(32) NOT NULL,
			file_name VARCHAR(255) NOT NULL,
			download_url TEXT NOT NULL,
			size_bytes BIGINT NOT NULL,
			sha256 CHAR(64) NOT NULL,
			signature_key_id VARCHAR(120) NULL,
			created_at DATETIME(3) NOT NULL,
			UNIQUE KEY uq_kernel_artifact_platform (release_code,platform,arch),
			INDEX idx_kernel_artifact_lookup (platform,arch),
			CONSTRAINT fk_kernel_artifact_release FOREIGN KEY (release_code)
				REFERENCES kernel_releases(release_code) ON DELETE CASCADE
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
		`CREATE TABLE IF NOT EXISTS kernel_channel_releases (
			release_code BIGINT NOT NULL,
			channel ENUM('dev','beta','stable') NOT NULL,
			enabled BOOLEAN NOT NULL DEFAULT TRUE,
			promoted_by VARCHAR(120) NOT NULL,
			promoted_at DATETIME(3) NOT NULL,
			PRIMARY KEY (release_code,channel),
			INDEX idx_kernel_channel_latest (channel,enabled,release_code),
			CONSTRAINT fk_kernel_channel_release FOREIGN KEY (release_code)
				REFERENCES kernel_releases(release_code) ON DELETE CASCADE
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
	}},
	{ID: 8, Name: "refresh_token_retry_parent", Statements: []string{
		`ALTER TABLE refresh_tokens ADD COLUMN parent_id CHAR(36) NULL AFTER session_id`,
		`CREATE INDEX idx_refresh_token_parent ON refresh_tokens(parent_id)`,
	}},
	{ID: 9, Name: "cloud_control_plane_resources", Statements: []string{
		`CREATE TABLE IF NOT EXISTS cloud_profile_groups (
			id CHAR(36) PRIMARY KEY,
			owner_type ENUM('personal','organization') NOT NULL,
			owner_id CHAR(36) NOT NULL,
			name VARCHAR(120) NOT NULL,
			color VARCHAR(32) NULL,
			sort_order INT NOT NULL DEFAULT 0,
			deleted_at DATETIME(3) NULL,
			created_at DATETIME(3) NOT NULL,
			updated_at DATETIME(3) NOT NULL,
			INDEX idx_cloud_group_owner (owner_type, owner_id, deleted_at, sort_order)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
		`CREATE TABLE IF NOT EXISTS cloud_proxies (
			id CHAR(36) PRIMARY KEY,
			owner_type ENUM('personal','organization') NOT NULL,
			owner_id CHAR(36) NOT NULL,
			label VARCHAR(160) NOT NULL,
			protocol VARCHAR(24) NOT NULL,
			host VARCHAR(255) NOT NULL,
			port INT NOT NULL,
			username VARCHAR(255) NULL,
			secret_ciphertext LONGTEXT NULL,
			secret_wrapped_key TEXT NULL,
			secret_iv TEXT NULL,
			key_version INT NOT NULL DEFAULT 1,
			source ENUM('byo','managed') NOT NULL DEFAULT 'byo',
			secret_visible BOOLEAN NOT NULL DEFAULT TRUE,
			expires_at DATETIME(3) NULL,
			provider_ref VARCHAR(160) NULL,
			provider VARCHAR(32) NOT NULL DEFAULT 'manual',
			external_ref VARCHAR(255) NULL,
			tags_json JSON NOT NULL,
			last_health_json JSON NULL,
			last_checked_at DATETIME(3) NULL,
			deleted_at DATETIME(3) NULL,
			created_at DATETIME(3) NOT NULL,
			updated_at DATETIME(3) NOT NULL,
			INDEX idx_cloud_proxy_owner (owner_type, owner_id, deleted_at)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
		`CREATE TABLE IF NOT EXISTS cloud_profiles (
			id CHAR(36) PRIMARY KEY,
			owner_type ENUM('personal','organization') NOT NULL,
			owner_id CHAR(36) NOT NULL,
			group_id CHAR(36) NULL,
			name VARCHAR(160) NOT NULL,
			notes TEXT NULL,
			platform_tag VARCHAR(64) NULL,
			platform_site_id VARCHAR(64) NULL,
			tags_json JSON NOT NULL,
			favorite BOOLEAN NOT NULL DEFAULT FALSE,
			display_order INT NOT NULL DEFAULT 0,
			kernel VARCHAR(32) NOT NULL DEFAULT 'chromium-patched',
			kernel_version VARCHAR(64) NULL,
			fingerprint_json JSON NOT NULL,
			appearance_json JSON NULL,
			startup_urls_json JSON NOT NULL,
			proxy_id CHAR(36) NULL,
			proxy_upstream_ids_json JSON NOT NULL,
			backup_proxy_id CHAR(36) NULL,
			backup_proxy_upstream_ids_json JSON NOT NULL,
			proxy_failover_json JSON NULL,
			proxy_resource_routes_json JSON NOT NULL,
			revision BIGINT NOT NULL DEFAULT 1,
			billing_status ENUM('active','frozen') NOT NULL DEFAULT 'active',
			last_used_at DATETIME(3) NULL,
			deleted_at DATETIME(3) NULL,
			created_at DATETIME(3) NOT NULL,
			updated_at DATETIME(3) NOT NULL,
			INDEX idx_cloud_profile_owner (owner_type, owner_id, deleted_at, display_order),
			INDEX idx_cloud_profile_group (owner_type, owner_id, group_id)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
		`CREATE TABLE IF NOT EXISTS cloud_accounts (
			id CHAR(36) PRIMARY KEY,
			owner_type ENUM('personal','organization') NOT NULL,
			owner_id CHAR(36) NOT NULL,
			profile_id CHAR(36) NOT NULL,
			label VARCHAR(160) NOT NULL,
			site_origin VARCHAR(255) NOT NULL,
			username_masked VARCHAR(255) NOT NULL,
			secret_ciphertext LONGTEXT NOT NULL,
			secret_wrapped_key TEXT NOT NULL,
			secret_iv TEXT NOT NULL,
			key_version INT NOT NULL DEFAULT 1,
			has_password BOOLEAN NOT NULL DEFAULT FALSE,
			has_totp BOOLEAN NOT NULL DEFAULT FALSE,
			has_passkey BOOLEAN NOT NULL DEFAULT FALSE,
			last_autofilled_at DATETIME(3) NULL,
			deleted_at DATETIME(3) NULL,
			created_at DATETIME(3) NOT NULL,
			updated_at DATETIME(3) NOT NULL,
			INDEX idx_cloud_account_owner (owner_type, owner_id, profile_id, deleted_at)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
		`CREATE TABLE IF NOT EXISTS cloud_rpa_workflows (
			id CHAR(36) PRIMARY KEY,
			owner_type ENUM('personal','organization') NOT NULL,
			owner_id CHAR(36) NOT NULL,
			name VARCHAR(160) NOT NULL,
			description TEXT NULL,
			version INT NOT NULL DEFAULT 1,
			definition_json JSON NOT NULL,
			deleted_at DATETIME(3) NULL,
			created_at DATETIME(3) NOT NULL,
			updated_at DATETIME(3) NOT NULL,
			INDEX idx_cloud_rpa_owner (owner_type, owner_id, deleted_at)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
	}},
	{ID: 10, Name: "cloud_leases_and_audit", Statements: []string{
		`CREATE TABLE IF NOT EXISTS cloud_profile_leases (
			profile_id CHAR(36) PRIMARY KEY,
			owner_type ENUM('personal','organization') NOT NULL,
			owner_id CHAR(36) NOT NULL,
			holder_user_id CHAR(36) NOT NULL,
			holder_display_name VARCHAR(120) NOT NULL,
			holder_device_id CHAR(36) NOT NULL,
			holder_device_name VARCHAR(120) NOT NULL,
			lease_token_hash CHAR(64) NOT NULL,
			profile_revision BIGINT NOT NULL DEFAULT 1,
			acquired_at DATETIME(3) NOT NULL,
			heartbeat_at DATETIME(3) NOT NULL,
			expires_at DATETIME(3) NOT NULL,
			status ENUM('active','revoked') NOT NULL DEFAULT 'active',
			INDEX idx_cloud_lease_owner (owner_type, owner_id, status, expires_at)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
		`CREATE TABLE IF NOT EXISTS cloud_audit_events (
			id CHAR(36) PRIMARY KEY,
			owner_type ENUM('personal','organization') NOT NULL,
			owner_id CHAR(36) NOT NULL,
			actor_user_id CHAR(36) NULL,
			actor_display_name VARCHAR(120) NOT NULL,
			action VARCHAR(80) NOT NULL,
			target_type VARCHAR(40) NOT NULL,
			target_id CHAR(36) NULL,
			detail VARCHAR(500) NOT NULL,
			metadata_json JSON NULL,
			prev_hash CHAR(64) NOT NULL,
			event_hash CHAR(64) NOT NULL,
			created_at DATETIME(3) NOT NULL,
			INDEX idx_cloud_audit_owner (owner_type, owner_id, created_at)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
	}},
	{ID: 11, Name: "cloud_profile_state_snapshots", Statements: []string{
		`CREATE TABLE IF NOT EXISTS cloud_profile_states (
			owner_type ENUM('personal','organization') NOT NULL,
			owner_id CHAR(36) NOT NULL,
			profile_id CHAR(36) NOT NULL,
			generation BIGINT NOT NULL,
			device_id CHAR(36) NOT NULL,
			device_name VARCHAR(120) NOT NULL,
			reason ENUM('close','manual','restore') NOT NULL DEFAULT 'close',
			cookie_count INT NOT NULL DEFAULT 0,
			origin_count INT NOT NULL DEFAULT 0,
			opfs_file_count INT NOT NULL DEFAULT 0,
			open_tab_count INT NOT NULL DEFAULT 0,
			plaintext_bytes BIGINT NOT NULL DEFAULT 0,
			ciphertext LONGTEXT NOT NULL,
			wrapped_key TEXT NOT NULL,
			iv TEXT NOT NULL,
			key_version INT NOT NULL DEFAULT 1,
			payload_hash CHAR(64) NOT NULL,
			captured_at DATETIME(3) NOT NULL,
			created_at DATETIME(3) NOT NULL,
			PRIMARY KEY (owner_type, owner_id, profile_id, generation),
			INDEX idx_cloud_state_latest (owner_type, owner_id, profile_id, generation DESC)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
	}},
	{ID: 12, Name: "cloud_publish_tasks", Statements: []string{
		`CREATE TABLE IF NOT EXISTS cloud_publish_tasks (
			id CHAR(36) PRIMARY KEY,
			workspace_id CHAR(36) NOT NULL,
			profile_id CHAR(36) NOT NULL,
			source_product ENUM('lankun','shopro','shadowedge') NOT NULL,
			external_job_id VARCHAR(128) NULL,
			idempotency_key VARCHAR(128) NOT NULL,
			platform VARCHAR(32) NOT NULL DEFAULT 'tiktok',
			payload_json JSON NOT NULL,
			schedule_at DATETIME(3) NOT NULL,
			status ENUM('queued','claimed','uploading','needs_human_action','succeeded','failed','cancelled') NOT NULL DEFAULT 'queued',
			assigned_device_id CHAR(36) NULL,
			result_json JSON NULL,
			error_message VARCHAR(500) NULL,
			callback_url VARCHAR(512) NULL,
			created_by CHAR(36) NOT NULL,
			claimed_at DATETIME(3) NULL,
			completed_at DATETIME(3) NULL,
			created_at DATETIME(3) NOT NULL,
			updated_at DATETIME(3) NOT NULL,
			UNIQUE KEY uq_publish_idem (workspace_id, source_product, idempotency_key),
			INDEX idx_publish_dispatch (workspace_id, status, schedule_at),
			INDEX idx_publish_profile (profile_id, status)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
	}},
	{ID: 13, Name: "cloud_store_governance_and_grants", Statements: []string{
		`CREATE TABLE IF NOT EXISTS cloud_profile_governance (
			profile_id CHAR(36) PRIMARY KEY,
			owner_type ENUM('personal','organization') NOT NULL,
			owner_id CHAR(36) NOT NULL,
			account_protection TINYINT(1) NOT NULL DEFAULT 1,
			max_concurrent_users INT NOT NULL DEFAULT 1,
			updated_at DATETIME(3) NOT NULL,
			INDEX idx_cpg_owner (owner_type, owner_id)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
		`CREATE TABLE IF NOT EXISTS cloud_profile_grants (
			id CHAR(36) PRIMARY KEY,
			owner_type ENUM('personal','organization') NOT NULL,
			owner_id CHAR(36) NOT NULL,
			profile_id CHAR(36) NOT NULL,
			user_id CHAR(36) NOT NULL,
			include_additional_accounts TINYINT(1) NOT NULL DEFAULT 1,
			can_launch TINYINT(1) NOT NULL DEFAULT 1,
			can_edit TINYINT(1) NOT NULL DEFAULT 0,
			granted_by CHAR(36) NOT NULL,
			created_at DATETIME(3) NOT NULL,
			updated_at DATETIME(3) NOT NULL,
			UNIQUE KEY uq_cpg_grant (owner_type, owner_id, profile_id, user_id),
			INDEX idx_cpg_member (owner_type, owner_id, user_id)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
		`CREATE TABLE IF NOT EXISTS cloud_account_additional (
			id CHAR(36) PRIMARY KEY,
			owner_type ENUM('personal','organization') NOT NULL,
			owner_id CHAR(36) NOT NULL,
			profile_id CHAR(36) NOT NULL,
			label VARCHAR(120) NOT NULL,
			platform VARCHAR(64) NOT NULL DEFAULT '',
			login_url VARCHAR(512) NOT NULL DEFAULT '',
			username VARCHAR(255) NOT NULL DEFAULT '',
			secret_ciphertext TEXT NULL,
			totp_ciphertext TEXT NULL,
			account_protection TINYINT(1) NOT NULL DEFAULT 1,
			created_at DATETIME(3) NOT NULL,
			updated_at DATETIME(3) NOT NULL,
			INDEX idx_caa_profile (owner_type, owner_id, profile_id)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
	}},
	{ID: 14, Name: "cloud_team_security_and_device_approvals", Statements: []string{
		`CREATE TABLE IF NOT EXISTS cloud_security_policies (
			owner_type ENUM('personal','organization') NOT NULL,
			owner_id CHAR(36) NOT NULL,
			disable_devtools TINYINT(1) NOT NULL DEFAULT 1,
			url_blocklist_json JSON NOT NULL,
			url_allowlist_json JSON NOT NULL,
			dom_block_rules_json JSON NOT NULL,
			allowed_login_hours_json JSON NOT NULL,
			require_device_approval TINYINT(1) NOT NULL DEFAULT 0,
			updated_by CHAR(36) NOT NULL,
			updated_at DATETIME(3) NOT NULL,
			PRIMARY KEY (owner_type, owner_id)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
		`CREATE TABLE IF NOT EXISTS cloud_device_approvals (
			id CHAR(36) PRIMARY KEY,
			owner_type ENUM('personal','organization') NOT NULL,
			owner_id CHAR(36) NOT NULL,
			user_id CHAR(36) NOT NULL,
			device_id CHAR(36) NOT NULL,
			device_name VARCHAR(120) NOT NULL DEFAULT '',
			platform VARCHAR(32) NOT NULL DEFAULT '',
			status ENUM('pending','approved','rejected') NOT NULL DEFAULT 'pending',
			decided_by CHAR(36) NULL,
			decided_at DATETIME(3) NULL,
			created_at DATETIME(3) NOT NULL,
			UNIQUE KEY uq_cda_device (owner_type, owner_id, user_id, device_id),
			INDEX idx_cda_status (owner_type, owner_id, status)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
	}},
	{ID: 15, Name: "cloud_team_resources_locks_temp_grants_and_proxy_history", Statements: []string{
		`CREATE TABLE IF NOT EXISTS cloud_team_bookmarks (
			id CHAR(36) PRIMARY KEY,
			owner_type ENUM('personal','organization') NOT NULL,
			owner_id CHAR(36) NOT NULL,
			title VARCHAR(160) NOT NULL,
			url VARCHAR(1024) NOT NULL,
			folder VARCHAR(80) NOT NULL DEFAULT '',
			sort_order INT NOT NULL DEFAULT 0,
			created_at DATETIME(3) NOT NULL,
			updated_at DATETIME(3) NOT NULL,
			INDEX idx_ctb_owner (owner_type, owner_id, sort_order)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
		`CREATE TABLE IF NOT EXISTS cloud_team_extensions (
			id CHAR(36) PRIMARY KEY,
			owner_type ENUM('personal','organization') NOT NULL,
			owner_id CHAR(36) NOT NULL,
			name VARCHAR(160) NOT NULL,
			extension_id VARCHAR(128) NOT NULL,
			version VARCHAR(32) NOT NULL DEFAULT '',
			source_url VARCHAR(1024) NOT NULL DEFAULT '',
			enabled TINYINT(1) NOT NULL DEFAULT 1,
			created_at DATETIME(3) NOT NULL,
			updated_at DATETIME(3) NOT NULL,
			UNIQUE KEY uq_cte_ext (owner_type, owner_id, extension_id)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
		`CREATE TABLE IF NOT EXISTS cloud_profile_locks (
			profile_id CHAR(36) PRIMARY KEY,
			owner_type ENUM('personal','organization') NOT NULL,
			owner_id CHAR(36) NOT NULL,
			locked TINYINT(1) NOT NULL DEFAULT 0,
			reason VARCHAR(255) NOT NULL DEFAULT '',
			locked_by CHAR(36) NOT NULL,
			updated_at DATETIME(3) NOT NULL,
			INDEX idx_cpl_owner (owner_type, owner_id, locked)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
		`CREATE TABLE IF NOT EXISTS cloud_temp_grants (
			id CHAR(36) PRIMARY KEY,
			owner_type ENUM('personal','organization') NOT NULL,
			owner_id CHAR(36) NOT NULL,
			profile_id CHAR(36) NOT NULL,
			user_id CHAR(36) NOT NULL,
			reason VARCHAR(255) NOT NULL DEFAULT '',
			expires_at DATETIME(3) NOT NULL,
			revoked_at DATETIME(3) NULL,
			granted_by CHAR(36) NOT NULL,
			created_at DATETIME(3) NOT NULL,
			INDEX idx_ctg_lookup (owner_type, owner_id, profile_id, user_id, expires_at)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
		`CREATE TABLE IF NOT EXISTS cloud_profile_proxy_history (
			id CHAR(36) PRIMARY KEY,
			owner_type ENUM('personal','organization') NOT NULL,
			owner_id CHAR(36) NOT NULL,
			profile_id CHAR(36) NOT NULL,
			proxy_id CHAR(36) NOT NULL,
			proxy_label VARCHAR(160) NOT NULL DEFAULT '',
			exit_ip VARCHAR(64) NOT NULL DEFAULT '',
			bound_by CHAR(36) NOT NULL,
			bound_at DATETIME(3) NOT NULL,
			INDEX idx_cpph_profile (owner_type, owner_id, profile_id, bound_at DESC)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
	}},
	{ID: 16, Name: "cloud_device_marketplace_and_renewals", Statements: []string{
		`CREATE TABLE IF NOT EXISTS cloud_device_orders (
			id CHAR(36) PRIMARY KEY,
			owner_type ENUM('personal','organization') NOT NULL,
			owner_id CHAR(36) NOT NULL,
			sku_code VARCHAR(64) NOT NULL,
			tier VARCHAR(32) NOT NULL,
			region VARCHAR(64) NOT NULL,
			months INT NOT NULL DEFAULT 1,
			quantity INT NOT NULL DEFAULT 1,
			amount_cents BIGINT NOT NULL DEFAULT 0,
			status ENUM('paid','provisioned','failed','refunded') NOT NULL DEFAULT 'provisioned',
			auto_renew TINYINT(1) NOT NULL DEFAULT 0,
			proxy_ids_json JSON NOT NULL,
			created_by CHAR(36) NOT NULL,
			expires_at DATETIME(3) NOT NULL,
			created_at DATETIME(3) NOT NULL,
			INDEX idx_cdo_owner (owner_type, owner_id, created_at DESC)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
	}},
	{ID: 17, Name: "cloud_diagnostic_reports", Statements: []string{
		`CREATE TABLE IF NOT EXISTS cloud_diagnostic_reports (
			id CHAR(36) PRIMARY KEY,
			ticket_code VARCHAR(24) NOT NULL UNIQUE,
			owner_type ENUM('personal','organization') NOT NULL,
			owner_id CHAR(36) NOT NULL,
			user_id CHAR(36) NOT NULL,
			device_id CHAR(36) NOT NULL DEFAULT '',
			app_version VARCHAR(32) NOT NULL DEFAULT '',
			platform VARCHAR(32) NOT NULL DEFAULT '',
			user_note VARCHAR(500) NOT NULL DEFAULT '',
			payload_json LONGTEXT NOT NULL,
			expires_at DATETIME(3) NOT NULL,
			created_at DATETIME(3) NOT NULL,
			INDEX idx_cdr_owner (owner_type, owner_id, created_at DESC),
			INDEX idx_cdr_expires (expires_at)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
	}},
}
