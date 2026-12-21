import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { dirname } from 'node:path';
import type { JsonRecord } from './protocol.js';
import { isRecord } from './protocol.js';

export interface PendingEvent {
  clientEventId: string;
  type: string;
  payload: JsonRecord;
}

export interface ExecutionStateData {
  executionId: string;
  phase: string;
  bridgeRunId: string;
  bridgeStartAuthorized: boolean;
  finalClickPermitGranted: boolean;
  guardPort: number;
  guardToken: string;
  pendingEvents: PendingEvent[];
  completeAcked: boolean;
  stateReadError?: boolean;
  walMissing?: boolean;
  [key: string]: unknown;
}

export class ExecutionWal {
  readonly directory: string;
  private readonly statePath: string;
  private data: ExecutionStateData;

  private constructor(directory: string, data: ExecutionStateData) {
    this.directory = directory;
    this.statePath = join(directory, 'state.json');
    this.data = data;
  }

  static create(root: string, executionId: string): ExecutionWal {
    const directory = join(root, executionId);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    return ExecutionWal.load(directory, executionId);
  }

  static load(directory: string, executionId: string, recovering = false): ExecutionWal {
    const path = join(directory, 'state.json');
    let data: ExecutionStateData;
    if (existsSync(path)) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
        if (!isRecord(parsed)) throw new Error('state is not an object');
        data = normalizeState(parsed, executionId);
      } catch {
        data = normalizeState({ phase: 'state_corrupt', stateReadError: true }, executionId);
      }
    } else {
      data = normalizeState(recovering ? { walMissing: true } : {}, executionId);
    }
    const wal = new ExecutionWal(directory, data);
    wal.save();
    return wal;
  }

  get value(): ExecutionStateData {
    return { ...this.data, pendingEvents: this.data.pendingEvents.map((event) => ({ ...event })) };
  }

  get bridgeRunId(): string {
    return this.data.bridgeRunId;
  }

  get pendingEvents(): PendingEvent[] {
    return this.data.pendingEvents.map((event) => ({ ...event, payload: { ...event.payload } }));
  }

  update(patch: Partial<ExecutionStateData>): void {
    this.data = { ...this.data, ...patch };
    this.save();
  }

  queueEvent(type: string, payload: JsonRecord): PendingEvent {
    const event: PendingEvent = {
      clientEventId: `${this.data.executionId}-${randomUUID().replace(/-/g, '')}`,
      type,
      payload: { ...payload },
    };
    this.data.pendingEvents = [...this.data.pendingEvents, event].slice(-200);
    this.save();
    return event;
  }

  markEventSent(clientEventId: string): void {
    this.data.pendingEvents = this.data.pendingEvents.filter(
      (event) => event.clientEventId !== clientEventId,
    );
    this.save();
  }

  saveCommand(command: unknown): void {
    const path = join(this.directory, 'command.json');
    writePrivateJson(path, command);
  }

  loadCommand(): unknown {
    const path = join(this.directory, 'command.json');
    if (!existsSync(path)) return undefined;
    return JSON.parse(readFileSync(path, 'utf8')) as unknown;
  }

  saveComplete(payload: JsonRecord): void {
    writePrivateJson(join(this.directory, 'complete.json'), payload);
  }

  loadComplete(): JsonRecord | undefined {
    const path = join(this.directory, 'complete.json');
    if (!existsSync(path)) return undefined;
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
      return isRecord(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }

  get sourcePath(): string {
    return join(this.directory, 'source.mp4');
  }

  removeDownloadedVideo(): void {
    rmSync(this.sourcePath, { force: true });
  }

  removeGenerationImages(): void {
    rmSync(join(this.directory, 'images'), { recursive: true, force: true });
  }

  private save(): void {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    writePrivateJson(this.statePath, this.data);
  }
}

export function listExecutionDirectories(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(root, entry.name))
    .sort((left, right) => {
      try {
        return statSync(left).mtimeMs - statSync(right).mtimeMs;
      } catch {
        return left.localeCompare(right);
      }
    });
}

function normalizeState(value: JsonRecord, executionId: string): ExecutionStateData {
  const pending = Array.isArray(value.pendingEvents)
    ? value.pendingEvents.filter(isPendingEvent)
    : [];
  return {
    ...value,
    executionId: typeof value.execution_id === 'string'
      ? value.execution_id
      : executionId,
    phase: typeof value.phase === 'string' ? value.phase : 'claimed',
    bridgeRunId: typeof value.bridge_run_id === 'string'
      ? value.bridge_run_id
      : typeof value.bridgeRunId === 'string' ? value.bridgeRunId : '',
    bridgeStartAuthorized: value.bridge_start_authorized === true ||
      value.bridgeStartAuthorized === true,
    finalClickPermitGranted: value.final_click_permit_granted === true ||
      value.finalClickPermitGranted === true,
    guardPort: typeof value.guard_port === 'number'
      ? value.guard_port
      : typeof value.guardPort === 'number' ? value.guardPort : 0,
    guardToken: typeof value.guard_token === 'string'
      ? value.guard_token
      : typeof value.guardToken === 'string' ? value.guardToken : '',
    pendingEvents: pending,
    completeAcked: value.complete_acked === true || value.completeAcked === true,
  };
}

function isPendingEvent(value: unknown): value is PendingEvent {
  if (!isRecord(value)) return false;
  return typeof value.clientEventId === 'string' &&
    typeof value.type === 'string' && isRecord(value.payload);
}

function writePrivateJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renamePrivate(temporary, path);
  try { chmodSync(path, 0o600); } catch { /* Windows 不支持 POSIX 权限。 */ }
}

function renamePrivate(from: string, to: string): void {
  // rename 在 Windows 上可能不能覆盖已有文件；先删除临时目标的旧副本。
  rmSync(to, { force: true });
  renameSync(from, to);
}
