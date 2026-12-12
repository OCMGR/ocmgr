/**
 * Stored keys not at the current key version are rebuilt page by page
 * before the workspace is matched on them. `identity_key_counts`, the rarity
 * every scaled signal reads, must agree with the stored key forms.
 *
 * `identity_keys.key_version` identifies those forms. The `keys.rebuild` job
 * is paged and resumable, with one walk per workspace; `match.identity`
 * defers while its workspace is behind. The pg_dump restore scenario is in
 * `packages/cli/test/key-version-restore.test.ts`.
 */
import { BLOCKING_KEY_VERSION, blockingKeys } from '@ocmgr/core';
import { lockWorkspace, schema, type TenantTx } from '@ocmgr/db';
import { createWorker, type JobContext, type JobDefinition, releaseParked } from '@ocmgr/jobs';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  ingest,
  matchIdentities,
  rebuildKeys,
  redactMember,
  refreshKeyCounts,
} from '../src/index.js';
import {
  KeysBehindError,
  keysBehind,
  keysBehindSql,
  keyVersionStatus,
  rebuildStaleKeys,
} from '../src/key-version.js';
import { pipelineJobs } from '../src/pipeline-jobs.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';

type Obs = ['handle' | 'name' | 'url', string][];

/** Random hex, so neither the heap nor the index can compress it small. */
const hex = (n: number) =>
  Array.from({ length: Math.ceil(n / 32) }, () => crypto.randomUUID().replaceAll('-', ''))
    .join('')
    .slice(0, n);

interface Sent {
  job: string;
  payload: Record<string, unknown>;
  startAfter?: unknown;
}

