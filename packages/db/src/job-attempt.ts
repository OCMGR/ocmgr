/** Internal backfill lease: the queue row and tenant writes share one transaction. */
import { AsyncLocalStorage } from 'node:async_hooks';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

export interface JobAttempt {
  readonly schema: string;
  readonly name: string;
  readonly id: string;
  readonly retryCount: number;
  /** Lossless database text, not a JS Date (which drops microseconds). */
  readonly startedOn: string;
}

export class StaleJobAttemptError extends Error {
  constructor() {
    super('Backfill attempt no longer owns its job');
    this.name = 'StaleJobAttemptError';
  }
}

function scope(attempt: JobAttempt, refused: () => void) {
  if (!/^[a-z_][a-z0-9_]*$/.test(attempt.schema)) throw new Error('Invalid job schema');
  if (!['ingest.backfill_page', 'piece.backfill'].includes(attempt.name))
    throw new Error('Attempt fencing is restricted to backfill pages');
  if (!Number.isInteger(attempt.retryCount) || !attempt.startedOn)
    throw new Error('Backfill fetch omitted attempt metadata');
  const token = Object.freeze({ ...attempt });
  const statement = sql`select id from ${sql.identifier(token.schema)}.job
    where name = ${token.name} and id = ${token.id}::uuid and state = 'active'
      and retry_count = ${token.retryCount} and started_on = ${token.startedOn}::timestamptz
    for update`;
  const query = new PgDialect().sqlToQuery(statement);
  return {
    token,
    statement,
    query,
    assert(rows: readonly unknown[]) {
      if (rows.length === 1) return;
      refused();
      throw new StaleJobAttemptError();
    },
  };
}
const attempts = new AsyncLocalStorage<ReturnType<typeof scope>>();

/** Also inherited by late callbacks after their handler has timed out. */
export function withJobAttempt<T>(attempt: JobAttempt, refused: () => void, run: () => T): T {
  return attempts.run(scope(attempt, refused), run);
}

export function currentJobAttempt() {
  return attempts.getStore();
}
