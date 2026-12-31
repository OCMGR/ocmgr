import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { MIGRATIONS_FOLDER, runMigrations } from '../src/migrate.js';
import { SOURCE_KINDS } from '../src/schema/enums.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from './harness.js';

interface Entry {
  idx: number;
  version: string;
  when: number;
  tag: string;
  breakpoints: boolean;
}
interface Journal {
  version: string;
  dialect: string;
  entries: Entry[];
}
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const journal: Journal = JSON.parse(
  await readFile(join(MIGRATIONS_FOLDER, 'meta', '_journal.json'), 'utf8'),
);

// Frozen shipped prefix, not calculated from the checkout at test time.
// SHA-256 of JSON.stringify([{idx, version, when, tag, breakpoints, hash}, ...])
// for all 75 shipped entries, where hash is SHA-256 of the unmodified SQL bytes.
// This compact manifest pins the entire prefix without requiring git in CI/images.
const SHIPPED_PREFIX_HASH = '0b6e86a96ff015960934bda17b48e99852b65967930006bf17f175973e574ce0';
const SHIPPED_COUNT = 75;
const SHIPPED_TAIL = [
  { idx: 72, when: 1789297935785, tag: '0072_native_community_sources' },
  { idx: 73, when: 1789299168952, tag: '0073_inbound_retry_eligibility' },
  { idx: 74, when: 1789302077175, tag: '0074_native_community_expansion' },
];

async function manifest(entries: Entry[], folder = MIGRATIONS_FOLDER) {
  return Promise.all(
    entries.map(async ({ idx, version, when, tag, breakpoints }) => ({
      idx,
      version,
      when,
      tag,
      breakpoints,
      hash: sha256(await readFile(join(folder, `${tag}.sql`), 'utf8')),
    })),
  );
}

function assertOrdered(entries: Entry[]) {
  expect(entries.map((entry) => entry.idx)).toEqual(entries.map((_, idx) => idx));
  expect(new Set(entries.map((entry) => entry.tag)).size).toBe(entries.length);
  for (let i = 1; i < entries.length; i++) {
    expect(entries[i]?.when).toBeGreaterThan(entries[i - 1]?.when ?? Infinity);
  }
}

async function assertShippedPrefix() {
  expect(sha256(JSON.stringify(await manifest(journal.entries.slice(0, SHIPPED_COUNT))))).toBe(
    SHIPPED_PREFIX_HASH,
  );
}

// Only SQL and the truncated journal: later files/snapshots cannot accidentally
// make an alleged 0072/0073/0074 installation look like a fresh head database.
async function copyPrefix(lastIdx: number) {
  const folder = await mkdtemp(join(tmpdir(), 'ocmgr-reconciliation-'));
  try {
    await mkdir(join(folder, 'meta'));
    const entries = journal.entries.slice(0, lastIdx + 1);
    await Promise.all(
      entries.map(({ tag }) =>
        copyFile(join(MIGRATIONS_FOLDER, `${tag}.sql`), join(folder, `${tag}.sql`)),
      ),
    );
    await writeFile(join(folder, 'meta', '_journal.json'), JSON.stringify({ ...journal, entries }));
    expect(await manifest(entries, folder)).toEqual(await manifest(entries));
    return folder;
  } catch (error) {
    await rm(folder, { recursive: true, force: true });
    throw error;
  }
}

async function ledger(t: TestDatabase) {
  return (
    await t.pool.query<{ id: number; hash: string; created_at: string }>(
      'select id, hash, created_at::text from drizzle.__drizzle_migrations order by id',
    )
  ).rows;
}

async function expectedLedger(entries: Entry[]) {
  return (await manifest(entries)).map(({ hash, when }) => ({ hash, created_at: String(when) }));
}

