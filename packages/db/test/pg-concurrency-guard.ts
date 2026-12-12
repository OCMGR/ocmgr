/**
 * Fails a test file when a query is sent to a client still executing one.
 *
 * pg 8 queues such a query and warns, once per process: "Calling client.query()
 * when the client is already executing a query is deprecated and will be
 * removed in pg@9.0". pg 9 refuses it. Every database-backed project lists
 * this file in `setupFiles`, so the warning fails the file that causes it.
 *
 * The warning alone is not enough: pg 8.23 emits it only when a query is sent
 * with one already *queued* behind the active one, so two
 * queries in flight on one client never warn, and `util.deprecate` warns once
 * per process, so only a file's first offence would be seen. The guard also
 * wraps `pg.Client.prototype.query` and records every query sent while the
 * client has one active or queued: the second query, not the third.
 */
import pg from 'pg';
import { afterAll, afterEach } from 'vitest';

export const PG_CONCURRENT_QUERY = /client\.query\(\) when the client is already executing a query/;

const SEEN = Symbol.for('ocmgr.test.pgConcurrentQueries');
const holder = process as typeof process & { [SEEN]?: string[] };
if (holder[SEEN] === undefined) {
  const seen: string[] = [];
  holder[SEEN] = seen;
  process.on('warning', (warning) => {
    if (warning.name === 'DeprecationWarning' && PG_CONCURRENT_QUERY.test(warning.message))
      seen.push(warning.stack ?? warning.message);
  });
}

/*
 * Once per module instance: a file that imports `pg` afresh gets a fresh
 * prototype, so the mark is on the prototype rather than on the process.
 */
const WRAPPED = Symbol.for('ocmgr.test.pgBusyQueryWrapped');
// `_activeQuery` rather than the `activeQuery` getter, which pg 8.23 deprecates.
type Busy = { _activeQuery?: unknown; _queryQueue?: unknown[] };
const proto = pg.Client.prototype as pg.Client & { [WRAPPED]?: true };
if (proto[WRAPPED] !== true) {
  const query = proto.query;
  proto.query = function (this: pg.Client, ...args: unknown[]) {
    const self = this as unknown as Busy;
    if (self._activeQuery || (self._queryQueue?.length ?? 0) > 0) {
      const first = args[0] as { text?: unknown } | string | undefined;
      const text = String(typeof first === 'string' ? first : first?.text).slice(0, 120);
      holder[SEEN]?.push(
        new Error(`query sent while the client was still executing another: ${text}`).stack ?? text,
      );
    }
    return (query as (...a: unknown[]) => unknown).apply(this, args);
  } as typeof query;
  proto[WRAPPED] = true;
}

/** The warnings seen since the last call, which it clears. Exported for the guard's own test. */
export function takePgConcurrentQueryWarnings(): string[] {
  return (holder[SEEN] ?? []).splice(0);
}

function check(): void {
  const seen = takePgConcurrentQueryWarnings();
  if (seen.length > 0)
    throw new Error(
      `pg: a query was sent to a client still executing another; await the first.\n${seen[0]}`,
    );
}

afterEach(async () => {
  // emitWarning delivers on the next tick.
  await new Promise((resolve) => setImmediate(resolve));
  check();
});
afterAll(async () => {
  await new Promise((resolve) => setImmediate(resolve));
  check();
});
