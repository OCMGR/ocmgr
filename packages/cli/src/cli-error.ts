/** Dependency-free error envelope, including failures before command loading. */
import type { ErrorCode } from '@ocmgr/engine';

export const EXIT_CODES: Record<ErrorCode, number> = {
  FORBIDDEN: 2,
  USAGE: 2,
  CONFIG: 2,
  NOT_FOUND: 3,
  DATABASE: 4,
  CONNECTOR: 5,
  CONFLICT: 6,
  INTERNAL: 1,
};

export class CliError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly hint?: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'CliError';
  }

  get exitCode(): number {
    return EXIT_CODES[this.code];
  }

  toJSON(): { code: ErrorCode; message: string; hint?: string; details?: unknown } {
    return {
      code: this.code,
      message: this.message,
      ...(this.hint !== undefined ? { hint: this.hint } : {}),
      ...(this.details !== undefined ? { details: this.details } : {}),
    };
  }
}