async function assertHeadSchema(t: TestDatabase) {
  expect(
    (await t.pool.query('select rolsuper from pg_roles where rolname = current_user')).rows,
  ).toEqual([{ rolsuper: false }]);
  const enums = await t.pool.query(
    "select enumlabel from pg_enum where enumtypid = 'public.source_kind'::regtype order by enumsortorder",
  );
  expect(enums.rows.map((row) => row.enumlabel)).toEqual([...SOURCE_KINDS]);
  const column = await t.pool.query(`select data_type, is_nullable from information_schema.columns
    where table_schema = 'public' and table_name = 'inbound_events' and column_name = 'next_attempt_at'`);
  expect(column.rows).toEqual([{ data_type: 'timestamp with time zone', is_nullable: 'YES' }]);
  const inboundGrants = await t.pool.query(`select
    has_column_privilege('ocmgr_app', 'public.inbound_events', 'next_attempt_at', 'UPDATE') as app_update,
    has_column_privilege('ocmgr_sweeper', 'public.inbound_events', 'next_attempt_at', 'SELECT') as sweeper_read,
    has_column_privilege('ocmgr_sweeper', 'public.inbound_events', 'payload', 'SELECT') as payload_read`);
  expect(inboundGrants.rows).toEqual([
    { app_update: true, sweeper_read: true, payload_read: false },
  ]);
  const index = await t.pool.query(`select indexdef from pg_indexes
    where schemaname = 'public' and tablename = 'oauth_states' and indexname = 'oauth_states_expiry_idx'`);
  expect(index.rows).toHaveLength(1);
  expect(index.rows[0]?.indexdef).toContain('USING btree (expires_at, id)');
  const policy = await t.pool.query(`select permissive, cmd, roles::text, qual from pg_policies
    where schemaname = 'public' and tablename = 'oauth_states' and policyname = 'oauth_retention_bound'`);
  expect(policy.rows).toHaveLength(1);
  expect(policy.rows[0]).toMatchObject({
    permissive: 'RESTRICTIVE',
    cmd: 'DELETE',
    roles: '{ocmgr_sweeper}',
  });
  expect(policy.rows[0]?.qual).toContain('expires_at <');
  expect(policy.rows[0]?.qual).toContain('30 days');
  const oauthGrants =
    await t.pool.query(`select column_name from information_schema.column_privileges
    where table_schema = 'public' and table_name = 'oauth_states'
    and grantee = 'ocmgr_sweeper' and privilege_type = 'SELECT' order by column_name`);
  expect(oauthGrants.rows).toEqual([{ column_name: 'expires_at' }, { column_name: 'id' }]);
  const deleteGrants = await t.pool.query(`select
    has_table_privilege('ocmgr_sweeper', 'public.oauth_states', 'DELETE') as sweeper_delete,
    has_table_privilege('ocmgr_app', 'public.oauth_states', 'DELETE') as app_delete`);
  expect(deleteGrants.rows).toEqual([{ sweeper_delete: true, app_delete: false }]);
}

// Journal integrity must be checked even when no database is available.
describe('shipped migration reconciliation manifest', () => {
  it('preserves every shipped SQL hash and journal timestamp through main 0074', async () => {
    await assertShippedPrefix();
    expect(
      journal.entries.slice(72, SHIPPED_COUNT).map(({ idx, when, tag }) => ({ idx, when, tag })),
    ).toEqual(SHIPPED_TAIL);
  });

  it('has one increasing journal entry per SQL file, with OAuth strictly after main', async () => {
    assertOrdered(journal.entries);
    expect(journal.entries.map(({ tag }) => `${tag}.sql`).sort()).toEqual(
      (await readdir(MIGRATIONS_FOLDER)).filter((file) => file.endsWith('.sql')).sort(),
    );
    expect(
      journal.entries.slice(SHIPPED_COUNT, SHIPPED_COUNT + 2).map(({ idx, tag }) => ({ idx, tag })),
    ).toEqual([
      { idx: 75, tag: '0075_oauth_state_expiry' },
      { idx: 76, tag: '0076_oauth_state_retention_grants' },
    ]);
  });

  it('rejects the old combined collision, even if duplicate indices are renumbered', () => {
    // OAuth entries with timestamps above 0074's need chronological ordering:
    // renumbering alone leaves history out of order. Only the fixture changes.
    const oldCombined = [
      ...journal.entries.slice(0, 72),
      {
        idx: 72,
        version: '7',
        when: 1789306617162,
        tag: '0072_oauth_state_expiry',
        breakpoints: true,
      },
      {
        idx: 73,
        version: '7',
        when: 1789306709539,
        tag: '0073_oauth_state_retention_grants',
        breakpoints: true,
      },
      ...journal.entries.slice(72, SHIPPED_COUNT),
    ];
    expect(() => assertOrdered(oldCombined)).toThrow();
    expect(() => assertOrdered(oldCombined.map((entry, idx) => ({ ...entry, idx })))).toThrow();
  });
});

