/**
 * Name the statements a process keeps sending so Postgres can reuse their
 * plans on each connection (ADR 0053, "Planning").
 *
 * node-postgres sends a parameterised query as an unnamed statement, which the
 * server parses and plans every time. Under row-level security a point lookup
 * costs several times more to plan than to run, and a delivery sends about 160
 * statements. A named statement is parsed once per connection and, after five
 * executions, usually runs on a cached generic plan.
 *
 * Only texts this process has sent `MIN_SEEN` times are named, and at most
 * `MAX_NAMED` of them: drizzle writes `in ($1, $2, …)` lists and multi-row
 * `values` with one text per arity, and a name for each would grow every
 * session without bound. Counting is bounded too, at `MAX_TRACKED` texts.
 * Under pressure we discard the least recently used candidates. This lets a
 * statement first seen late in a worker's life earn a name, without losing
 * recent counts when a batch introduces many one-off arities. Counts halve
 * every 10,000 eligible executions. At capacity a hotter candidate replaces
 * the coldest name, at most twenty times in any minute. Each client frees its
 * retired server names before its next ordinary query, including transaction
 * control; a returning text can then safely reuse its digest name.
 * A text without parameters is named only when it is one
 * `select`, `with`, `insert`, `update` or `delete`: transaction control and
 * multi-statement text keep the simple protocol, which they need. Such a
 * statement has no parameters to plan around, so Postgres keeps its plan from
 * the first execution.
 * pg-boss's pool is covered too (`nameHotStatementsOnPool`): its fetch, send
 * and complete statements contribute to planning overhead, and it writes
 * the queue name into the fetch text, so each queue needs its own plan.
 *
 * Two server answers change the policy, because retrying will not:
 * - `0A000`, "cached plan must not change result type": a migration altered a
 *   column under a live session. Every name moves to a new generation, so each
 *   connection prepares the statement afresh and only the statements in flight
 *   fail.
 * - `26000`, a prepared statement that does not exist: something between this
 *   process and Postgres does not keep sessions (a pooler in transaction
 *   mode). Naming stops for the life of the process, and says so once.
 *
 * `OCMGR_DB_PREPARED_STATEMENTS=off` is the switch for an install that knows
 * it sits behind such a pooler.
 */
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { Pool, PoolClient } from 'pg';

export const PREPARED_MIN_SEEN = 5;
export const PREPARED_MAX_NAMED = 400;
export const PREPARED_MAX_TRACKED = 5000;
const MAX_TEXT_LENGTH = 16_384;

/** Explicit suffix for plan-recovery's probes and transaction-local settings.
 * Kept in the SQL so it survives drizzle and both client/pool query wrappers. */
export const PLAN_RECOVERY_UNNAMED = '/* ocmgr:plan-recovery */';

/** Normalize captured SQL for inspection, preserving the statement itself.
 * Execution must retain the suffix so recovery statements stay unnamed. */
export function withoutPlanRecoveryMarker(text: string): string {
  const trimmed = text.trimEnd();
  return trimmed.endsWith(PLAN_RECOVERY_UNNAMED)
    ? trimmed.slice(0, -PLAN_RECOVERY_UNNAMED.length).trimEnd()
    : text;
}

export const PREPARED_DECAY_INTERVAL = 10_000;
export const PREPARED_EVICTIONS_PER_MINUTE = 20;
const EVICTION_WINDOW_MS = 60_000;

type Named = { name: string; count: number; retired: boolean };
const named = new Map<string, Named>();
const names = new Map<string, Named>();
// Retirement is recorded on the allocation itself. Clients retain allocations
// only for names they sent, so there is no process-lifetime retired-name log.
let retirement = 0;
let uses = 0;
let evictions = 0;
let capLogged = false;
const evictionTimes: number[] = [];
// Insertion order is recency order. Only unnamed, promotable texts live here.
const candidates = new Map<string, number>();
let generation = 0;
let stopped = false;
let forgotten = 0;
let refusedAtCap = 0;

/** Process-local counts. Forgotten counts discarded candidate entries.
 * refusedAtCap counts unnamed executions after all name slots are taken. */
export function preparedStatementStats() {
  return {
    tracked: named.size + candidates.size,
    named: named.size,
    forgotten,
    refusedAtCap,
    evictions,
    stopped,
  };
}

export function preparedStatementsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OCMGR_DB_PREPARED_STATEMENTS !== 'off';
}

