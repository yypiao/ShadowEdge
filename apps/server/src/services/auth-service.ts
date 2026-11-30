import { randomUUID } from 'node:crypto';
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { ShadowEdgeError } from '@shadowedge/core';
import type { PersonalWorkspace, User } from '@shadowedge/core';
import { config } from '../config.js';
import type { Mailer } from './mailer.js';
import { hashPassword, randomToken, tokenHash, verificationCode, verifyPassword } from './security.js';

interface UserRow extends RowDataPacket {
  id: string;
  email: string;
  display_name: string;
  password_hash: string;
  status: User['status'];
  email_verified_at: Date | null;
  created_at: Date;
  updated_at: Date;
}
interface WorkspaceRow extends RowDataPacket { id: string; owner_user_id: string; created_at: Date }
interface SessionRow extends RowDataPacket {
  id: string; user_id: string; device_id: string; expires_at: Date; revoked_at: Date | null;
}
interface RefreshRow extends RowDataPacket {
  id: string; session_id: string; expires_at: Date; rotated_at: Date | null; reused_at: Date | null;
}
interface ChallengeRow extends RowDataPacket {
  id: string; email: string; secret_hash: string; attempts: number; expires_at: Date;
}
interface DeviceRow extends RowDataPacket { id: string; user_id: string }

export interface AuthGrant {
  sessionId: string;
  refreshToken: string;
  user: User;
  workspace: PersonalWorkspace;
  deviceId: string;
}
export interface DeviceInput { deviceId?: string; name: string; platform: 'windows' | 'macos' | 'linux' }

const iso = (value: Date): string => value.toISOString();
const expired = (value: Date): boolean => value.getTime() <= Date.now();
const toUser = (row: UserRow): User => ({
  id: row.id, email: row.email, displayName: row.display_name, status: row.status,
  emailVerifiedAt: row.email_verified_at ? iso(row.email_verified_at) : undefined,
  createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
});
const toWorkspace = (row: WorkspaceRow): PersonalWorkspace => ({
  id: row.id, ownerUserId: row.owner_user_id, createdAt: iso(row.created_at),
});

