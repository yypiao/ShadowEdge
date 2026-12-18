import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isRecord } from './protocol.js';

export interface AgentConfig {
  enabled: boolean;
  apiBase: string;
  deviceId: string;
  workspaceId: string;
  acceptingJobs: boolean;
  pollIntervalSec: number;
}

export const DEFAULT_API_BASE = 'http://127.0.0.1:5100';

export class AgentConfigStore {
  readonly path: string;
  private current: AgentConfig;
  private readFailed = false;

  constructor(dataDir: string) {
    this.path = join(dataDir, 'lankun-agent', 'agent.json');
    this.current = this.load();
  }

  get value(): AgentConfig {
    return { ...this.current };
  }

  get configurationError(): boolean {
    return this.readFailed;
  }

  update(patch: Partial<AgentConfig>): AgentConfig {
    const next = { ...this.current, ...patch };
    if (JSON.stringify(next) === JSON.stringify(this.current)) return this.value;
    this.current = next;
    this.save(this.current);
    this.readFailed = false;
    return this.value;
  }

  private load(): AgentConfig {
    const fallback: AgentConfig = {
      enabled: false,
      apiBase: DEFAULT_API_BASE,
      deviceId: '',
      workspaceId: '',
      acceptingJobs: true,
      pollIntervalSec: 8,
    };
    if (!existsSync(this.path)) return fallback;
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.path, 'utf8'));
      if (!isRecord(parsed)) {
        this.readFailed = true;
        return fallback;
      }
      return {
        enabled: parsed.enabled === true,
        apiBase: typeof parsed.apiBase === 'string' && parsed.apiBase
          ? parsed.apiBase : fallback.apiBase,
        deviceId: typeof parsed.deviceId === 'string' ? parsed.deviceId : '',
        workspaceId: typeof parsed.workspaceId === 'string' ? parsed.workspaceId : '',
        acceptingJobs: parsed.acceptingJobs !== false,
        pollIntervalSec: 8,
      };
    } catch {
      // 配置损坏不能阻断整个 JUNJIE IPC；保持关闭并允许用户重新开启、配对。
      this.readFailed = true;
      return fallback;
    }
  }

  private save(config: AgentConfig): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporary = `${this.path}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, this.path);
    try { chmodSync(this.path, 0o600); } catch { /* Windows 忽略 POSIX 权限。 */ }
  }
}
