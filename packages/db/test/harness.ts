/**
 * Per-file database fixtures. Each call to `freshDatabase()` creates a new
 * database in the shared container, owned by a non-superuser `ocmgr_migrator`
 * login role. Its schema is migrated as that role — the same shape as
 * production, where the app's login role owns the tables and is subject to
 * FORCE ROW LEVEL SECURITY.
 */
// First, before any engine module reads the environment.
import './provider-egress-guard.js';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { inject } from 'vitest';
import { type LinkMeta, link } from '../src/cluster.js';
import { databasePool } from '../src/connection.js';
import { createHostingWriter, type HostingState } from '../src/hosting.js';
import { MIGRATIONS_FOLDER, runMigrations } from '../src/migrate.js';
import * as schema from '../src/schema/index.js';
import {
  type AdditionalWorkspaceInput,
  createAdditionalWorkspace,
  createSystemDb,
  createWorkspace,
  createWorkspaceWithOrganisation,
  type SystemDb,
  type WorkspaceInitializer,
} from '../src/system.js';
import { createDb, type TenantDb, type TenantTx } from '../src/tenant.js';
import {
  createFixtureDatabase,
  type FreshDatabaseOptions,
  MIGRATOR,
  MIGRATOR_PASSWORD,
  UNUSUAL_SETTINGS,
  withDatabase,
} from './fixture-database.js';

export { type FreshDatabaseOptions, MIGRATOR, MIGRATOR_PASSWORD, UNUSUAL_SETTINGS };

export interface TestDatabase {
  /** Superuser pool on the test database (bypasses RLS; for assertions only). */
  superuser: pg.Pool;
  /** Pool logged in as the non-superuser owner; what the app would use. */
  pool: pg.Pool;
  db: TenantDb;
  system: SystemDb;
  name: string;
  /** The owner's connection string, for a suite that needs a pool of its own. */
  url: string;
  /**
   * End both pools, wait up to `drainMs` (default {@link DRAIN_MS}) for every
   * other session on the database to leave, then drop it, forcing whatever
   * stayed.
   */
  close(options?: { drainMs?: number }): Promise<void>;
}

export const databaseUrl = (): string | null => inject('databaseUrl');

export async function freshDatabase(options: FreshDatabaseOptions = {}): Promise<TestDatabase> {
  const url = databaseUrl();
  if (url === null) throw new Error('no database; guard the suite with describe.skipIf');
  const name = await createFixtureDatabase(url, options, inject('cloneFixtures'));
  const ownerUrl = withDatabase(url, name, MIGRATOR, MIGRATOR_PASSWORD);
  const pool = databasePool({ connectionString: ownerUrl, max: 4 });
  const superuser = new pg.Pool({ connectionString: withDatabase(url, name), max: 2 });
  return {
    superuser,
    pool,
    db: createDb(pool),
    system: createSystemDb(pool),
    name,
    url: ownerUrl,
    async close({ drainMs = DRAIN_MS } = {}) {
      // `drop … with (force)` below ends every session still on this database
      // with FATAL 57P01, and some are still there when it runs: pg-pool's
      // end() resolves once it has *asked* its idle clients to end, not once
      // their backends have gone, and pg-boss's stop() waits ten milliseconds
      // for the same. A FATAL arriving on one of those clients reaches its
      // pool's idle listener, which re-emits it as the pool's `error`, and a
      // pool with no `error` listener throws it as Vitest's "unhandled error".
      // Expect that one code from our own pools while closing, wait for the
      // database's sessions to leave before forcing anything, and force only
      // what is still there after the wait.
      const terminated = (error: Error & { code?: string }) => {
        if (error.code !== ADMIN_SHUTDOWN) throw error;
      };
      pool.on('error', terminated);
      superuser.on('error', terminated);
      await pool.end();
      await superuser.end();
      const c = new pg.Client({ connectionString: url });
      await c.connect();
      try {
        await drainSessions(c, name, drainMs);
        await c.query(`drop database if exists ${name} with (force)`);
      } finally {
        await c.end();
      }
    },
  };
}

/** `terminating connection due to administrator command`. */
const ADMIN_SHUTDOWN = '57P01';
/** How long a closing database waits for its sessions before forcing them. */
const DRAIN_MS = 5_000;

/**
 * Wait until no session is connected to `database`, or until `ms` has passed.
 * A session still there afterwards is one its test never closed, and the
 * forced drop ends it.
 */
