import mysql, { type Pool, type ResultSetHeader, type RowDataPacket } from 'mysql2/promise';
import { config } from './config.js';

export function createDatabasePool(): Pool {
  if (!config.databaseUrl) throw new Error('DATABASE_URL 未配置');
  return mysql.createPool({
    uri: config.databaseUrl,
    connectionLimit: 10,
    charset: 'utf8mb4',
    supportBigNumbers: true,
    timezone: 'Z',
  });
}

const MIGRATIONS: Array<{ id: number; name: string; statements: string[] }> = [
  {
    id: 1,
    name: 'identity_and_personal_sync',
    statements: [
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
      `CREATE TABLE IF NOT EXISTS email_challenges (
        id CHAR(36) PRIMARY KEY,
        email VARCHAR(320) NOT NULL,
        purpose ENUM('verify-email','reset-password') NOT NULL,
        secret_hash CHAR(64) NOT NULL,
        attempts INT NOT NULL DEFAULT 0,
        created_at DATETIME(3) NOT NULL,
        expires_at DATETIME(3) NOT NULL,
        consumed_at DATETIME(3) NULL,
        INDEX idx_email_challenge (email, purpose, created_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
      `CREATE TABLE IF NOT EXISTS devices (
        id CHAR(36) PRIMARY KEY,
        user_id CHAR(36) NOT NULL,
        name VARCHAR(120) NOT NULL,
        platform VARCHAR(20) NOT NULL,
        public_key TEXT NULL,
        last_seen_at DATETIME(3) NOT NULL,
        created_at DATETIME(3) NOT NULL,
        revoked_at DATETIME(3) NULL,
        INDEX idx_device_user (user_id),
        CONSTRAINT fk_device_user FOREIGN KEY (user_id) REFERENCES users(id)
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
        status ENUM('pending','bound','failed') NOT NULL,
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
    ],
  },
  {
    id: 2,
    name: 'workspace_recovery_and_snapshot_base',
    statements: [
      'ALTER TABLE sync_workspace_state ADD COLUMN recovery_wrapped_key TEXT NULL',
      'ALTER TABLE sync_workspace_state ADD COLUMN recovery_key_hint VARCHAR(24) NULL',
      'ALTER TABLE sync_snapshots ADD COLUMN expected_base_change_seq BIGINT NOT NULL DEFAULT 0',
      'ALTER TABLE sync_objects MODIFY change_seq BIGINT NULL',
    ],
  },
  {
    id: 3,
    name: 'legacy_sync_resource_identifiers',
    statements: [
      'ALTER TABLE sync_objects MODIFY resource_id VARCHAR(128) NOT NULL',
    ],
  },
  {
    id: 4,
    name: 'account_managed_workspace_keys',
    statements: [
      "ALTER TABLE sync_workspace_state ADD COLUMN key_mode VARCHAR(16) NOT NULL DEFAULT 'account'",
      'ALTER TABLE sync_workspace_state ADD COLUMN managed_workspace_key TEXT NULL',
      "UPDATE sync_workspace_state SET key_mode='recovery' WHERE recovery_wrapped_key IS NOT NULL",
    ],
  },
];

interface MigrationRow extends RowDataPacket {
  id: number;
}

export async function migrateDatabase(pool: Pool): Promise<void> {
  await pool.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    id INT PRIMARY KEY, name VARCHAR(120) NOT NULL, applied_at DATETIME(3) NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
  const [rows] = await pool.query<MigrationRow[]>('SELECT id FROM schema_migrations');
  const applied = new Set(rows.map((row) => row.id));
  for (const migration of MIGRATIONS) {
    if (applied.has(migration.id)) continue;
    for (const statement of migration.statements) await pool.query(statement);
    await pool.execute<ResultSetHeader>(
      'INSERT INTO schema_migrations (id, name, applied_at) VALUES (?, ?, UTC_TIMESTAMP(3))',
      [migration.id, migration.name],
    );
  }
}
