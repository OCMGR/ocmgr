import { instrumentPool } from '@ocmgr/telemetry';
/**
 * `db.tenant(workspaceId, tx => …)` — the only handle on tenant tables (ADR 0004).
 *
 * Inside the callback the connection runs as `ocmgr_app` (no BYPASSRLS,
 * DML grants only) with `app.workspace_id` set for the transaction, so every
 * tenant table filters itself and every insert defaults its `workspace_id`.
 * Both settings are transaction-local: they vanish at commit or rollback, so a
 * pooled connection never leaks a tenant into the next checkout.
 *
 * The 30 s statement timeout is repeated here with SET LOCAL because a per-role
 * setting (`ALTER ROLE ocmgr_app SET …`) is only applied at login, and
 * `ocmgr_app` never logs in.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { ExtractTablesWithRelations } from 'drizzle-orm';
import { sql } from 'drizzle-orm';
import type { NodePgQueryResultHKT } from 'drizzle-orm/node-postgres';
import type { PgTransaction } from 'drizzle-orm/pg-core';
import type { Pool, PoolClient } from 'pg';
import { databaseStatementTimeout } from './deadline.js';
import { currentJobAttempt, withJobAttemptTenantTransaction } from './job-attempt.js';
import { setRole } from './plan-recovery.js';
import { installPoolFailoverRecovery } from './pool-failover.js';
import { inTransaction } from './pool-transaction.js';
import { nameHotStatements, preparedStatementsEnabled } from './prepared.js';
import type * as schema from './schema/index.js';

export type Schema = typeof schema;

/** A drizzle transaction, whatever role it runs as. */
export type Tx = PgTransaction<NodePgQueryResultHKT, Schema, ExtractTablesWithRelations<Schema>>;

/** A drizzle transaction scoped to one workspace. */
export type TenantTx = Tx & {
  /** The canonical lowercase workspace UUID; the GUC holds the same value. */
  readonly workspaceId: string;
  /** Upgrade this checkout for a credential refresh across provider I/O. Busy callers
   * end their transaction and retry. Release after the transaction settles. */
  tryReserveCredentialRefresh?(): (() => void) | null;
};

/** Registered work runs only after the enclosing tenant transaction commits.
 * Savepoints share this context: callbacks must read committed state, since a
 * rolled-back savepoint can have registered one. Never capture uncommitted facts.
 */
type TenantCommitWork = {
  run: (tx: TenantTx) => Promise<void>;
  onError?: (error: unknown) => void;
};
const tenantCommitWork = new AsyncLocalStorage<TenantCommitWork[]>();
export function afterTenantCommit(
  work: (tx: TenantTx) => Promise<void>,
  onError?: (error: unknown) => void,
): void {
  const pending = tenantCommitWork.getStore();
  if (!pending) throw new Error('Post-commit work requires db.tenant()');
  pending.push({ run: work, ...(onError ? { onError } : {}) });
}

/** The graph commit succeeded. Its failure must not retry the transaction body. */
export class TenantPostCommitError extends Error {
  constructor(cause: unknown) {
    super('Tenant transaction committed, but post-commit work failed', { cause });
  }
}