/** The name to send with this text, or undefined while it is not yet worth one. */
export function statementName(text: string): string | undefined {
  if (stopped || text.length > MAX_TEXT_LENGTH || text.endsWith(PLAN_RECOVERY_UNNAMED))
    return undefined;
  if (++uses % PREPARED_DECAY_INTERVAL === 0) {
    for (const entry of named.values()) entry.count /= 2;
    for (const [candidate, count] of candidates) candidates.set(candidate, count / 2);
  }
  const known = named.get(text);
  if (known !== undefined) {
    known.count += 1;
    return known.name;
  }

  const previous = candidates.get(text) ?? 0;
  if (candidates.has(text)) candidates.delete(text);
  else if (candidates.size + named.size >= PREPARED_MAX_TRACKED) {
    // Trim in batches so admitting a one-off text normally needs no scan.
    const retain = Math.floor(candidates.size / 2);
    for (const oldest of candidates.keys()) {
      candidates.delete(oldest);
      forgotten += 1;
      if (candidates.size <= retain) break;
    }
  }
  const count = previous + 1;
  candidates.set(text, count);
  if (named.size >= PREPARED_MAX_NAMED) {
    const now = performance.now();
    while (evictionTimes[0] !== undefined && now - evictionTimes[0] >= EVICTION_WINDOW_MS)
      evictionTimes.shift();
    let coldest: [string, Named] | undefined;
    if (count >= PREPARED_MIN_SEEN && evictionTimes.length < PREPARED_EVICTIONS_PER_MINUTE) {
      for (const entry of named)
        if (coldest === undefined || entry[1].count < coldest[1].count) coldest = entry;
    }
    if (coldest === undefined || coldest[1].count >= count) {
      refusedAtCap += 1;
      return undefined;
    }
    coldest[1].retired = true;
    retirement += 1;
    names.delete(coldest[1].name);
    named.delete(coldest[0]);
    evictionTimes.push(now);
    evictions += 1;
  }
  if (count < PREPARED_MIN_SEEN) return undefined;
  candidates.delete(text);
  const digest = createHash('sha256').update(text).digest('hex').slice(0, 20);
  const entry = { name: `o${generation}_${digest}`, count, retired: false };
  named.set(text, entry);
  names.set(entry.name, entry);
  if (named.size === PREPARED_MAX_NAMED && !capLogged) {
    capLogged = true;
    process.stderr.write(
      `ocmgr: ${PREPARED_MAX_NAMED} statements are named in this process; further statements will run unnamed unless hotter than a named statement\n`,
    );
    if (process.env.OCMGR_DB_PREPARED_DEBUG === '1') {
      const top = [...named].sort((a, b) => b[1].count - a[1].count).slice(0, 10);
      process.stderr.write(
        `ocmgr: top named statements: ${JSON.stringify(
          top.map(([text, entry]) => ({
            count: entry.count,
            text: text.replace(/\s+/g, ' ').slice(0, 160),
          })),
        )}\n`,
      );
    }
  }
  return entry.name;
}

const ONE_QUERY = /^\s*(?:select|with|insert|update|delete)\b/i;

/** Whether a text sent without parameters is one statement that has a plan to keep. */
export function nameableWithoutParameters(text: string): boolean {
  if (!ONE_QUERY.test(text)) return false;
  const end = text.indexOf(';');
  return end === -1 || text.slice(end + 1).trim() === '';
}

function noteFailure(error: unknown): void {
  const { code, message } = (typeof error === 'object' && error !== null ? error : {}) as {
    code?: unknown;
    message?: unknown;
  };
  if (code === '0A000' && typeof message === 'string' && message.includes('cached plan')) {
    generation += 1;
    // Keep popularity, but retire the old allocations on every client too.
    for (const [text, entry] of named) {
      entry.retired = true;
      names.delete(entry.name);
      const next = {
        ...entry,
        name: entry.name.replace(/^o\d+_/, `o${generation}_`),
        retired: false,
      };
      named.set(text, next);
      names.set(next.name, next);
    }
    retirement += 1;
    return;
  }
  if (code === '26000' && !stopped) {
    stopped = true;
    process.stderr.write(
      'ocmgr: the database does not keep prepared statements between queries (a pooler in transaction mode?); statements are no longer named. Set OCMGR_DB_PREPARED_STATEMENTS=off to skip the attempt\n',
    );
  }
}

type Query = (...args: unknown[]) => unknown;
type Callback = (error: unknown, result?: unknown) => void;
const patched = new WeakSet<object>();