describe.skipIf(databaseUrl() === null)('migration reconciliation on Postgres', () => {
  it('applies the complete fresh chain exactly once as a non-superuser', async () => {
    await assertShippedPrefix();
    const t = await freshDatabase({ migrationsFolder: MIGRATIONS_FOLDER });
    try {
      const before = await ledger(t);
      expect(before.map(({ hash, created_at }) => ({ hash, created_at }))).toEqual(
        await expectedLedger(journal.entries),
      );
      await runMigrations(t.pool);
      expect(await ledger(t)).toEqual(before);
      await assertHeadSchema(t);
    } finally {
      await t.close();
    }
  });

  it.each(SHIPPED_TAIL)(
    'upgrades main $tag without rewriting history or tenant data',
    async ({ idx }) => {
      await assertShippedPrefix();
      const folder = await copyPrefix(idx);
      let t: TestDatabase | undefined;
      try {
        t = await freshDatabase({ migrationsFolder: folder });
        const before = await ledger(t);
        expect(before.map(({ hash, created_at }) => ({ hash, created_at }))).toEqual(
          await expectedLedger(journal.entries.slice(0, idx + 1)),
        );
        expect(
          (await t.pool.query("select to_regclass('public.oauth_states_expiry_idx') as index"))
            .rows,
        ).toEqual([{ index: null }]);
        const workspaceId = await seedWorkspace(t.system);
        const database = t;
        await database.db.tenant(workspaceId, async (tx) => {
          const connectionId = await seedConnection(tx, 'vanilla');
          await seedConnection(tx, 'vanilla'); // No activity: last event must remain null.
          // Seed only columns that existed at these historical checkpoints.
          // Current Drizzle inserts also name initial_matched_at (0184).
          await tx.execute(sql`
            with m as (insert into members default values returning id),
            i as (insert into identities (connection_id, source_kind, external_id, member_id)
              select ${connectionId}, 'github', 'preserved-member', id from m returning id)
            insert into activity_events (connection_id, identity_id, external_id, type, occurred_at)
              select ${connectionId}, id, 'preserved-activity', 'message', now() from i`);
          // Explicit historical columns: the current schema already knows about
          // next_attempt_at, which does not exist yet at the 0072 checkpoint.
          await tx.execute(sql`insert into inbound_events
          (connection_id, provider_event_id, verified, payload)
          values (${connectionId}, 'preserved-delivery', true, '{"preserve":true}'::jsonb)`);
          await tx.execute(sql`insert into oauth_states
          (connection_id, kind, state_hash, session_id, expires_at)
          values (${connectionId}, 'github', 'preserved-state', 'preserved-session', '2026-01-01'::timestamptz)`);
          if (idx >= 73) {
            await tx.execute(
              sql`update inbound_events set next_attempt_at = '2026-09-20'::timestamptz`,
            );
          }
        });
        const snapshot = () =>
          database.db.tenant(workspaceId, async (tx) => {
            const result: Record<string, unknown> = {};
            for (const table of [
              'connections',
              'members',
              'identities',
              'activity_events',
              'inbound_events',
              'oauth_states',
            ]) {
              // Removing only the newly-added columns makes before and
              // after comparable: 0072 adds `next_attempt_at` (0073/0074 must
              // preserve the actual retry date), 0077 adds `redacted_at`, and
              // 0104 adds `members.last_seen` (0105 backfills it from the
              // identities, so it is not null after the upgrade), and 0143 adds
              // `connections.cursor_run_id`. 0169 adds the nullable manual
              // member representative, checked separately below; every upgrade
              // from these points passes through all of them. 0184/0187 add and
              // backfill the initial matching marker, checked separately below.
              // Nullable scope-loss bookkeeping is also checked below.
              // The routing permission generation defaults to zero;
              // assert that deliberate expansion separately from legacy data.
              // 0221 repairs the existing last_event_at cache; assert its exact
              // per-source maximum, including empty sources, separately below.
              // ADR 0047's gateway adds nullable `oauth_states.gateway_server_id`;
              // every legacy row targets a connection, so it is null after.
              // ADR 0053 adds nullable `members.derived_dirty_at`, null for legacy rows.
              // 0405 adds `inbound_events.outages`, zero for legacy rows, and 0406
              // the nullable `inbound_events.failed_at`.
              // Key derivation completion adds nullable `identities.keys_version`.
              const added =
                table === 'inbound_events'
                  ? idx === 72
                    ? ['next_attempt_at', 'redacted_at', 'outages', 'failed_at']
                    : ['redacted_at', 'outages', 'failed_at']
                  : table === 'members'
                    ? ['last_seen', 'anchor_identity_id', 'derived_dirty_at']
                    : table === 'connections'
                      ? [
                          'cursor_run_id',
                          'scope_lost_at',
                          'routing_scope_generation',
                          'last_event_at',
                        ]
                      : table === 'identities'
                        ? ['initial_matched_at', 'keys_version']
                        : table === 'oauth_states'
                          ? ['gateway_server_id']
                          : [];
              const strip = sql.join(
                added.map((column) => sql` - ${column}`),
                sql``,
              );
              result[table] = (
                await tx.execute(sql`select to_jsonb(row)${strip} as data
            from ${sql.identifier(table)} row order by id`)
              ).rows;
            }
            return result;
          });
        const seeded = await snapshot();
        const eventTimes = () =>
          database.db.tenant(
            workspaceId,
            async (tx) =>
              (await tx.execute(sql`select id, last_event_at::text from connections order by id`))
                .rows,
          );
        expect((await eventTimes()).map((row) => row.last_event_at)).toEqual([null, null]);
        // Derive the expected repair from preserved source activity, before the
        // migration can change anything. The left join also asserts empty sources.
        const expectedEventTimes = await database.db.tenant(
          workspaceId,
          async (tx) =>
            (
              await tx.execute(sql`select c.id, max(a.occurred_at)::text as last_event_at
              from connections c left join activity_events a
                on a.workspace_id = c.workspace_id and a.connection_id = c.id
              group by c.id order by c.id`)
            ).rows,
        );
        expect(expectedEventTimes.filter((row) => row.last_event_at !== null)).toHaveLength(1);
        expect(expectedEventTimes.filter((row) => row.last_event_at === null)).toHaveLength(1);
        await runMigrations(t.pool);
        const upgraded = await ledger(t);
        expect(upgraded.slice(0, before.length)).toEqual(before);
        expect(
          upgraded.slice(before.length).map(({ hash, created_at }) => ({ hash, created_at })),
        ).toEqual(await expectedLedger(journal.entries.slice(idx + 1)));
        expect(await snapshot()).toEqual(seeded);
        expect(await eventTimes()).toEqual(expectedEventTimes);
        expect(
          await database.db.tenant(
            workspaceId,
            async (tx) =>
              (
                await tx.execute(
                  sql`select scope_lost_at, routing_scope_generation from connections`,
                )
              ).rows,
          ),
        ).toEqual([
          { scope_lost_at: null, routing_scope_generation: 0 },
          { scope_lost_at: null, routing_scope_generation: 0 },
        ]);
        expect(
          await database.db.tenant(
            workspaceId,
            async (tx) =>
              (
                await tx.execute(
                  sql`select initial_matched_at is not null as settled, keys_version from identities`,
                )
              ).rows,
          ),
        ).toEqual([{ settled: true, keys_version: null }]);
        // Historical members get no guessed representative during migration.
        expect(
          await database.db.tenant(
            workspaceId,
            async (tx) => (await tx.execute(sql`select anchor_identity_id from members`)).rows,
          ),
        ).toEqual([{ anchor_identity_id: null }]);
        await runMigrations(t.pool);
        expect(await ledger(t)).toEqual(upgraded);
        expect(await snapshot()).toEqual(seeded);
        expect(await eventTimes()).toEqual(expectedEventTimes);
        await assertHeadSchema(t);
      } finally {
        await t?.close();
        await rm(folder, { recursive: true, force: true });
      }
    },
  );
});