export interface TenantDb {
  /**
   * How many of this pool's connections a side path may hold at once: a quarter,
   * and at least one ({@link toneLeaseSlots}). A path a stranger can drive (the
   * tracked-link redirect) waits for one of these instead of queueing on the
   * pool, where its flood would time every other request out at checkout.
   */
  sidePathSlots?(): number;
  /** Reserve both the guard's connection and its independent audit/authorization connection. */
  gatewayGuard?<T>(workspaceId: string, run: (guard: TenantTx) => Promise<T>): Promise<T | null>;
  /** Transient event locks; the callback's tenant transactions share the leased connection.
   * No transaction spans provider I/O. Missing support means tone fails closed. */
  toneLease?(
    workspaceId: string,
    eventIds: readonly string[],
    run: (db: TenantDb, eventIds: readonly string[]) => Promise<void>,
  ): Promise<void>;
  analyst<T>(workspaceId: string, fn: (tx: TenantTx) => Promise<T>): Promise<T>;
  /** Run `fn` in a transaction as `ocmgr_app` with `app.workspace_id = workspaceId`. */
  tenant<T>(workspaceId: string, fn: (tx: TenantTx) => Promise<T>): Promise<T>;
  /**
   * The same, as `ocmgr_redactor` (ADR 0016). The role's column-scoped
   * grants are the boundary: it may null observation values, profile attrs and
   * activity payloads and write an audit row, and it may not insert, delete or
   * re-file history. It may delete enrichment cache/request rows only (ADR 0027).
   * Use it only from `redactMember()`, and from `processInbound` to null the
   * transport copy of a delivery that is not community data (a Discourse
   * personal message) or records dropped for erased identities, using the
   * column-scoped transport grants from migration 0077.
   */
  redactor<T>(workspaceId: string, fn: (tx: TenantTx) => Promise<T>): Promise<T>;
  /**
   * An erasure: `redact` as `ocmgr_redactor`, then `finish` as `ocmgr_app`,
   * in one transaction. Neither role can do the other's part, and everything
   * commits or nothing does, so no restart can leave a person half erased and
   * no write can land between the two. For `redactMember()` alone.
   */
  erasure<T, U>(
    workspaceId: string,
    redact: (tx: TenantTx) => Promise<T>,
    finish: (tx: TenantTx, redacted: T) => Promise<U>,
  ): Promise<U>;
  /**
   * The one read that cannot name a workspace, because it is the read that
   * *finds* one: resolving a presented API key to the workspace it belongs to.
   * Runs as `ocmgr_key_resolver`, which can SELECT `api_keys` and nothing
   * else at all (migration 0011).
   */
  keyResolution<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  /**
   * The reads that cannot name a workspace, and for the same reason: they are
   * the reads that *find* the workspaces with work waiting. Runs as
   * `ocmgr_sweeper`, whose reads are column-scoped: event ids, ordering and
   * publication eligibility including queue ownership and delivery cutoff, never `payload`
   * (migrations 0037, 0117, 0119, 0125, 0126); segment ids and scheduling metadata,
   * never `definition` (migrations 0049, 0054).
   *
   * Vault checks also read only workspaces.id; native webhook resolution reads
   * connections.id/workspace_id only. Neither grant includes any key or config.
   *
   * Inbound recovery also reads delivery IDs, tenant IDs, timestamps and status.
   * Its retention operation may DELETE transport rows older than 14 days; a
   * restrictive RLS policy enforces the age boundary (ADR 0021). No payload read.
   * OAuth retention reads only oauth_states.id/expires_at and may DELETE attempts
   * expired more than 30 days ago, with the same restrictive age bound (ADR 0026).
   * It cannot read ciphertext, session IDs or state hashes, or UPDATE attempts.
   * IdP replay retention (ADR 0056) grants only EXECUTE on the fixed
   * prune_trusted_issuer_jtis() function: expired receipts, 1,000 per call.
   * No direct read, write or delete privilege on the pre-tenant auth table.
   * Sink receipt retention is the third of the same shape (migration 0092): five
   * columns of `sink_event_receipts`, and DELETE of a receipt more than 30 days
   * old, again bounded by a restrictive policy. Which receipts are settled is
   * decided in the tenant's own transaction and handed here as a list of ids.
   *
   * Successful delivery probes may register the singleton in
   * `ops.events_delivery_state` (migration 0171): INSERT(singleton) and SELECT
   * only. An invoker trigger chooses its timestamp from existing boundaries or
   * the database clock. The caller cannot supply, update or delete the cutoff.
   * This metadata contains no tenant row or payload and survives full backups.
   *
   * Tracked links (migration 0235, ADR 0046) add the one pre-tenant read a
   * redirect needs: which workspace holds a `(host, slug)`. The sweeper may
   * SELECT the host, slug and status columns of `link_hosts`, `link_slugs`
   * and `tracked_links`, plus the target and UTM columns a redirect needs
   * (never the note, the creator or a recipient), and is the only role that may EXECUTE `resolve_tracked_link`.
   * Slug availability uses the same read, before the tenant transaction.
   *
   * Instance apps (migration 0253, ADR 0026's amendment) need one more read:
   * which live connection holds a provider tenant (a GitHub installation), so a
   * webhook from the shared app address can be routed. Five columns of
   * `instance_app_installations`, SELECT only.
   *
   * Release A publication copying may execute ops.copy_outbound_publications_batch:
   * one fixed 1,000-row owner operation, under forced tenant RLS, with its cursor
   * committed atomically. No general ledger UPDATE or publication INSERT grant.
   *
   * Ledger retention additionally reads topic, commit order and reader metadata,
   * never payloads. It may delete events/publications older than 90 days, their
   * usage receipts after the three-day rollup window, and empty old commits.
   * Restrictive policies enforce age; a fixed 1,000-ID definer helper locks old
   * bodies and publication state without granting general UPDATE to the sweeper.
   *
   * Everything else a sweep does with the answer runs inside an ordinary
   * `db.tenant()` transaction. This is only how it learns which workspaces to
   * open one for.
   */
  sweeper<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  /** Alias of {@link sweeper} used by `events.sweep`. */
  eventSweep<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
}