describe.skipIf(databaseUrl() === null)('stale key forms are rebuilt before matching', () => {
  let t: TestDatabase;

  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  const tenantOf =
    (ws: string) =>
    <T>(fn: (tx: TenantTx) => Promise<T>) =>
      t.db.tenant(ws, fn);

  function jobContext(sent: Sent[], name: string): JobContext {
    return {
      jobId: crypto.randomUUID(),
      jobName: name,
      db: t.db,
      now: () => new Date(),
      log: () => {},
      enqueue: async (job, payload, options) => {
        sent.push({
          job: job.name,
          payload: payload as Record<string, unknown>,
          ...(options?.startAfter !== undefined ? { startAfter: options.startAfter } : {}),
        });
        return null;
      },
    };
  }

  async function account(
    tx: TenantTx,
    connectionId: string,
    sourceKind: 'slack' | 'discourse',
    run: string,
    obs: Obs,
  ): Promise<{ id: string; memberId: string }> {
    const [m] = await tx.insert(schema.members).values({}).returning({ id: schema.members.id });
    if (m === undefined) throw new Error('no member');
    const [i] = await tx
      .insert(schema.identities)
      .values({ connectionId, sourceKind, externalId: crypto.randomUUID(), memberId: m.id })
      .returning({ id: schema.identities.id });
    if (i === undefined) throw new Error('no identity');
    await tx.insert(schema.observations).values(
      obs.map(([field, value]) => ({
        identityId: i.id,
        field,
        value,
        valueNorm: value.toLowerCase(),
        verified: false,
        observedAt: new Date('2026-01-01T00:00:00Z'),
        ingestRunId: run,
      })),
    );
    return { id: i.id, memberId: m.id };
  }

  /** What a pre-upgrade release stored: the old form, and no key version. */
  async function storeOldForm(
    tx: TenantTx,
    ids: string[],
    kind: 'handle_stem' | 'name_key',
    current: string,
    old: string,
  ): Promise<void> {
    await tx
      .update(schema.identityKeys)
      .set({ value: old })
      .where(
        and(
          inArray(schema.identityKeys.identityId, ids),
          eq(schema.identityKeys.kind, kind),
          eq(schema.identityKeys.value, current),
        ),
      );
    await tx
      .update(schema.identityKeys)
      .set({ keyVersion: null })
      .where(inArray(schema.identityKeys.identityId, ids));
  }

  async function countOf(tx: TenantTx, kind: 'handle_stem', value: string) {
    const [row] = await tx
      .select({ n: schema.identityKeyCounts.n })
      .from(schema.identityKeyCounts)
      .where(
        and(eq(schema.identityKeyCounts.kind, kind), eq(schema.identityKeyCounts.value, value)),
      );
    return row?.n;
  }

  /** Rows where the counts differ from what a full refresh would write. */
  async function countsDrift(tx: TenantTx): Promise<number> {
    const [row] = (
      await tx.execute<{ n: number }>(sql`select count(*)::int as n from (
        (select kind, value, count(*)::int as n from identity_keys group by kind, value
          except select kind, value, n from identity_key_counts)
        union all
        (select kind, value, n from identity_key_counts
          except select kind, value, count(*)::int from identity_keys group by kind, value)
      ) d`)
    ).rows;
    return row?.n ?? -1;
  }

  it('defers a match while behind, rebuilds through the job, then does not let a common handle look rare', async () => {
    const ws = await seedWorkspace(t.system);
    const setup = await t.db.tenant(ws, async (tx) => {
      const sl = await seedConnection(tx, 'slack');
      const dc = await seedConnection(tx, 'discourse');
      const slRun = await seedIngestRun(tx, sl);
      const dcRun = await seedIngestRun(tx, dc);
      const old: string[] = [];
      for (let n = 0; n < 30; n += 1) {
        old.push(
          (
            await account(tx, dc, 'discourse', dcRun, [
              ['handle', 'pixelio'],
              ['name', `Old User ${n}`],
            ])
          ).id,
        );
      }
      await rebuildKeys(tx, old);
      await storeOldForm(tx, old, 'handle_stem', 'pixelio', 'pixel');
      // Two different people who share a name and a handle: what decides them
      // is how common `pixelio` is (n=2 auto-links at 0.963, n=32 is review).
      const who: Obs = [
        ['handle', 'pixelio'],
        ['name', 'Maria Lopez'],
      ];
      const x = await account(tx, sl, 'slack', slRun, who);
      const y = await account(tx, dc, 'discourse', dcRun, who);
      await rebuildKeys(tx, [x.id, y.id]);
      await refreshKeyCounts(tx);
      return { x, y, staleCount: await countOf(tx, 'handle_stem', 'pixelio') };
    });
    expect(setup.staleCount).toBe(2);

    const jobs = pipelineJobs();
    const sent: Sent[] = [];
    // The match defers: it asks for the rebuild and sends itself again later.
    await t.db.tenant(ws, (tx) =>
      jobs.matchIdentity.run(
        tx,
        { workspaceId: ws, identityId: setup.x.id },
        jobContext(sent, 'match.identity'),
      ),
    );
    expect(sent.map((s) => s.job)).toEqual(['keys.rebuild', 'match.identity']);
    // Parked: flagged for the rebuild to release, and asleep for half an hour
    // or more meanwhile, not polling.
    expect(sent[1]?.payload).toMatchObject({ deferrals: 1, parked: true });
    expect(sent[1]?.startAfter).toBeGreaterThanOrEqual(1800);
    expect(sent[1]?.startAfter).toBeLessThanOrEqual(3600);
    // And nothing may score the stale keys meanwhile.
    await expect(t.db.tenant(ws, (tx) => matchIdentities(tx, [setup.x.id]))).rejects.toThrow(
      KeysBehindError,
    );

    await jobs.keysRebuild.run({ workspaceId: ws }, jobContext([], 'keys.rebuild'));

    const out = await t.db.tenant(ws, async (tx) => {
      const status = await keyVersionStatus(tx);
      const again: Sent[] = [];
      await jobs.matchIdentity.run(
        tx,
        { workspaceId: ws, identityId: setup.x.id, deferrals: 1 },
        jobContext(again, 'match.identity'),
      );
      const members = await tx
        .select({ memberId: schema.identities.memberId })
        .from(schema.identities)
        .where(inArray(schema.identities.id, [setup.x.id, setup.y.id]));
      return {
        status,
        again,
        sameMember: new Set(members.map((m) => m.memberId)).size === 1,
        count: await countOf(tx, 'handle_stem', 'pixelio'),
        oldForm: await countOf(tx, 'handle_stem', 'pixel'),
      };
    });
    expect(out.status).toMatchObject({
      version: BLOCKING_KEY_VERSION,
      behind: false,
      staleKeys: 0,
    });
    expect(out.again.filter((s) => s.job !== 'judgment.shadow')).toEqual([]);
    // With a stale count of 2, these two strangers would auto-link.
    expect(out.sameMember).toBe(false);
    // The counts moved with the rows, page by page: no full refresh ran.
    expect(out.count).toBe(32);
    // No count row is left for a value nobody holds.
    expect(out.oldForm).toBeUndefined();
  });

  it('finds an existing account whose name key was stored in its old form, after the job', async () => {
    const ws = await seedWorkspace(t.system);
    const twin = await t.db.tenant(ws, async (tx) => {
      const sl = await seedConnection(tx, 'slack');
      const dc = await seedConnection(tx, 'discourse');
      const old = await account(tx, dc, 'discourse', await seedIngestRun(tx, dc), [
        ['name', 'ปิติ สุข'],
      ]);
      await rebuildKeys(tx, [old.id]);
      // A legacy consonant-only key from the tokeniser.
      await storeOldForm(tx, [old.id], 'name_key', 'ปิติ สุข', 'ข ต ป ส');
      const twin = await account(tx, sl, 'slack', await seedIngestRun(tx, sl), [['name', 'ปิติ สุข']]);
      await rebuildKeys(tx, [twin.id]);
      await refreshKeyCounts(tx);
      return twin;
    });
    await pipelineJobs().keysRebuild.run({ workspaceId: ws }, jobContext([], 'keys.rebuild'));
    const out = await t.db.tenant(ws, (tx) => matchIdentities(tx, [twin.id]));
    expect(out.candidates).toBeGreaterThanOrEqual(1);
  });

  it('notices rows an older release wrote after the upgrade (a rollback)', async () => {
    const ws = await seedWorkspace(t.system);
    const id = await t.db.tenant(ws, async (tx) => {
      const sl = await seedConnection(tx, 'slack');
      const a = await account(tx, sl, 'slack', await seedIngestRun(tx, sl), [
        ['handle', 'jsmith'],
        ['name', 'John Smith'],
      ]);
      await rebuildKeys(tx, [a.id]);
      return a.id;
    });
    expect(await t.db.tenant(ws, (tx) => keysBehind(tx))).toBe(false);
    // The rolled-back release knows no key_version column: its insert leaves it NULL.
    await t.db.tenant(ws, (tx) =>
      tx.execute(
        sql`insert into identity_keys (identity_id, kind, value) values (${id}, 'handle_stem', 'jsmith2')`,
      ),
    );
    expect(await t.db.tenant(ws, (tx) => keysBehind(tx))).toBe(true);
    await expect(t.db.tenant(ws, (tx) => matchIdentities(tx, [id]))).rejects.toThrow(
      KeysBehindError,
    );
    const report = await rebuildStaleKeys(tenantOf(ws));
    expect(report).toMatchObject({ rebuilt: true, behind: false, identities: 1 });
    expect(await t.db.tenant(ws, (tx) => keysBehind(tx))).toBe(false);
  });

  /** `n` identities, each with keys a pre-upgrade release wrote, and counts refreshed. */
  async function staleWorkspace(n: number): Promise<string> {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const c = await seedConnection(tx, 'slack');
      const run = await seedIngestRun(tx, c);
      await tx.execute(
        sql`insert into members (id) select gen_random_uuid() from generate_series(1, ${n})`,
      );
      await tx.execute(sql`insert into identities (connection_id, source_kind, external_id, member_id)
        select ${c}::uuid, 'slack', id::text, id from members`);
      await tx.execute(sql`insert into observations (identity_id, field, value, value_norm, observed_at, ingest_run_id)
        select i.id, f.field::observation_field, f.v, lower(f.v), now(), ${run}::uuid
        from identities i, lateral (values
          ('handle', 'user' || left(i.id::text, 6) || 'io'),
          ('name', 'User ' || left(i.id::text, 4) || ' Smith')) f(field, v)`);
      const ids = (await tx.select({ id: schema.identities.id }).from(schema.identities)).map(
        (r) => r.id,
      );
      await rebuildKeys(tx, ids);
      await tx.execute(sql`update identity_keys set key_version = null`);
      await refreshKeyCounts(tx);
    });
    return ws;
  }

  it('walks in pages of bounded size, and moves the counts exactly with the rows', async () => {
    const ws = await staleWorkspace(600);
    const pages: number[] = [];
    const report = await rebuildStaleKeys(tenantOf(ws), {
      pageSize: 25,
      onPage: (page) => pages.push(page.identities),
    });
    // Memory is a page: no transaction loaded more than 25 identities.
    expect(Math.max(...pages)).toBeLessThanOrEqual(25);
    expect(pages.length).toBeGreaterThanOrEqual(24);
    expect(report).toMatchObject({ rebuilt: true, behind: false, identities: 600, scanned: 600 });
    await t.db.tenant(ws, async (tx) => {
      expect(await countsDrift(tx)).toBe(0);
      expect((await keyVersionStatus(tx)).staleKeys).toBe(0);
    });
    // A current workspace costs one probe.
    expect((await rebuildStaleKeys(tenantOf(ws))).rebuilt).toBe(false);
  });

  it('resumes an interrupted walk and finishes, skipping what is done', async () => {
    const ws = await staleWorkspace(200);
    // Two pages commit; the third page's transaction dies. Count pages, not
    // transactions, so a new setup step before the walk can't move the kill.
    let pages = 0;
    const dying = <T>(fn: (tx: TenantTx) => Promise<T>) => {
      if (pages === 2) return Promise.reject(new Error('worker killed'));
      return t.db.tenant(ws, fn);
    };
    await expect(
      rebuildStaleKeys(dying, {
        pageSize: 50,
        onPage: () => {
          pages += 1;
        },
      }),
    ).rejects.toThrow('worker killed');
    expect(pages).toBe(2);
    const half = await t.db.tenant(ws, (tx) => keyVersionStatus(tx));
    expect(half.behind).toBe(true);
    expect(half.staleKeys).toBeLessThan(half.totalKeys);
    expect(half.staleKeys).toBeGreaterThan(0);
    const report = await rebuildStaleKeys(tenantOf(ws), { pageSize: 50 });
    expect(report).toMatchObject({ rebuilt: true, behind: false, identities: 100 });
    await t.db.tenant(ws, async (tx) => {
      expect(await countsDrift(tx)).toBe(0);
    });
  });

  it('rebuilds each identity once when two walks run at once', async () => {
    const ws = await staleWorkspace(300);
    const [a, b] = await Promise.all([
      rebuildStaleKeys(tenantOf(ws), { pageSize: 20 }),
      rebuildStaleKeys(tenantOf(ws), { pageSize: 20 }),
    ]);
    expect((a?.identities ?? 0) + (b?.identities ?? 0)).toBe(300);
    await t.db.tenant(ws, async (tx) => {
      expect(await keysBehind(tx)).toBe(false);
      expect(await countsDrift(tx)).toBe(0);
    });
  });

  it('runs one keys.rebuild per workspace across workers, queued or running', async () => {
    const jobs = pipelineJobs();
    const producer = () =>
      createWorker({
        db: t.db,
        connectionString: t.url,
        jobs: [jobs.keysRebuild] as unknown as JobDefinition<never>[],
        work: false,
      });
    const one = producer();
    const two = producer();
    await one.start();
    await two.start();
    try {
      const ws = await seedWorkspace(t.system);
      const first = await one.enqueue(jobs.keysRebuild, { workspaceId: ws });
      const second = await two.enqueue(jobs.keysRebuild, { workspaceId: ws });
      const other = await two.enqueue(jobs.keysRebuild, {
        workspaceId: await seedWorkspace(t.system),
      });
      expect(first).not.toBeNull();
      expect(second).toBeNull();
      expect(other).not.toBeNull();
    } finally {
      await one.stop();
      await two.stop();
    }
  });

  /**
   * An astral-plane first letter must not leave half a character in a key.
   * Postgres stores an unpaired surrogate as U+FFFD, so count deltas must not
   * treat the two spellings as distinct keys: an upsert targeting the same
   * row twice would fail every retry and leave matching deferred.
   */
  it('walks past names that begin with an astral-plane letter', async () => {
    const ws = await seedWorkspace(t.system);
    const ids = await t.db.tenant(ws, async (tx) => {
      const c = await seedConnection(tx, 'slack');
      const run = await seedIngestRun(tx, c);
      const out: string[] = [];
      for (const name of ['𠮷野 Kenji', '𞤀 Bah', '𐓏𐓘𐓻𐓘𐓻𐓟 Smith', 'Ada Lovelace']) {
        out.push((await account(tx, c, 'slack', run, [['name', name]])).id);
      }
      await rebuildKeys(tx, out);
      await refreshKeyCounts(tx);
      // A pre-upgrade release's rows: the half-character form, unversioned.
      await tx.execute(sql`update identity_keys set key_version = null`);
      await tx.execute(
        sql`insert into identity_keys (identity_id, kind, value) values (${out[1]}, 'name_phon', ${'B\ud83a'})
            on conflict do nothing`,
      );
      await refreshKeyCounts(tx);
      return out;
    });
    await pipelineJobs().keysRebuild.run({ workspaceId: ws }, jobContext([], 'keys.rebuild'));
    await t.db.tenant(ws, async (tx) => {
      expect(await keysBehind(tx)).toBe(false);
      expect(await countsDrift(tx)).toBe(0);
      const phon = (
        await tx.execute<{ value: string }>(
          sql`select value from identity_keys where kind = 'name_phon' and identity_id = any(${sql.param(ids)}::uuid[]) order by value`,
        )
      ).rows.map((r) => r.value);
      expect(phon).toEqual(expect.arrayContaining(['B𞤢', 'KNJ𠮷']));
      expect(phon.some((v) => v.includes('\ufffd'))).toBe(false);
    });
  });

  it('writes an identity it cannot key with what it can, and does not stay behind', async () => {
    const ws = await staleWorkspace(30);
    const poisoned = await t.db.tenant(ws, async (tx) => {
      const [row] = await tx.select({ id: schema.identities.id }).from(schema.identities).limit(1);
      return row?.id as string;
    });
    const logged: string[] = [];
    // The normaliser throws on this one identity whenever its handle is in view.
    const walk = await rebuildStaleKeys(tenantOf(ws), {
      pageSize: 10,
      keyer: (identity, options) => {
        if (identity.id === poisoned && identity.observations.some((o) => o.field === 'handle'))
          throw new Error('boom');
        return blockingKeys(identity, options);
      },
      onPage: (page) => logged.push(...page.unkeyable),
    });
    expect(walk).toMatchObject({ behind: false, unkeyable: 1, identities: 30 });
    expect(logged).toEqual([poisoned]);
    await t.db.tenant(ws, async (tx) => {
      expect(await keysBehind(tx)).toBe(false);
      expect(await countsDrift(tx)).toBe(0);
      expect((await keyVersionStatus(tx)).unkeyableIdentities).toBe(1);
      // Its name could still be keyed alone; its handle could not.
      const kinds = (
        await tx.execute<{ kind: string; v: number }>(
          sql`select kind::text as kind, key_version as v from identity_keys where identity_id = ${poisoned}`,
        )
      ).rows;
      expect(kinds.map((k) => k.kind).sort()).toEqual(['name_key', 'name_phon']);
      expect(kinds.every((k) => k.v === BLOCKING_KEY_VERSION)).toBe(true);
    });
  });

  /**
   * The version probe reads the first and last row of the workspace’s version
   * index. Its cost must not depend on other tenants’ NULL keys or on table
   * statistics that could favour a scan across every tenant.
   */
  it('removes owner claims derived from a stored repository URL during a version upgrade', async () => {
    const ws = await seedWorkspace(t.system);
    const repo = 'https://github.com/widgetmaker/widgets';
    const id = await t.db.tenant(ws, async (tx) => {
      const c = await seedConnection(tx, 'discourse');
      const a = await account(tx, c, 'discourse', await seedIngestRun(tx, c), [['url', repo]]);
      await tx.insert(schema.identityKeys).values(
        ['github:widgetmaker', 'claim:github:widgetmaker'].map((value) => ({
          identityId: a.id,
          kind: 'url' as const,
          value,
          keyVersion: 8,
        })),
      );
      await refreshKeyCounts(tx);
      return a.id;
    });
    await rebuildStaleKeys(tenantOf(ws));
    await t.db.tenant(ws, async (tx) => {
      expect(await keysBehind(tx)).toBe(false);
      expect(
        await tx.select().from(schema.identityKeys).where(eq(schema.identityKeys.identityId, id)),
      ).toEqual([]);
      expect(await countsDrift(tx)).toBe(0);
      const rows = await tx
        .select({ value: schema.observations.value })
        .from(schema.observations)
        .where(eq(schema.observations.identityId, id));
      expect(rows).toEqual([{ value: repo }]);
    });
  });

  /**
   * A workspace can reach an upgrade with empty or stale key counts. Deltas
   * cannot repair a count that is already wrong: a key rewritten as itself
   * moves by zero. The walk must end by recounting every value.
   */
  for (const [label, damage] of [
    ['empty', 'delete from identity_key_counts where workspace_id = $1'],
    [
      'stale-low, with a value nobody holds',
      `with low as (update identity_key_counts set n = 1 where workspace_id = $1)
       insert into identity_key_counts (workspace_id, kind, value, n)
         values ($1, 'name_key', 'nobody holds this', 7)`,
    ],
  ] as const) {
    it(`re-counts every value after the upgrade walk, from ${label} counts`, async () => {
      const ws = await staleWorkspace(300);
      // A name sixteen identities share: the kind of count that matters most.
      await t.db.tenant(ws, async (tx) => {
        await tx.execute(sql`insert into observations (identity_id, field, value, value_norm, observed_at, ingest_run_id)
          select o.identity_id, 'name', 'Sam Chen', 'sam chen', now(), o.ingest_run_id
          from observations o where o.field = 'name'
            and o.identity_id in (select id from identities order by id limit 16)`);
        const ids = (await tx.select({ id: schema.identities.id }).from(schema.identities)).map(
          (r) => r.id,
        );
        await rebuildKeys(tx, ids);
        await tx.execute(sql`update identity_keys set key_version = null`);
      });
      // Empty counts model a workspace that has not refreshed them.
      await t.superuser.query(damage, [ws]);
      expect(await t.db.tenant(ws, (tx) => countsDrift(tx))).toBeGreaterThan(0);
      // Small re-count batches, so their boundaries are crossed many times.
      await rebuildStaleKeys(tenantOf(ws), { pageSize: 50, rebaselineBatch: 7 });
      await t.db.tenant(ws, async (tx) => {
        expect(await countsDrift(tx)).toBe(0);
        expect(await keysBehind(tx)).toBe(false);
        const [sam] = (
          await tx.execute<{ n: number }>(
            sql`select n from identity_key_counts where kind = 'name_key' and value = 'chen sam'`,
          )
        ).rows;
        expect(sam?.n).toBe(16);
      });
    });
  }

  it('stays behind while a walk has rewritten its rows but not re-counted them', async () => {
    const ws = await staleWorkspace(20);
    await rebuildStaleKeys(tenantOf(ws));
    expect(await t.db.tenant(ws, (tx) => keysBehind(tx))).toBe(false);
    // A walk interrupted between its last page and its re-count.
    await t.superuser.query(
      `update workspace_settings set matching = matching || '{"keyCountsPending": true}' where workspace_id = $1`,
      [ws],
    );
    expect(await t.db.tenant(ws, (tx) => keysBehind(tx))).toBe(true);
    const again = await rebuildStaleKeys(tenantOf(ws));
    expect(again).toMatchObject({ rebuilt: true, behind: false, identities: 0 });
    expect(await t.db.tenant(ws, (tx) => keysBehind(tx))).toBe(false);
  });

  /**
   * Unkeyable-account counts include ingest pages and rebuild walks, and a
   * later walk with no failures must not reset the cumulative count.
   */
  it('counts unkeyable accounts from every writer, and keeps the count across walks', async () => {
    const ws = await staleWorkspace(10);
    const ids = await t.db.tenant(ws, async (tx) =>
      (await tx.select({ id: schema.identities.id }).from(schema.identities).limit(2)).map(
        (r) => r.id,
      ),
    );
    const throwing =
      (bad: string) =>
      (
        identity: Parameters<typeof blockingKeys>[0],
        options: Parameters<typeof blockingKeys>[1],
      ) => {
        if (identity.id === bad && identity.observations.some((o) => o.field === 'handle'))
          throw new Error('boom');
        return blockingKeys(identity, options);
      };
    // An ingest-time writer meets the first.
    await t.db.tenant(ws, (tx) =>
      rebuildKeys(tx, [ids[0] as string], { keyer: throwing(ids[0] as string) }),
    );
    // The walk meets the second.
    await rebuildStaleKeys(tenantOf(ws), { keyer: throwing(ids[1] as string) });
    let status = await t.db.tenant(ws, (tx) => keyVersionStatus(tx));
    expect(status.unkeyableIdentities).toBe(2);
    expect([...status.unkeyableIdentityIds].sort()).toEqual([...ids].sort());
    // A later walk that meets none does not reset it.
    await t.db.tenant(ws, (tx) => tx.execute(sql`update identity_keys set key_version = null`));
    await rebuildStaleKeys(tenantOf(ws));
    status = await t.db.tenant(ws, (tx) => keyVersionStatus(tx));
    expect(status.unkeyableIdentities).toBe(2);
  });

  /**
   * A key beyond the index’s row limit must not fail every retry and leave
   * matching parked indefinitely. A stored hash-bang URL exercises this
   * limit both during a rebuild and on an ingest page.
   */
  it('walks past a value whose key grew past the index row limit', async () => {
    const ws = await seedWorkspace(t.system);
    const id = await t.db.tenant(ws, async (tx) => {
      const c = await seedConnection(tx, 'slack');
      const a = await account(tx, c, 'slack', await seedIngestRun(tx, c), [
        ['name', 'Ada Lovelace'],
      ]);
      await tx.insert(schema.observations).values({
        identityId: a.id,
        field: 'url',
        value: `https://twitter.com/#!/${hex(8000)}`,
        valueNorm: `https://twitter.com/#!/${hex(8000)}`,
        observedAt: new Date('2026-01-01T00:00:00Z'),
        ingestRunId: await seedIngestRun(tx, c),
      });
      // A legacy short key, unversioned.
      await tx.execute(sql`insert into identity_keys (identity_id, kind, value)
        values (${a.id}, 'url', 'site:twitter.com'), (${a.id}, 'name_key', 'ada lovelace')`);
      return a.id;
    });
    await pipelineJobs().keysRebuild.run({ workspaceId: ws }, jobContext([], 'keys.rebuild'));
    await t.db.tenant(ws, async (tx) => {
      expect(await keysBehind(tx)).toBe(false);
      const kinds = (
        await tx.execute<{ kind: string }>(
          sql`select kind::text as kind from identity_keys where identity_id = ${id} order by 1`,
        )
      ).rows.map((r) => r.kind);
      expect(kinds).toEqual(['name_key', 'name_phon']);
    });
  });

  it('keys an 8,000-character handle at ingest as no key, not a failed page', async () => {
    const ws = await seedWorkspace(t.system);
    const out = await t.db.tenant(ws, async (tx) => {
      const c = await seedConnection(tx, 'slack');
      const run = await seedIngestRun(tx, c);
      await lockWorkspace(tx);
      const applied = await ingest(tx, {
        connectionId: c,
        ingestRunId: run,
        fragments: [
          {
            source: 'slack',
            connectionId: c,
            externalId: 'u1',
            field: 'handle',
            value: `j${hex(8000)}x`,
            verified: false,
            observedAt: '2026-01-01T00:00:00.000Z',
            ingestRunId: run,
          },
          {
            source: 'slack',
            connectionId: c,
            externalId: 'u1',
            field: 'name',
            value: 'Jo Smith',
            verified: false,
            observedAt: '2026-01-01T00:00:00.000Z',
            ingestRunId: run,
          },
        ],
        activities: [],
      });
      return rebuildKeys(tx, applied.touchedIdentityIds);
    });
    expect(out.identities).toBe(1);
    expect(out.unkeyable).toEqual([]);
    expect(out.keys).toBeGreaterThan(0);
  });

  it('writes an identity whose key the database refuses with the keys it accepts', async () => {
    const ws = await staleWorkspace(30);
    const poisoned = await t.db.tenant(ws, async (tx) => {
      const [row] = await tx.select({ id: schema.identities.id }).from(schema.identities).limit(1);
      return row?.id as string;
    });
    // A keyer past core's bound: the backstop is the database's refusal.
    // Random, so the index cannot compress it under its row limit.
    const incompressible = Array.from({ length: 250 }, () => crypto.randomUUID()).join('');
    const walk = await rebuildStaleKeys(tenantOf(ws), {
      pageSize: 10,
      keyer: (identity, options) => [
        ...blockingKeys(identity, options),
        ...(identity.id === poisoned
          ? [
              {
                identityId: identity.id,
                kind: 'url' as const,
                value: `site:x.com/${incompressible}`,
              },
            ]
          : []),
      ],
    });
    expect(walk).toMatchObject({ behind: false, unkeyable: 1, identities: 30 });
    await t.db.tenant(ws, async (tx) => {
      expect(await keysBehind(tx)).toBe(false);
      expect(await countsDrift(tx)).toBe(0);
      const kinds = (
        await tx.execute<{ kind: string }>(
          sql`select kind::text as kind from identity_keys where identity_id = ${poisoned} order by 1`,
        )
      ).rows.map((r) => r.kind);
      expect(kinds).toEqual(['handle_stem', 'name_key', 'name_phon']);
    });
  });

  /**
   * Every key write moves its counts in the same transaction. Queue-only
   * installs cannot rely on a terminal `match` or `spike` to reconcile ingest
   * writes and erasure deletes.
   */
  it('keeps the counts equal to a GROUP BY through ingest, erasure and a walk at once', async () => {
    const ws = await staleWorkspace(300);
    const members = await t.db.tenant(ws, async (tx) =>
      (await tx.select({ id: schema.identities.memberId }).from(schema.identities).limit(10)).map(
        (r) => r.id,
      ),
    );
    const { c, run } = await t.db.tenant(ws, async (tx) => {
      const c = await seedConnection(tx, 'discourse');
      return { c, run: await seedIngestRun(tx, c) };
    });
    const ingestLoop = async () => {
      for (let n = 0; n < 20; n += 1) {
        await t.db.tenant(ws, async (tx) => {
          await lockWorkspace(tx);
          const a = await account(tx, c, 'discourse', run, [
            ['handle', `newcomer${n}io`],
            ['name', `User ${n} Smith`],
          ]);
          await rebuildKeys(tx, [a.id]);
        });
      }
    };
    const eraseLoop = async () => {
      for (const memberId of members) {
        await redactMember(t.db, ws, { memberId, reason: 'Erase during the walk' });
      }
    };
    await Promise.all([
      rebuildStaleKeys(tenantOf(ws), { pageSize: 20 }),
      ingestLoop(),
      eraseLoop(),
    ]);
    await t.db.tenant(ws, async (tx) => {
      expect(await keysBehind(tx)).toBe(false);
      expect(await countsDrift(tx)).toBe(0);
    });
  });

  /**
   * A deferred match parks once and the rebuild releases it. Repeated timed
   * retries would create a wave of job rows while a slow rebuild is running.
   */
  it('parks matches while behind, writes nothing more while the walk stalls, and releases them when it ends', async () => {
    const ws = await staleWorkspace(200);
    const ids = await t.db.tenant(ws, async (tx) =>
      (await tx.select({ id: schema.identities.id }).from(schema.identities)).map((r) => r.id),
    );
    const jobs = pipelineJobs();
    const worker = createWorker({
      db: t.db,
      connectionString: t.url,
      jobs: [
        jobs.matchIdentity,
        jobs.keysRebuild,
        jobs.recompute,
        jobs.judgmentShadow,
      ] as unknown as JobDefinition<never>[],
      // The walk stalls: nothing here works keys.rebuild.
      consume: (name) => name === 'match.identity',
      work: true,
      pollingIntervalSeconds: 1,
    });
    await worker.start();
    const rows = async () =>
      (
        await t.superuser.query<{
          state: string;
          parked: boolean;
          n: number;
          soonest: number | null;
        }>(
          `select state, coalesce(data->>'parked', 'false') = 'true' as parked, count(*)::int as n,
                  min(extract(epoch from start_after - now()))::int as soonest
           from pgboss.job where name = 'match.identity' and data->>'workspaceId' = $1
           group by 1, 2 order by 1, 2`,
          [ws],
        )
      ).rows;
    const settled = async (check: (r: Awaited<ReturnType<typeof rows>>) => boolean) => {
      const deadline = performance.now() + 60_000;
      for (;;) {
        const r = await rows();
        if (check(r)) return r;
        if (performance.now() > deadline)
          throw new Error(`queue did not settle: ${JSON.stringify(r)}`);
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    };
    try {
      for (const identityId of ids)
        await worker.enqueue(jobs.matchIdentity, { workspaceId: ws, identityId });
      const parked = await settled(
        // Every match parked and its own run finished (a park is sent while
        // the job that sends it is still active).
        (r) =>
          r.find((x) => x.state === 'created' && x.parked)?.n === ids.length &&
          r.find((x) => x.state === 'completed' && !x.parked)?.n === ids.length,
      );
      // One completed row and one parked row per match: nothing else.
      expect(parked.map(({ soonest: _s, ...r }) => r)).toEqual([
        { state: 'created', parked: true, n: ids.length },
        { state: 'completed', parked: false, n: ids.length },
      ]);
      expect(parked.find((x) => x.parked)?.soonest).toBeGreaterThanOrEqual(1700);
      // The workspace prefix makes release indexable without changing the
      // singleton: a repeat ingest still coalesces into its parked identity.
      for (const identityId of ids.slice(0, 3)) {
        expect(jobs.matchIdentity.sendOptions?.({ workspaceId: ws, identityId })).toEqual({
          singletonKey: `${ws}:${identityId}`,
        });
        expect(
          await worker.enqueue(jobs.matchIdentity, { workspaceId: ws, identityId }),
        ).toBeNull();
      }

      // A stalled walk: a while later, still exactly those rows.
      await new Promise((resolve) => setTimeout(resolve, 4_000));
      expect((await rows()).map(({ soonest: _s, ...r }) => r)).toEqual(
        parked.map(({ soonest: _s, ...r }) => r),
      );
      // The walk finishes and releases them; each runs once and matches.
      await jobs.keysRebuild.run(
        { workspaceId: ws },
        {
          ...jobContext([], 'keys.rebuild'),
          release: (queue, workspaceId, spread) =>
            releaseParked(worker.boss, 'pgboss', queue, workspaceId, spread ?? 2),
        },
      );
      const done = await settled((r) => r.length === 2 && r.every((x) => x.state === 'completed'));
      expect(done.map(({ soonest: _s, ...r }) => r)).toEqual([
        { state: 'completed', parked: false, n: ids.length },
        { state: 'completed', parked: true, n: ids.length },
      ]);
    } finally {
      await worker.stop();
    }
  });

  /**
   * A rebuild must permit another walk to be queued while it releases parked
   * matches. A legacy key written in that tail must not strand its match
   * until the recovery sweep.
   */
  it('takes another pass when the workspace is behind again by the time it has released', async () => {
    const ws = await staleWorkspace(10);
    const id = await t.db.tenant(ws, async (tx) => {
      const [row] = await tx.select({ id: schema.identities.id }).from(schema.identities).limit(1);
      return row?.id as string;
    });
    let releases = 0;
    await pipelineJobs().keysRebuild.run(
      { workspaceId: ws },
      {
        ...jobContext([], 'keys.rebuild'),
        // An older release writes an old row in the walk's tail, once.
        release: async () => {
          releases += 1;
          if (releases === 1)
            await t.db.tenant(ws, (tx) =>
              tx.execute(
                sql`insert into identity_keys (identity_id, kind, value) values (${id}, 'handle_stem', 'tail')`,
              ),
            );
          return 0;
        },
      },
    );
    expect(releases).toBe(2);
    expect(await t.db.tenant(ws, (tx) => keysBehind(tx))).toBe(false);
  });

  it('releases the parked matches itself when the walk ended between its probe and its park', async () => {
    const ws = await staleWorkspace(5);
    const id = await t.db.tenant(ws, async (tx) => {
      const [row] = await tx.select({ id: schema.identities.id }).from(schema.identities).limit(1);
      return row?.id as string;
    });
    const released: string[] = [];
    const ctx: JobContext = {
      ...jobContext([], 'match.identity'),
      // The walk finishes, and releases nothing yet parked, while this match
      // is between its probe and its park.
      enqueue: async (job) => {
        if (job.name === 'match.identity') await rebuildStaleKeys(tenantOf(ws));
        return null;
      },
      release: async (queue, workspaceId) => {
        released.push(`${queue} ${workspaceId}`);
        return 1;
      },
    };
    await t.db.tenant(ws, (tx) =>
      pipelineJobs().matchIdentity.run(tx, { workspaceId: ws, identityId: id }, ctx),
    );
    expect(released).toEqual([`match.identity ${ws}`]);
  });

  /**
   * A worker killed without a graceful stop leaves its rebuild active.
   * Heartbeat recovery must release the workspace before the job’s four-hour
   * expiry, since an exclusive active job prevents another walk.
   */
  it('releases a walk whose worker died within its heartbeat, not its expiry', async () => {
    const jobs = pipelineJobs();
    const worker = createWorker({
      db: t.db,
      connectionString: t.url,
      jobs: [jobs.keysRebuild] as unknown as JobDefinition<never>[],
      work: false,
    });
    await worker.start();
    try {
      // Only this test's walk on the queue (earlier tests asked for theirs).
      await t.superuser.query(`delete from pgboss.job where name = 'keys.rebuild'`);
      const ws = await seedWorkspace(t.system);
      const id = await worker.enqueue(jobs.keysRebuild, { workspaceId: ws });
      // A worker takes it, and dies without a word.
      const [taken] = await worker.boss.fetch('keys.rebuild');
      expect(taken?.id).toBe(id);
      expect(await worker.enqueue(jobs.keysRebuild, { workspaceId: ws })).toBeNull();
      const row = async () =>
        (
          await t.superuser.query<{ state: string; heartbeat_seconds: number | null }>(
            'select state, heartbeat_seconds from pgboss.job where id = $1',
            [id],
          )
        ).rows[0];
      expect((await row())?.heartbeat_seconds).toBe(60);
      // A minute and more without a heartbeat, then the supervisor's pass.
      await t.superuser.query(
        `update pgboss.job set heartbeat_on = now() - interval '2 minutes' where id = $1`,
        [id],
      );
      await worker.boss.supervise('keys.rebuild');
      expect((await row())?.state).toBe('retry');
      // Its retry is there for the next worker to take, four hours early.
      await t.superuser.query(`update pgboss.job set start_after = now() where id = $1`, [id]);
      const [again] = await worker.boss.fetch('keys.rebuild');
      expect(again?.id).toBe(id);
    } finally {
      await worker.stop();
    }
  });

  it('answers "behind?" from both ends of the version index while other workspaces are behind', async () => {
    const current = await seedWorkspace(t.system);
    const others = [await seedWorkspace(t.system), await seedWorkspace(t.system)];
    const bulk = async (ws: string, n: number, version: string) => {
      const c = await t.db.tenant(ws, (tx) => seedConnection(tx, 'slack'));
      await t.superuser.query(
        `with m as (insert into members (workspace_id) select $1::uuid from generate_series(1, $3::int) returning id)
         insert into identities (workspace_id, connection_id, source_kind, external_id, member_id)
           select $1::uuid, $2::uuid, 'slack', 'b' || m.id, m.id from m`,
        [ws, c, n],
      );
      await t.superuser.query(
        `insert into identity_keys (workspace_id, identity_id, kind, value, key_version)
           select i.workspace_id, i.id, k.kind::blocking_key_kind, i.external_id || k.kind, ${version}
           from identities i, (values ('handle_stem'), ('name_key'), ('name_phon')) k(kind)
           where i.workspace_id = $1::uuid`,
        [ws],
      );
    };
    await bulk(current, 20_000, String(BLOCKING_KEY_VERSION));
    for (const ws of others) await bulk(ws, 20_000, 'null');
    await t.superuser.query('analyze identity_keys');
    const probe = await t.db.tenant(current, async (tx) => ({
      behind: await keysBehind(tx),
      plan: benchmark
        ? (await tx.execute<{ 'QUERY PLAN': string }>(sql`explain ${keysBehindSql(current)}`)).rows
            .map((r) => r['QUERY PLAN'])
            .join('\n')
        : '',
    }));
    if (benchmark) {
      expect(probe.plan).not.toMatch(/Seq Scan on identity_keys/);
      expect(
        probe.plan.match(/Index Only Scan(?: Backward)? using identity_keys_version_idx/g),
      ).toHaveLength(2);
    }
    expect(probe.behind).toBe(false);
    for (const ws of others) expect(await t.db.tenant(ws, (tx) => keysBehind(tx))).toBe(true);
    // Every way a workspace can be behind, and the two ways it is not.
    const one = await staleWorkspace(3);
    const answer = async (version: string) => {
      await t.db.tenant(one, (tx) =>
        tx.execute(sql.raw(`update identity_keys set key_version = ${version}`)),
      );
      return t.db.tenant(one, (tx) => keysBehind(tx));
    };
    expect(await answer('null')).toBe(true);
    expect(await answer(String(BLOCKING_KEY_VERSION - 1))).toBe(true);
    expect(await answer(String(BLOCKING_KEY_VERSION + 1))).toBe(true);
    expect(await answer(String(BLOCKING_KEY_VERSION))).toBe(false);
    await t.db.tenant(one, (tx) =>
      tx.execute(
        sql`update identity_keys set key_version = null where ctid = (select ctid from identity_keys limit 1)`,
      ),
    );
    expect(await t.db.tenant(one, (tx) => keysBehind(tx))).toBe(true);
    await t.db.tenant(one, (tx) => tx.execute(sql`delete from identity_keys`));
    expect(await t.db.tenant(one, (tx) => keysBehind(tx))).toBe(false);
  });
});