async function drainSessions(admin: pg.Client, database: string, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    const { rows } = await admin.query<{ n: number }>(
      'select count(*)::int as n from pg_stat_activity where datname = $1',
      [database],
    );
    if ((rows[0]?.n ?? 0) === 0 || Date.now() >= deadline) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

// ---------------------------------------------------------------------------
// Seeding
// ---------------------------------------------------------------------------

let seq = 0;
const next = (prefix: string) => `${prefix}-${++seq}`;

export async function seedWorkspace(
  system: SystemDb,
  slug = next('ws'),
  name = slug,
  initialize?: WorkspaceInitializer,
): Promise<string> {
  return createWorkspace(system, { name, slug }, initialize);
}

/**
 * A workspace whose outbound events include personal data
 * (`events_include_personal_data`). For suites about the organisation life
 * cycle, which name organisations by key and seed one-person ones: with the
 * setting off, those are announced and sent by id alone (ADR 0017's
 * amendment), and that gate has suites of its own.
 */
export async function seedWorkspaceWithPersonalData(system: SystemDb): Promise<string> {
  return seedWorkspace(system, undefined, undefined, (db, id) =>
    db.tenant(id, (tx) =>
      tx.execute(sql`
        insert into workspace_settings (privacy)
        values ('{"events_include_personal_data": true}'::jsonb)
        on conflict (workspace_id) do update
          set privacy = coalesce(workspace_settings.privacy, '{}'::jsonb) || excluded.privacy
      `),
    ),
  );
}

/**
 * A workspace somebody can sign in to: the tenant *and* the Better Auth
 * organisation that is it. Suites outside `packages/db` reach for this rather
 * than for `@ocmgr/db/system`, which stays import-restricted.
 */
export async function seedWorkspaceWithOrganisation(
  system: SystemDb,
  name: string,
  slug = next('ws'),
): Promise<string> {
  return createWorkspaceWithOrganisation(system, { name, slug });
}

export async function seedConnection(
  tx: TenantTx,
  kind: (typeof schema.SOURCE_KINDS)[number] = 'github',
): Promise<string> {
  // Named columns, not the schema's: upgrade tests seed at older migrations,
  // before every column the schema has now existed.
  const [row] = (
    await tx.execute<{ id: string }>(
      sql`insert into connections (kind, name) values (${kind}::source_kind, ${next('conn')}) returning id`,
    )
  ).rows;
  if (row === undefined) throw new Error('no connection row');
  return row.id;
}

export async function seedIngestRun(
  tx: TenantTx,
  connectionId: string,
  kind: (typeof schema.INGEST_RUN_KINDS)[number] = 'backfill',
): Promise<string> {
  const [row] = await tx
    .insert(schema.ingestRuns)
    .values({ connectionId, kind })
    .returning({ id: schema.ingestRuns.id });
  if (row === undefined) throw new Error('no ingest run row');
  return row.id;
}

export interface SeededIdentity {
  id: string;
  memberId: string;
  connectionId: string;
}

/** A member with one identity, optionally with `activity` activity events. */
export async function seedIdentity(
  tx: TenantTx,
  connectionId: string,
  options: { activity?: number; externalId?: string; id?: string; memberCreatedAt?: Date } = {},
): Promise<SeededIdentity> {
  // Plain SQL rather than the Drizzle table: the reconciliation tests seed a
  // database migrated only to a historical checkpoint, and an insert built
  // from the current schema names every column it knows — including ones
  // (`last_seen`, migration 0104) that do not exist there yet.
  const [m] = (
    await tx.execute<{ id: string }>(
      options.memberCreatedAt === undefined
        ? sql`insert into members default values returning id`
        : sql`insert into members (created_at) values (${options.memberCreatedAt}) returning id`,
    )
  ).rows;
  if (m === undefined) throw new Error('no member row');
  // Same reason for identities: keys_version (0315) postdates the checkpoints.
  const externalId = options.externalId ?? next('ext');
  const [i] = (
    await tx.execute<{ id: string }>(
      options.id === undefined
        ? sql`insert into identities (connection_id, source_kind, external_id, member_id)
            values (${connectionId}::uuid, 'github', ${externalId}, ${m.id}::uuid) returning id`
        : sql`insert into identities (id, connection_id, source_kind, external_id, member_id)
            values (${options.id}::uuid, ${connectionId}::uuid, 'github', ${externalId}, ${m.id}::uuid) returning id`,
    )
  ).rows;
  if (i === undefined) throw new Error('no identity row');
  const n = options.activity ?? 0;
  if (n > 0) {
    await tx.insert(schema.activityEvents).values(
      Array.from({ length: n }, () => ({
        connectionId,
        externalId: next('act'),
        identityId: i.id,
        type: 'message',
        // Reads leave out the future, by the database's clock, which can be behind.
        occurredAt: new Date(Date.now() - 60_000),
      })),
    );
  }
  return { id: i.id, memberId: m.id, connectionId };
}

export const systemActor = { type: 'system' } as const;
export const userActor = { type: 'user', id: 'u1' } as const;

export const linkMeta = (overrides: Partial<LinkMeta> = {}): LinkMeta => ({
  confidence: 0.99,
  method: 'deterministic:verified_email',
  createdBy: systemActor,
  ...overrides,
});

export async function linkPair(tx: TenantTx, a: string, b: string, overrides?: Partial<LinkMeta>) {
  return link(tx, a, b, linkMeta(overrides));
}

/** Member id of an identity as the database sees it. */
export async function memberOf(tx: TenantTx, identityId: string): Promise<string> {
  const [row] = await tx
    .select({ memberId: schema.identities.memberId })
    .from(schema.identities)
    .where(sql`${schema.identities.id} = ${identityId}`);
  if (row === undefined) throw new Error(`identity ${identityId} not visible`);
  return row.memberId;
}

/**
 * Assert a promise rejects with a database error whose text (drizzle wraps the
 * Postgres error as `cause`) matches `re`.
 */
export async function expectDbError(promise: Promise<unknown>, re: RegExp): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  if (caught === undefined) throw new Error(`expected rejection matching ${re}, but it resolved`);
  const messages: string[] = [];
  for (let e: unknown = caught; e instanceof Error; e = e.cause) messages.push(e.message);
  const text = messages.join('\n');
  if (!re.test(text)) throw new Error(`expected error matching ${re}, got:\n${text}`);
}