export const APP_ROLE = 'ocmgr_app';
export const REDACTOR_ROLE = 'ocmgr_redactor';
export const KEY_RESOLVER_ROLE = 'ocmgr_key_resolver';
/** Cross-workspace discovery and restricted maintenance; see {@link TenantDb.sweeper}. */
export const SWEEPER_ROLE = 'ocmgr_sweeper';
/**
 * The role `packages/auth` connects as. Its grants cover the pre-tenant auth
 * tables and nothing else, which is what stands in for the row-level security
 * those tables cannot have (migration 0021). It is not reachable through
 * `TenantDb`: Better Auth owns its own pool, because it is the thing that runs
 * *before* a workspace is known.
 */
export const AUTH_ROLE = 'ocmgr_auth';
/**
 * The role a `pg_dump` reads as: NOLOGIN, read-only, BYPASSRLS where the
 * migrator was allowed to say so (migration 0042, ADR 0014). It is not
 * reachable through `TenantDb` either — `ocmgr backup` opens its own
 * connection and `SET ROLE`s to it. Keeping the role name here gives callers
 * one definition shared with the other database roles.
 */
export const BACKUP_ROLE = 'ocmgr_backup';
export const TENANT_STATEMENT_TIMEOUT = '30s';
/** ADR 0016 allows the redactor five minutes; a member's whole history is a lot of rows. */
export const REDACTOR_STATEMENT_TIMEOUT = '5min';
export const KEY_RESOLVER_STATEMENT_TIMEOUT = '5s';
export const SWEEPER_STATEMENT_TIMEOUT = '5s';

/** Shorter request budgets apply to every transaction opened by a nested read,
 * including the separate analyst handle. Async-local state never leaks to peers. */