async function transaction<T>(pool: Pool, operation: (connection: PoolConnection) => Promise<T>): Promise<T> {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const result = await operation(connection);
    await connection.commit();
    return result;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

export class AuthService {
  constructor(private readonly pool: Pool, private readonly mailer: Mailer) {}

  async register(emailInput: string, displayName: string, password: string): Promise<{ verificationRequired: boolean }> {
    const email = emailInput.trim().toLowerCase();
    if (await this.userByEmail(email)) return { verificationRequired: config.requireEmailVerification };
    const passwordHash = hashPassword(password);
    try {
      await transaction(this.pool, async (connection) => {
        const userId = randomUUID();
        const workspaceId = randomUUID();
        await connection.execute<ResultSetHeader>(
          `INSERT INTO users (id,email,display_name,password_hash,status,email_verified_at,created_at,updated_at)
           VALUES (?,?,?,?,'active',IF(?=0,UTC_TIMESTAMP(3),NULL),UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))`,
          [userId, email, displayName.trim(), passwordHash, config.requireEmailVerification ? 1 : 0],
        );
        await connection.execute<ResultSetHeader>(
          'INSERT INTO personal_workspaces (id,owner_user_id,created_at) VALUES (?,?,UTC_TIMESTAMP(3))',
          [workspaceId, userId],
        );
        await connection.execute<ResultSetHeader>(
          'INSERT INTO sync_workspace_state (workspace_id,updated_at) VALUES (?,UTC_TIMESTAMP(3))', [workspaceId],
        );
      });
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ER_DUP_ENTRY') {
        return { verificationRequired: config.requireEmailVerification };
      }
      throw error;
    }
    if (config.requireEmailVerification) await this.sendChallenge(email, 'verify-email');
    return { verificationRequired: config.requireEmailVerification };
  }

  async verifyEmail(emailInput: string, code: string): Promise<string> {
    const email = emailInput.trim().toLowerCase();
    const verified = await transaction(this.pool, async (connection) => {
      if (!await this.consumeChallenge(connection, email, 'verify-email', code)) return false;
      await connection.execute<ResultSetHeader>(
        'UPDATE users SET email_verified_at=UTC_TIMESTAMP(3),updated_at=UTC_TIMESTAMP(3) WHERE email=? AND email_verified_at IS NULL',
        [email],
      );
      return true;
    });
    if (!verified) throw new ShadowEdgeError('E_VERIFICATION_CODE_INVALID', '验证码错误');
    const user = await this.userByEmail(email);
    if (!user?.emailVerifiedAt) throw new ShadowEdgeError('E_INVALID_CREDENTIALS', '邮箱验证失败');
    return user.emailVerifiedAt;
  }

  async resendVerification(emailInput: string): Promise<void> {
    const email = emailInput.trim().toLowerCase();
    const user = await this.userByEmail(email);
    if (user && !user.emailVerifiedAt) await this.sendChallenge(email, 'verify-email');
  }

  async forgotPassword(emailInput: string): Promise<void> {
    if (!config.smtpUrl) throw new ShadowEdgeError('E_AUTH_SERVICE_UNAVAILABLE', '密码找回邮件服务尚未配置', { retryable: true });
    const email = emailInput.trim().toLowerCase();
    if (await this.userByEmail(email)) await this.sendChallenge(email, 'reset-password');
  }

  async resetPassword(secret: string, newPassword: string): Promise<string> {
    const passwordHash = hashPassword(newPassword);
    return transaction(this.pool, async (connection) => {
      const [rows] = await connection.query<ChallengeRow[]>(
        `SELECT id,email,secret_hash,attempts,expires_at FROM email_challenges
         WHERE purpose='reset-password' AND consumed_at IS NULL AND secret_hash=?
         ORDER BY created_at DESC LIMIT 1 FOR UPDATE`, [tokenHash(secret)],
      );
      const challenge = rows[0];
      if (!challenge || expired(challenge.expires_at)) {
        throw new ShadowEdgeError('E_VERIFICATION_CODE_EXPIRED', '密码重置链接无效或已过期');
      }
      await connection.execute<ResultSetHeader>(
        'UPDATE users SET password_hash=?,updated_at=UTC_TIMESTAMP(3) WHERE email=?', [passwordHash, challenge.email],
      );
      await connection.execute<ResultSetHeader>(
        `UPDATE auth_sessions SET revoked_at=UTC_TIMESTAMP(3)
         WHERE user_id=(SELECT id FROM users WHERE email=?) AND revoked_at IS NULL`, [challenge.email],
      );
      await connection.execute<ResultSetHeader>(
        'UPDATE email_challenges SET consumed_at=UTC_TIMESTAMP(3) WHERE id=? AND consumed_at IS NULL', [challenge.id],
      );
      return new Date().toISOString();
    });
  }

  async login(emailInput: string, password: string, device: DeviceInput): Promise<AuthGrant> {
    const email = emailInput.trim().toLowerCase();
    const row = await this.userRowByEmail(email);
    if (!row || row.status !== 'active' || !verifyPassword(password, row.password_hash)) {
      throw new ShadowEdgeError('E_INVALID_CREDENTIALS', '邮箱或密码错误');
    }
    const user = toUser(row);
    if (config.requireEmailVerification && !user.emailVerifiedAt) {
      throw new ShadowEdgeError('E_EMAIL_NOT_VERIFIED', '请先完成邮箱验证');
    }
    let deviceId = device.deviceId ?? randomUUID();
    if (device.deviceId) {
      const [devices] = await this.pool.query<DeviceRow[]>('SELECT id,user_id FROM devices WHERE id=? LIMIT 1', [deviceId]);
      // 设备标识按账号隔离；同一台电脑登录另一个账号时创建新的逻辑设备。
      if (devices[0] && devices[0].user_id !== user.id) deviceId = randomUUID();
    }
    await this.pool.execute<ResultSetHeader>(
      `INSERT INTO devices (id,user_id,name,platform,last_seen_at,created_at)
       VALUES (?,?,?,?,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))
       ON DUPLICATE KEY UPDATE name=VALUES(name),platform=VALUES(platform),last_seen_at=UTC_TIMESTAMP(3),revoked_at=NULL`,
      [deviceId, user.id, device.name, device.platform],
    );
    return this.createSession(user.id, deviceId);
  }

  async refresh(refreshToken: string): Promise<AuthGrant> {
    const rotated = await transaction(this.pool, async (connection) => {
      const [rows] = await connection.query<RefreshRow[]>(
        'SELECT id,session_id,expires_at,rotated_at,reused_at FROM refresh_tokens WHERE token_hash=? LIMIT 1 FOR UPDATE',
        [tokenHash(refreshToken)],
      );
      const current = rows[0];
      if (!current) throw new ShadowEdgeError('E_AUTH_SESSION_EXPIRED', '登录会话无效，请重新登录');
      if (current.rotated_at || current.reused_at) {
        await connection.execute<ResultSetHeader>('UPDATE refresh_tokens SET reused_at=UTC_TIMESTAMP(3) WHERE id=?', [current.id]);
        await connection.execute<ResultSetHeader>('UPDATE auth_sessions SET revoked_at=UTC_TIMESTAMP(3) WHERE id=?', [current.session_id]);
        return { reused: true as const };
      }
      if (expired(current.expires_at)) throw new ShadowEdgeError('E_AUTH_SESSION_EXPIRED', '登录会话已过期，请重新登录');
      const [sessionRows] = await connection.query<SessionRow[]>(
        'SELECT id,user_id,device_id,expires_at,revoked_at FROM auth_sessions WHERE id=? LIMIT 1 FOR UPDATE', [current.session_id],
      );
      const session = sessionRows[0];
      if (!session || session.revoked_at || expired(session.expires_at)) {
        throw new ShadowEdgeError('E_AUTH_SESSION_EXPIRED', '登录会话已失效，请重新登录');
      }
      const nextToken = randomToken();
      await connection.execute<ResultSetHeader>('UPDATE refresh_tokens SET rotated_at=UTC_TIMESTAMP(3) WHERE id=?', [current.id]);
      await connection.execute<ResultSetHeader>(
        `INSERT INTO refresh_tokens (id,session_id,token_hash,created_at,expires_at)
         VALUES (?,?,?,UTC_TIMESTAMP(3),DATE_ADD(UTC_TIMESTAMP(3),INTERVAL ? SECOND))`,
        [randomUUID(), session.id, tokenHash(nextToken), config.refreshTokenSeconds],
      );
      return { sessionId: session.id, userId: session.user_id, deviceId: session.device_id, refreshToken: nextToken };
    });
    if ('reused' in rotated) throw new ShadowEdgeError('E_AUTH_SESSION_EXPIRED', '检测到登录令牌重复使用，会话已撤销');
    return this.grant(rotated.sessionId, rotated.userId, rotated.deviceId, rotated.refreshToken);
  }

  async logout(sessionId: string): Promise<void> {
    await this.pool.execute<ResultSetHeader>(
      'UPDATE auth_sessions SET revoked_at=UTC_TIMESTAMP(3) WHERE id=? AND revoked_at IS NULL', [sessionId],
    );
  }

  async assertSession(sessionId: string, userId: string): Promise<void> {
    const [rows] = await this.pool.query<SessionRow[]>(
      `SELECT id,user_id,device_id,expires_at,revoked_at FROM auth_sessions
       WHERE id=? AND user_id=? AND revoked_at IS NULL AND expires_at>UTC_TIMESTAMP(3) LIMIT 1`, [sessionId, userId],
    );
    if (!rows[0]) throw new ShadowEdgeError('E_AUTH_SESSION_EXPIRED', '登录会话已失效，请重新登录');
  }

  async me(userId: string): Promise<{ user: User; workspace: PersonalWorkspace }> {
    const [user, workspace] = await Promise.all([this.userById(userId), this.workspaceByUser(userId)]);
    if (!user || !workspace) throw new ShadowEdgeError('E_AUTH_REQUIRED', '账号或个人工作区不存在');
    return { user, workspace };
  }

  private async createSession(userId: string, deviceId: string): Promise<AuthGrant> {
    const sessionId = randomUUID();
    const refreshToken = randomToken();
    await transaction(this.pool, async (connection) => {
      await connection.execute<ResultSetHeader>(
        `INSERT INTO auth_sessions (id,user_id,device_id,created_at,expires_at)
         VALUES (?,?,?,UTC_TIMESTAMP(3),DATE_ADD(UTC_TIMESTAMP(3),INTERVAL ? SECOND))`,
        [sessionId, userId, deviceId, config.refreshTokenSeconds],
      );
      await connection.execute<ResultSetHeader>(
        `INSERT INTO refresh_tokens (id,session_id,token_hash,created_at,expires_at)
         VALUES (?,?,?,UTC_TIMESTAMP(3),DATE_ADD(UTC_TIMESTAMP(3),INTERVAL ? SECOND))`,
        [randomUUID(), sessionId, tokenHash(refreshToken), config.refreshTokenSeconds],
      );
    });
    return this.grant(sessionId, userId, deviceId, refreshToken);
  }

  private async grant(sessionId: string, userId: string, deviceId: string, refreshToken: string): Promise<AuthGrant> {
    const { user, workspace } = await this.me(userId);
    return { sessionId, refreshToken, user, workspace, deviceId };
  }

  private async sendChallenge(email: string, purpose: 'verify-email' | 'reset-password'): Promise<void> {
    const secret = purpose === 'verify-email' ? verificationCode() : randomToken();
    await this.pool.execute<ResultSetHeader>(
      `INSERT INTO email_challenges (id,email,purpose,secret_hash,created_at,expires_at)
       VALUES (?,?,?,?,UTC_TIMESTAMP(3),DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 10 MINUTE))`,
      [randomUUID(), email, purpose, tokenHash(secret)],
    );
    const subject = purpose === 'verify-email' ? 'ShadowEdge 邮箱验证码' : 'ShadowEdge 密码重置';
    const text = purpose === 'verify-email'
      ? `你的验证码是 ${secret}，10 分钟内有效。`
      : `你的密码重置令牌是 ${secret}，10 分钟内有效。`;
    await this.mailer.send(email, subject, text);
  }

  private async consumeChallenge(
    connection: PoolConnection, email: string, purpose: 'verify-email', secret: string,
  ): Promise<boolean> {
    const [rows] = await connection.query<ChallengeRow[]>(
      `SELECT id,email,secret_hash,attempts,expires_at FROM email_challenges
       WHERE email=? AND purpose=? AND consumed_at IS NULL ORDER BY created_at DESC LIMIT 1 FOR UPDATE`, [email, purpose],
    );
    const challenge = rows[0];
    if (!challenge || expired(challenge.expires_at)) {
      throw new ShadowEdgeError('E_VERIFICATION_CODE_EXPIRED', '验证码已过期，请重新发送');
    }
    if (challenge.attempts >= 5 || challenge.secret_hash !== tokenHash(secret)) {
      await connection.execute<ResultSetHeader>('UPDATE email_challenges SET attempts=attempts+1 WHERE id=?', [challenge.id]);
      return false;
    }
    await connection.execute<ResultSetHeader>(
      'UPDATE email_challenges SET consumed_at=UTC_TIMESTAMP(3) WHERE id=? AND consumed_at IS NULL', [challenge.id],
    );
    return true;
  }

  private async userRowByEmail(email: string): Promise<UserRow | undefined> {
    const [rows] = await this.pool.query<UserRow[]>('SELECT * FROM users WHERE email=? LIMIT 1', [email]);
    return rows[0];
  }
  private async userByEmail(email: string): Promise<User | undefined> {
    const row = await this.userRowByEmail(email);
    return row ? toUser(row) : undefined;
  }
  private async userById(id: string): Promise<User | undefined> {
    const [rows] = await this.pool.query<UserRow[]>('SELECT * FROM users WHERE id=? LIMIT 1', [id]);
    return rows[0] ? toUser(rows[0]) : undefined;
  }
  private async workspaceByUser(userId: string): Promise<PersonalWorkspace | undefined> {
    const [rows] = await this.pool.query<WorkspaceRow[]>('SELECT * FROM personal_workspaces WHERE owner_user_id=? LIMIT 1', [userId]);
    return rows[0] ? toWorkspace(rows[0]) : undefined;
  }
}