/** Run a query as the app role with the GUC deliberately unset. */
export async function asAppRoleWithoutTenant<T>(
  pool: pg.Pool,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query('set local role ocmgr_app');
    return await fn(client);
  } finally {
    await client.query('rollback').catch(() => undefined);
    client.release();
  }
}

/** Production creation path, exposed here so other test packages need no system import. */
export function seedAdditionalWorkspace(
  t: TestDatabase,
  input: AdditionalWorkspaceInput,
  env: NodeJS.ProcessEnv = {},
  pool: pg.Pool = t.pool,
) {
  return createAdditionalWorkspace(createSystemDb(pool), input, undefined, env);
}

/** Replace this instance's hosted state, as the control plane would. `null` clears it. */
export async function setHosting(
  t: Pick<TestDatabase, 'pool' | 'superuser'>,
  state: Partial<HostingState> | null,
): Promise<void> {
  await t.superuser.query('delete from ops.hosting_state');
  if (state !== null)
    await createHostingWriter(t.pool).write({
      status: 'active',
      readOnlyAt: null,
      pausedAt: null,
      endsAt: null,
      manageUrl: null,
      sentAt: new Date(),
      ...state,
    });
}

/** An instance whose subscription ended long enough ago that ingest and jobs stop too. */
export const pauseHosting = (t: Pick<TestDatabase, 'pool' | 'superuser'>): Promise<void> =>
  setHosting(t, { status: 'canceled', readOnlyAt: new Date(0), pausedAt: new Date(0) });

/** Attach a fixture to a root without broadening any runtime write surface. */
export async function seedChildWorkspace(t: TestDatabase, parentId: string, name = next('child')) {
  const id = await seedWorkspace(t.system, next('billing-child'), name);
  await t.system.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.workspace_id', ${id}, true)`);
    await tx.execute(
      sql`update workspace_settings set billing_workspace_id = ${parentId}::uuid where workspace_id = ${id}::uuid`,
    );
  });
  return id;
}

/**
 * Upgrade a database seeded at an older migration the way a real deploy does:
 * migrate up to Release B's publication guard, let Release A's backfill copy
 * every workspace to completion, and leave the guard and later migrations to
 * the caller's `runMigrations`.
 */
export async function upgradeThroughPublicationsBackfill(t: TestDatabase): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'ocmgr-publications-guard-'));
  try {
    await cp(MIGRATIONS_FOLDER, dir, {
      recursive: true,
      filter: (path) => !path.endsWith('_snapshot.json'),
    });
    const path = join(dir, 'meta', '_journal.json');
    const journal = JSON.parse(await readFile(path, 'utf8')) as {
      entries: { idx: number; tag: string }[];
    };
    const guard = journal.entries.find((e) => e.tag.endsWith('_outbound_publications_guard'));
    if (!guard) throw new Error('Missing outbound publications guard migration');
    journal.entries = journal.entries.filter((e) => e.idx < guard.idx);
    await writeFile(path, JSON.stringify(journal));
    await runMigrations(t.pool, dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  const workspaces = await t.superuser.query<{ id: string }>('select id from workspaces');
  for (const { id } of workspaces.rows) {
    for (;;) {
      await t.superuser.query(
        "update ops.outbound_publications_backfill set next_batch_at = '-infinity'",
      );
      const page = await t.db.sweeper((tx) =>
        tx.execute<{ result: { kind: string; completed?: boolean } }>(
          sql`select ops.copy_outbound_publications_batch(${id}::uuid) as result`,
        ),
      );
      const result = page.rows[0]?.result;
      if (result?.kind === 'complete' || result?.completed) break;
    }
  }
}