const statementBudget = new AsyncLocalStorage<number>();
export function withStatementTimeout<T>(milliseconds: number, fn: () => Promise<T>): Promise<T> {
  if (!Number.isInteger(milliseconds) || milliseconds < 1 || milliseconds > 5000)
    throw new RangeError('Read statement timeout must be between 1 and 5000ms');
  return statementBudget.run(
    Math.min(milliseconds, statementBudget.getStore() ?? milliseconds),
    fn,
  );
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A workspace id is interpolated into `app.workspace_id`, which every policy
 * casts to uuid. Junk there is caught by the cast (fail-closed) but only as an
 * opaque error from whichever statement runs first, so it is checked up front.
 */
export function isWorkspaceId(value: string): boolean {
  return UUID_RE.test(value);
}

/**
 * Wrap a pool. The pool's login role must have been granted `ocmgr_app`
 * (migration 0000 grants it to the role that runs migrations).
 */
export function createDb(pool: Pool): TenantDb {
  return scopedDb(tolerateLostConnections(pool));
}

const tolerant = new WeakSet<Pool>();
/**
 * Keep a lost connection from ending the process.
 *
 * When the server ends a session — Postgres restarting under a running app,
 * a managed database's maintenance or failover, `pg_terminate_backend`,
 * `idle_session_timeout` — node-postgres reports it as an `error` *event*: on
 * the pool for an idle connection, and on the client itself for a checked-out
 * one, whose pool removes its own listener while it is lent out. An `error`
 * event with no listener is thrown from inside a socket callback. Without a
 * listener, a database restart would crash a long-lived process sharing the
 * pool instead of letting it reconnect on the next checkout.
 *
 * Nothing is lost by listening: the pool has already dropped an idle client,
 * a checked-out client's query rejects to its caller with the same error, and
 * that client is discarded when it is released, since it is no longer
 * queryable. Idempotent; call it on every pool a long-lived process holds.
 * Failover errors also evict idle siblings through one rate-limited helper;
 * 25006 requires a server read-only probe after release, outside a transaction,
 * so an intentional read-only transaction does not evict healthy connections.
 */
export function tolerateLostConnections(pool: Pool): Pool {
  instrumentPool(pool, (pool.options as { application_name?: string }).application_name ?? 'other');
  if (tolerant.has(pool)) return pool;
  tolerant.add(pool);
  installPoolFailoverRecovery(pool);
  pool.on('error', reportLostConnection);
  const prepare = preparedStatementsEnabled();
  pool.on('connect', (client) => {
    client.on('error', reportLostConnection);
    if (prepare) nameHotStatements(client);
  });
  return pool;
}

/*
 * Tolerated, not silent: one line on stderr per lost session, so a database
 * that keeps dropping connections shows up in the logs instead of only as
 * failed requests. The error's class and SQLSTATE or errno code only — its
 * message can carry a host, a port or a user, and stdout may be an MCP
 * transport. An idle client's error reaches both the client listener and the
 * pool's, so the same error object is reported once.
 */
const reported = new WeakSet<object>();
function reportLostConnection(err: unknown): void {
  if (typeof err === 'object' && err !== null) {
    if (reported.has(err)) return;
    reported.add(err);
  }
  const { name, code } = (typeof err === 'object' && err !== null ? err : {}) as {
    name?: unknown;
    code?: unknown;
  };
  const kind = typeof name === 'string' && /^\w{1,64}$/.test(name) ? name : 'Error';
  const tag = typeof code === 'string' && /^\w{1,32}$/.test(code) ? ` ${code}` : '';
  process.stderr.write(
    `ocmgr: a database connection was lost (${kind}${tag}); it is replaced on the next checkout\n`,
  );
}

/**
 * A tone lease parks one pooled connection, outside any transaction, for as
 * long as a judgment provider takes to answer: seconds, or tens of seconds
 * behind a `Retry-After`. Unbounded, a burst of webhooks, pushes or backfill
 * pages would park the whole pool on somebody else's network and starve every
 * HTTP request and job that shares it (`serve --embedded-worker` shares one).
 * So at most a quarter of the pool, and at least one connection, is ever
 * leased. A bounded number of callers wait for a slot without holding a
 * connection; past that the pass is skipped and the events stay unjudged,
 * which is the trade ADR 0038 already states for a pass that cannot run.
 */
export const TONE_LEASE_WAITERS_MAX = 64;
export function toneLeaseSlots(pool: Pool): number {
  const max = (pool as { options?: { max?: number } }).options?.max ?? 10;
  return Math.max(1, Math.floor(max / 4));
}

type LeaseKind = 'tone' | 'gateway';
type Release = () => void;
interface LeaseWaiter {
  kind: LeaseKind;
  grant: (release: Release) => void;
}

// One budget per physical pool, even when the API and worker construct separate
// handles. Reserve a gateway pair together before it can acquire any DB lock.
class ExternalCheckouts {
  private used = 0;
  private tones = 0;
  private readonly waiting: LeaseWaiter[] = [];

  constructor(private readonly pool: Pool) {}

  private fits(cost: number): boolean {
    const max = this.pool.options?.max ?? 10;
    // A two-client pool can run one gateway alone. A one-client pool can
    // still run one tone/refresh. Otherwise leave one ordinary checkout.
    return this.used + cost <= Math.max(1, max - 1) || (max === 2 && cost === 2 && this.used === 0);
  }

  private next(): number {
    // A tone already at its own quota need not stall unrelated work.
    return this.waiting.findIndex(
      (w) => w.kind !== 'tone' || this.tones < toneLeaseSlots(this.pool),
    );
  }

  private reserve(cost: number, tone: boolean): Release {
    this.used += cost;
    if (tone) this.tones++;
    return () => {
      this.used -= cost;
      if (tone) this.tones--;
      this.drain();
    };
  }

  private drain(): void {
    for (;;) {
      const index = this.next();
      const waiter = this.waiting[index];
      if (!waiter) return;
      const cost = waiter.kind === 'gateway' ? 2 : 1;
      // Do not let a stream of one-client requests overtake an eligible pair.
      if (!this.fits(cost)) return;
      this.waiting.splice(index, 1);
      waiter.grant(this.reserve(cost, waiter.kind === 'tone'));
    }
  }

  acquire(kind: LeaseKind): Promise<Release | null> {
    if (kind === 'gateway' && (this.pool.options?.max ?? 10) < 2) return Promise.resolve(null);
    if (this.waiting.filter((w) => w.kind === kind).length >= TONE_LEASE_WAITERS_MAX)
      return Promise.resolve(null);
    return new Promise((grant) => {
      this.waiting.push({ kind, grant });
      this.drain();
    });
  }

  // The caller already owns its transaction. Never queue a checked-out client:
  // OAuth's existing bounded retry releases the connection before it waits.
  tryRefresh(): Release | null {
    return this.next() === -1 && this.fits(1) ? this.reserve(1, false) : null;
  }
}

const externalCheckouts = new WeakMap<Pool, ExternalCheckouts>();
function checkoutBudget(pool: Pool): ExternalCheckouts {
  let budget = externalCheckouts.get(pool);
  if (!budget) {
    budget = new ExternalCheckouts(pool);
    externalCheckouts.set(pool, budget);
  }
  return budget;
}

// Authorization callbacks can enter through a different TenantDb on the same
// pool. Only this guard's awaited work may use its reserved companion client.
interface GatewayCompanion {
  pool: Pool;
  client?: PoolClient;
  idle: Promise<void>;
}
const gatewayCompanion = new AsyncLocalStorage<GatewayCompanion>();
const companionTransaction = new AsyncLocalStorage<PoolClient>();

type AuditAttribution = {
  via?: Record<string, unknown> | undefined;
  client?: { id: string; name?: string } | undefined;
};
const auditAttribution = new AsyncLocalStorage<AuditAttribution>();
export function withAuditAttribution<T>(attribution: AuditAttribution, run: () => T): T {
  return auditAttribution.run(attribution, run);
}
/** Propagate verified delegation to every tenant audit insert in this request. */
export function withAuditActorVia<T>(via: Record<string, unknown> | undefined, run: () => T): T {
  return withAuditAttribution({ via }, run);
}

function scopedDb(pool: Pool, leased?: PoolClient): TenantDb {
  const budget = checkoutBudget(pool);
  const countedRefresh = () => () => {};
  const tryRefresh = () => budget.tryRefresh();
  const root = {
    transaction: async <T>(fn: (tx: Tx) => Promise<T>) => {
      const reserved = gatewayCompanion.getStore();
      if (leased || reserved?.pool !== pool || !reserved.client)
        return inTransaction(pool, leased, fn);
      const client = reserved.client;
      if (companionTransaction.getStore() === client)
        throw new Error('Use the current transaction inside a gateway database callback.');
      // A callback may start independent access checks concurrently. Each needs
      // its own BEGIN through COMMIT, including its own transaction-local role.
      const work = reserved.idle.then(() =>
        companionTransaction.run(client, () => inTransaction(pool, client, fn)),
      );
      reserved.idle = work.then(
        () => {},
        () => {},
      );
      return work;
    },
  };
  const scoped = async <T>(
    role: string,
    timeout: string,
    workspaceId: string,
    fn: (tx: TenantTx) => Promise<T>,
    gatewayGuard = false,
    /** The role the transaction ends as, when `fn` changes it (`erasure`). */
    endRole = role,
  ): Promise<T> => {
    if (!isWorkspaceId(workspaceId)) {
      throw new TypeError(`workspaceId must be a uuid, got ${workspaceId}`);
    }
    // Match Postgres uuid::text so downstream string keys agree with DB/vault locks.
    workspaceId = workspaceId.toLowerCase();
    const pending: TenantCommitWork[] = [];
    const result = await withJobAttemptTenantTransaction(() =>
      root.transaction(async (tx) => {
        // Lock before dropping to the tenant role, on this SAME connection. A
        // reclaimed page cannot write through any helper, including catch paths
        // and post-commit work. The lock ends with this transaction.
        const attempt = currentJobAttempt();
        if (attempt) attempt.assert((await tx.execute(attempt.statement)).rows);
        // Role, statement timeout and workspace are transaction-local and share
        // one parameterised round trip; the role is set first, before any tenant
        // work (one fewer round trip per tenant transaction, ADR 0053).
        // setRole also folds in the metrics-only job application_name. Sweeper
        // and key-resolution system jobs use that same setup, with SET LOCAL scope.
        const attribution = auditAttribution.getStore();
        await setRole(
          tx,
          role,
          databaseStatementTimeout(
            statementBudget.getStore() === undefined ? timeout : `${statementBudget.getStore()}ms`,
          ),
          {
            'app.workspace_id': workspaceId,
            'app.workflows': process.env.OCMGR_WORKFLOWS !== 'off' ? 'on' : 'off',
            'app.actor_via': JSON.stringify(attribution?.via ?? null),
            'app.actor_client': attribution?.client ? JSON.stringify(attribution.client) : '',
          },
        );
        // A lease, guard or companion on this pool already counts its checkout.
        const companion = gatewayCompanion.getStore();
        const counted =
          leased ||
          gatewayGuard ||
          (companion?.pool === pool &&
            companion.client &&
            companion.client === companionTransaction.getStore());
        const result = await tenantCommitWork.run(pending, () =>
          fn(
            Object.assign(tx, {
              workspaceId,
              tryReserveCredentialRefresh: counted ? countedRefresh : tryRefresh,
            }) as TenantTx,
          ),
        );
        if (attempt) {
          // The row lock is still ours. A waiting heartbeat DELETE rechecks its
          // predicate against this committed version, so a long live write is
          // not failed when it releases the lock. now() would date the renewal
          // at BEGIN; use the database wall clock immediately before commit.
          // Keep the probe namespace in sync with both role changes. Omitting
          // the timeout preserves the transaction's existing statement budget.
          await setRole(tx, 'none');
          attempt.assert((await tx.execute(attempt.renew)).rows);
          // Deferred constraint triggers at COMMIT keep their tenant role.
          await setRole(tx, endRole);
        }
        return result;
      }),
    );
    for (const work of pending) {
      try {
        await scoped(endRole, timeout, workspaceId, work.run, gatewayGuard);
      } catch (cause) {
        if (!work.onError) throw new TenantPostCommitError(cause);
        try {
          work.onError(cause);
        } catch (reportingError) {
          throw new TenantPostCommitError(reportingError);
        }
      }
    }
    return result;
  };
  // No GUC, same as `keyResolution` and for the same reason: the workspace is
  // the answer, not the question.
  const sweeper = <T>(fn: (tx: Tx) => Promise<T>): Promise<T> =>
    root.transaction(async (tx) => {
      await setRole(tx, SWEEPER_ROLE, databaseStatementTimeout(SWEEPER_STATEMENT_TIMEOUT));
      return fn(tx);
    });
  return {
    sidePathSlots: () => toneLeaseSlots(pool),
    async gatewayGuard(workspaceId, run) {
      if (leased || gatewayCompanion.getStore()?.client) return null;
      const slot = await budget.acquire('gateway');
      if (!slot) return null;
      try {
        // Take the companion first, before the guard can hold a graph or server
        // lock. A writer waiting on that lock cannot take the last connection
        // needed for the guard's live access check or independent commit.
        const client = await pool.connect();
        const reserved: GatewayCompanion = { pool, client, idle: Promise.resolve() };
        try {
          return await scoped(
            APP_ROLE,
            TENANT_STATEMENT_TIMEOUT,
            workspaceId,
            (guard) => gatewayCompanion.run(reserved, () => run(guard)),
            true,
          );
        } finally {
          // Detached callbacks must never reach a session returned to the pool.
          delete reserved.client;
          await reserved.idle;
          client.release(client.getTransactionStatus() !== 'I');
        }
      } finally {
        slot();
      }
    },
    async toneLease(workspaceId, eventIds, run) {
      if (!isWorkspaceId(workspaceId) || eventIds.some((id) => !isWorkspaceId(id))) return;
      if (leased) return; // Never nest session leases.
      const slot = await budget.acquire('tone');
      if (slot === null) return;
      let client: PoolClient;
      try {
        client = await pool.connect();
      } catch (error) {
        slot();
        throw error;
      }
      const held: string[] = [];
      const ids: string[] = [];
      let clean = false;
      let completed = false;
      try {
        const candidates = [...new Set(eventIds.map((id) => id.toLowerCase()))].sort();
        const result = await client.query<{ id: string; key: string; locked: boolean }>(
          `select id, key, pg_try_advisory_lock(hashtextextended(key, 0)) as locked
           from (select id, $2::text || id as key from unnest($1::text[]) as ids(id)
                 order by id) candidates`,
          [candidates, `ocmgr:tone:${workspaceId.toLowerCase()}:`],
        );
        for (const row of result.rows) {
          if (row.locked) {
            held.push(row.key);
            ids.push(row.id);
          }
        }
        if (ids.length) await run(scopedDb(pool, client), ids);
        completed = true;
      } finally {
        try {
          if (held.length)
            await client.query(
              'select pg_advisory_unlock(hashtextextended(key, 0)) from unnest($1::text[]) as keys(key)',
              [held],
            );
          clean = completed;
        } finally {
          // Never return a session with uncertain lock ownership to the pool.
          client.release(!clean);
          slot();
        }
      }
    },
    analyst: (workspaceId, fn) =>
      scoped('ocmgr_analyst', '5s', workspaceId, async (tx) => {
        // Static SET statements use the simple protocol and run in order in
        // one round trip; no user input is interpolated into this batch. The
        // privacy setting needs a value: unset it is null, and the views then
        // count every organisation's people to decide whether to hide its name.
        await tx.execute(sql`set local transaction read only;
          set local default_transaction_read_only = on;
          set local work_mem = '16MB';
          set local search_path = analytics;
          set local ocmgr.agent_pseudonymous = 'off';
          set local timezone = 'UTC'`);
        return fn(tx);
      }),
    tenant: (workspaceId, fn) => scoped(APP_ROLE, TENANT_STATEMENT_TIMEOUT, workspaceId, fn),
    redactor: (workspaceId, fn) =>
      scoped(REDACTOR_ROLE, REDACTOR_STATEMENT_TIMEOUT, workspaceId, fn),
    // The five minutes hold for both parts: neither is worth less than the whole.
    erasure: (workspaceId, redact, finish) =>
      scoped(
        REDACTOR_ROLE,
        REDACTOR_STATEMENT_TIMEOUT,
        workspaceId,
        async (tx) => {
          const redacted = await redact(tx);
          await setRole(tx, APP_ROLE);
          return finish(tx, redacted);
        },
        false,
        APP_ROLE,
      ),
    keyResolution<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
      // No GUC: this transaction exists precisely because there is no workspace
      // yet. The role's single grant is what keeps that safe.
      return root.transaction(async (tx) => {
        await setRole(
          tx,
          KEY_RESOLVER_ROLE,
          databaseStatementTimeout(KEY_RESOLVER_STATEMENT_TIMEOUT),
        );
        return fn(tx);
      });
    },
    sweeper,
    eventSweep: sweeper,
  };
}