/** Wrap one client's `query`. Idempotent; a submittable (a cursor, a stream) passes through. */
export function nameHotStatements(client: PoolClient): void {
  if (patched.has(client)) return;
  patched.add(client);
  // An earlier wrapper on this client (telemetry's) is kept; otherwise the
  // prototype's method is read at call time, so a test's spy on it still sees
  // every query.
  const own = Object.hasOwn(client, 'query') ? (client.query as unknown as Query) : undefined;
  const held = new Map<string, Named>();
  let checkedRetirement = retirement;
  let pending: Promise<unknown> | undefined;
  const parsed = () =>
    (client as unknown as { connection?: { parsedStatements?: Record<string, string> } }).connection
      ?.parsedStatements;

  const wrapped: Query = function (this: unknown, ...args: unknown[]) {
    const original = own ?? (Object.getPrototypeOf(client) as { query: Query }).query;
    // Submittables have their own return/event contract; leave it intact.
    if (typeof (args[0] as { submit?: unknown } | undefined)?.submit === 'function')
      return original.apply(this, args);
    const last = args[args.length - 1];
    const callback = typeof last === 'function' ? (last as Callback) : undefined;
    const queryArgs = callback === undefined ? args : args.slice(0, -1);

    const run = (forcePromise: boolean): { result: unknown; deferred: boolean } => {
      const [first, second] = queryArgs;
      let config: Record<string, unknown> | undefined;
      let values: unknown;
      if (typeof first === 'string') {
        config = { text: first };
        values = second;
      } else if (
        typeof first === 'object' &&
        first !== null &&
        typeof (first as { text?: unknown }).text === 'string' &&
        (first as { name?: unknown }).name === undefined
      ) {
        config = first as Record<string, unknown>;
        values = second ?? config.values;
      }
      const list = Array.isArray(values) ? values : undefined;
      const name =
        config !== undefined &&
        (values == null || list !== undefined) &&
        (list?.length || nameableWithoutParameters(config.text as string))
          ? statementName(config.text as string)
          : undefined;
      const allocation = name === undefined ? undefined : names.get(name);
      const text = typeof first === 'string' ? first : (first as { text?: string })?.text;
      // A failed transaction must be allowed to roll back before DEALLOCATE.
      // In particular a cached-plan error retires its entire generation.
      const rollback = /^\s*(?:rollback|commit|end|abort)\b/i.test(text ?? '');
      const retired: string[] = [];
      if (!stopped && !rollback && checkedRetirement !== retirement) {
        for (const [heldName, entry] of held) {
          if (!entry.retired) continue;
          if (Object.hasOwn(parsed() ?? {}, heldName)) retired.push(heldName);
          else held.delete(heldName);
        }
        if (retired.length === 0) checkedRetirement = retirement;
      }
      const send = (cb?: Callback): unknown => {
        // Another client can retire this allocation while cleanup is awaited.
        const useName = allocation !== undefined && !allocation.retired;
        if (useName) held.set(allocation.name, allocation);
        const sent = useName ? [{ ...config, name: allocation.name }, values] : queryArgs;
        if (cb !== undefined)
          return original.call(client, ...sent, (error: unknown, result?: unknown) => {
            if (error && useName) noteFailure(error);
            cb(error, result);
          });
        const result = original.apply(client, sent);
        if (typeof (result as { then?: unknown } | undefined)?.then !== 'function') return result;
        return (result as Promise<unknown>).catch((error: unknown) => {
          if (useName) noteFailure(error);
          throw error;
        });
      };
      if (retired.length === 0)
        return { result: send(forcePromise ? undefined : callback), deferred: forcePromise };
      const result = (async () => {
        for (const retiredName of retired) {
          // Names contain only our generation and hexadecimal digest. Delete
          // pg's cache only after the server confirms the deallocation.
          try {
            await original.call(client, `DEALLOCATE "${retiredName}"`);
          } catch (error) {
            noteFailure(error);
            throw error;
          }
          const cache = parsed();
          if (cache !== undefined) delete cache[retiredName];
          held.delete(retiredName);
        }
        // Rescan on the next call in case another client retired more names
        // during the awaits above. No overlap on this client's wire.
        return send();
      })();
      return { result, deferred: true };
    };

    const execution =
      pending === undefined
        ? run(false)
        : { result: pending.catch(() => undefined).then(() => run(true).result), deferred: true };
    if (!execution.deferred) return execution.result;
    const result = execution.result as Promise<unknown>;
    pending = result;
    const clear = () => {
      if (pending === result) pending = undefined;
    };
    void result.then(clear, clear);
    if (callback !== undefined) {
      void result.then(
        (value) => callback(null, value),
        (error) => callback(error),
      );
      return undefined;
    }
    return result;
  };
  (client as unknown as { query: Query }).query = wrapped;
}

/**
 * Name statements on a pool somebody else made (pg-boss's): the clients it
 * already holds, and each one it connects later. `_clients` is pg-pool's own
 * list; without it only later connections are covered.
 */
export function nameHotStatementsOnPool(pool: Pool, env: NodeJS.ProcessEnv = process.env): void {
  if (!preparedStatementsEnabled(env)) return;
  const held = (pool as unknown as { _clients?: unknown })._clients;
  if (Array.isArray(held)) for (const client of held) nameHotStatements(client as PoolClient);
  pool.on('connect', (client) => nameHotStatements(client));
}

/** Tests only: forget every text, name and failure. */
export function resetPreparedStatements(): void {
  for (const entry of named.values()) entry.retired = true;
  retirement += 1;
  named.clear();
  names.clear();
  uses = 0;
  evictions = 0;
  capLogged = false;
  evictionTimes.length = 0;
  candidates.clear();
  generation = 0;
  stopped = false;
  forgotten = 0;
  refusedAtCap = 0;
}
