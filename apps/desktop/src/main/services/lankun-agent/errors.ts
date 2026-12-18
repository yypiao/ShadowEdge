import type { JsonRecord } from './protocol.js';

export type ExecutionOutcome = 'retry' | 'needs_attention' | 'result_unknown' | 'failed';

export class ExecutionFailure extends Error {
  constructor(
    readonly outcome: ExecutionOutcome,
    message: string,
    readonly code: string,
    readonly details: JsonRecord = {},
  ) {
    super(message);
    this.name = 'ExecutionFailure';
  }

  toErrorPayload(): JsonRecord {
    return {
      code: this.code,
      message: this.message,
      retryable: this.outcome === 'retry',
      details: this.details,
    };
  }
}
