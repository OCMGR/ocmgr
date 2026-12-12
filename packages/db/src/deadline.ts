import { AsyncLocalStorage } from 'node:async_hooks';

/** A monotonic deadline shared by checkout, BEGIN, statements and COMMIT. */
export interface DatabaseDeadline {
  remainingMs(): number;
  signal?: AbortSignal;
}
export class DatabaseDeadlineError extends Error {
  readonly code = 'ETIMEDOUT';
  constructor() {
    super('Database request deadline exceeded');
  }
}
const deadlines = new AsyncLocalStorage<DatabaseDeadline>();
export const currentDatabaseDeadline = () => deadlines.getStore();
/** Detached work has its own lifetime; do not inherit a request's cancellation. */
export function withoutDatabaseDeadline<T>(run: () => T): T {
  return deadlines.exit(run);
}
export function withDatabaseDeadline<T>(deadline: DatabaseDeadline, run: () => T): T {
  const parent = deadlines.getStore();
  return deadlines.run(
    {
      remainingMs: () => Math.min(deadline.remainingMs(), parent?.remainingMs() ?? Infinity),
      ...(deadline.signal || parent?.signal
        ? {
            signal: AbortSignal.any(
              [deadline.signal, parent?.signal].filter((s): s is AbortSignal => !!s),
            ),
          }
        : {}),
    },
    run,
  );
}

/** Apply the time left to role-local statement timeouts too (including sweepers). */
export function databaseStatementTimeout(fallback: string): string {
  const deadline = deadlines.getStore();
  if (!deadline) return fallback;
  const remaining = Math.floor(deadline.remainingMs());
  if (remaining < 1 || deadline.signal?.aborted) throw new DatabaseDeadlineError();
  // Preserve a caller's stricter statement cap while also bounding pre-retry reads.
  const milliseconds = fallback.endsWith('ms') ? Number.parseInt(fallback, 10) : 1000;
  return `${Math.min(milliseconds, 1000, remaining)}ms`;
}
