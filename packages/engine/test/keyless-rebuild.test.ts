import { BLOCKING_KEY_VERSION } from '@ocmgr/core';
import { lockWorkspace, schema, type TenantTx } from '@ocmgr/db';
import { createWorker, type JobContext, type JobDefinition, releaseParked } from '@ocmgr/jobs';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  type KeyRebuildRunner,
  keysBehind,
  keysNeedRebuild,
  keyVersionStatus,
  rebuildStaleKeys,
  scopedKeylessIds,
} from '../src/key-version.js';
import { rebuildKeys } from '../src/keys.js';
import { matchIdentities } from '../src/match.js';
import {
  enqueueBehindKeyRebuilds,
  type MatchIdentityPayload,
  pipelineJobs,
} from '../src/pipeline-jobs.js';

function gate() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe.skipIf(databaseUrl() === null)('keyless identities after rollback', () => {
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

  async function account(
    tx: TenantTx,
    email: string | null,
    sourceKind: 'slack' | 'discourse' = 'slack',
    field: 'email' | 'name' | 'handle' = 'email',
  ) {
    const connectionId = await seedConnection(tx, sourceKind);
    const ingestRunId = await seedIngestRun(tx, connectionId);
    const [member] = await tx.insert(schema.members).values({}).returning();
    if (member === undefined) throw new Error('no member');
    const [identity] = await tx
      .insert(schema.identities)
      .values({
        connectionId,
        memberId: member.id,
        sourceKind,
        externalId: crypto.randomUUID(),
      })
      .returning();
    if (identity === undefined) throw new Error('no identity');
    await tx.insert(schema.observations).values({
      identityId: identity.id,
      field,
      value: email,
      valueNorm: email,
      verified: true,
      observedAt: new Date(),
      ingestRunId,
    });
    return identity.id;
  }

  async function expectExactCounts(ws: string) {
    await t.db.tenant(ws, async (tx) => {
      const drift = await tx.execute(sql`
        (select kind, value, count(*)::int as n from identity_keys group by kind, value
          except select kind, value, n from identity_key_counts)
        union all
        (select kind, value, n from identity_key_counts
          except select kind, value, count(*)::int from identity_keys group by kind, value)`);
      expect(drift.rows).toEqual([]);
    });
  }

  it.each([
    ['name', 'Prince'],
    ['handle', 'ada'],
    ['email', 'not an address'],
  ] as const)(
    'records a completed zero-key %s derivation and skips the next walk',
    async (field, value) => {
      const ws = await seedWorkspace(t.system);
      const id = await t.db.tenant(ws, (tx) => account(tx, value, 'slack', field));
      expect(await t.db.tenant(ws, (tx) => keysNeedRebuild(tx))).toBe(true);
      // A failed transaction cannot leave a completion marker or diagnostic behind.
      await expect(
        t.db.tenant(ws, async (tx) => {
          await lockWorkspace(tx);
          expect(await rebuildKeys(tx, [id])).toMatchObject({
            keys: 0,
            unkeyable: [],
            keyless: [id],
          });
          throw new Error('crash before commit');
        }),
      ).rejects.toThrow('crash before commit');
      await t.db.tenant(ws, async (tx) => {
        expect((await tx.select().from(schema.identities))[0]?.keysVersion).toBeNull();
        expect((await keyVersionStatus(tx)).unkeyableIdentities).toBe(0);
        expect(await keysNeedRebuild(tx)).toBe(true);
      });
      expect(await rebuildStaleKeys(tenantOf(ws))).toMatchObject({
        rebuilt: true,
        behind: false,
        identities: 1,
        keys: 0,
        unkeyable: 0,
        keyless: 1,
      });
      await t.db.tenant(ws, async (tx) => {
        expect((await tx.select().from(schema.identities))[0]?.keysVersion).toBe(
          BLOCKING_KEY_VERSION,
        );
        expect(await keysNeedRebuild(tx)).toBe(false);
        expect(await scopedKeylessIds(tx, [id])).toEqual([]);
        // Zero keys is not a failure: nothing goes on the settings row, so
        // concurrent ingest pages never queue on it.
        expect(await keyVersionStatus(tx)).toMatchObject({
          unkeyableIdentities: 0,
          unkeyableIdentityIds: [],
        });
      });
      expect(await rebuildStaleKeys(tenantOf(ws))).toMatchObject({ rebuilt: false, pages: 0 });
      // A changed version must try zero-key identities again, in either direction.
      for (const version of [BLOCKING_KEY_VERSION - 1, BLOCKING_KEY_VERSION + 1]) {
        await t.db.tenant(ws, (tx) =>
          tx.execute(sql`update identities set keys_version = ${version}`),
        );
        expect(await t.db.tenant(ws, (tx) => keysNeedRebuild(tx))).toBe(true);
        expect(await rebuildStaleKeys(tenantOf(ws))).toMatchObject({ identities: 1, keyless: 1 });
      }
      const other = await seedWorkspace(t.system);
      await t.db.tenant(other, async (tx) => {
        const result = await tx.execute(
          sql`update identities set keys_version = null where id = ${id}`,
        );
        expect(result.rowCount).toBe(0);
      });
      expect(await t.db.tenant(ws, (tx) => keysNeedRebuild(tx))).toBe(false);
    },
  );

  it('repairs evidence appended by a rolled-back worker after zero-key completion', async () => {
    const ws = await seedWorkspace(t.system);
    const id = await t.db.tenant(ws, async (tx) => {
      const id = await account(tx, 'Prince', 'slack', 'name');
      await rebuildKeys(tx, [id]);
      expect(await keysNeedRebuild(tx)).toBe(false);
      // The previous normalizer could leave a wrapped email without a key row.
      await tx.execute(sql`insert into observations(identity_id, field, value, value_norm, verified, observed_at, ingest_run_id)
        select identity_id, 'email', '<mailto:ada@personal.dev>', 'ada@personal.dev', true, now(), ingest_run_id
        from observations where identity_id = ${id}`);
      expect(await scopedKeylessIds(tx, [id])).toEqual([id]);
      return id;
    });
    expect(await rebuildStaleKeys(tenantOf(ws))).toMatchObject({ identities: 1, keyless: 0 });
    await t.db.tenant(ws, async (tx) => {
      const keys = await tx.execute(
        sql`select value from identity_keys where identity_id = ${id} and kind = 'email'`,
      );
      expect(keys.rows).toEqual([{ value: 'ada@personal.dev' }]);
      expect(await keysNeedRebuild(tx)).toBe(false);
    });
    await expectExactCounts(ws);
  });

  it('does not mark counts pending or recount, and matching completes between repair pages', async () => {
    const ws = await seedWorkspace(t.system);
    const current = await t.db.tenant(ws, async (tx) => {
      const id = await account(tx, 'current@personal.dev');
      await rebuildKeys(tx, [id]);
      await account(tx, 'current@personal.dev', 'discourse'); // increments an existing count
      await account(tx, 'new@personal.dev'); // creates new count rows
      return id;
    });
    const paused = gate();
    const resume = gate();
    const statements: string[] = [];
    const dialect = new PgDialect();
    let pages = 0;
    const tenant: KeyRebuildRunner = async (fn) => {
      const result = await t.db.tenant(ws, async (tx) => {
        const spy = vi.spyOn(tx, 'execute');
        try {
          return await fn(tx);
        } finally {
          for (const [query] of spy.mock.calls) {
            statements.push(
              typeof query === 'string' ? query : dialect.sqlToQuery(query.getSQL()).sql,
            );
          }
          spy.mockRestore();
        }
      });
      if (typeof result === 'object' && result !== null && 'scanned' in result && ++pages === 1) {
        paused.resolve();
        await resume.promise;
      }
      return result;
    };
    const walk = rebuildStaleKeys(tenant, { pageSize: 1 });
    try {
      await Promise.race([
        paused.promise,
        walk.then(() => {
          throw new Error('walk did not pause');
        }),
      ]);
      await expectExactCounts(ws);
      const sent: string[] = [];
      await t.db.tenant(ws, async (tx) => {
        expect(await keysBehind(tx)).toBe(false);
        await pipelineJobs().matchIdentity.run(
          tx,
          { workspaceId: ws, identityId: current },
          {
            db: t.db,
            jobId: crypto.randomUUID(),
            jobName: 'match.identity',
            now: () => new Date(),
            log: () => {},
            enqueue: async (job) => {
              sent.push(job.name);
              return null;
            },
          },
        );
        const row = await tx.execute<{ matched: boolean }>(sql`
          select initial_matched_at is not null as matched from identities where id = ${current}`);
        expect(row.rows[0]?.matched).toBe(true);
      });
      expect(sent).not.toContain('match.identity');
      expect(sent).not.toContain('keys.rebuild');
    } finally {
      resume.resolve();
      await walk;
    }
    expect(
      statements.some((statement) => statement.includes("jsonb_build_object('keyCountsPending'")),
    ).toBe(false);
    expect(statements.some((statement) => statement.includes('group by k.kind, k.value'))).toBe(
      false,
    );
    expect(await t.db.tenant(ws, (tx) => keysBehind(tx))).toBe(false);
    await expectExactCounts(ws);
  });

  it('replays an interrupted keyless walk without recounting committed keys twice', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      await account(tx, 'shared@personal.dev');
      await account(tx, 'shared@personal.dev', 'discourse');
    });
    let pages = 0;
    const failSecond: KeyRebuildRunner = (fn) =>
      t.db.tenant(ws, async (tx) => {
        const result = await fn(tx);
        if (typeof result === 'object' && result !== null && 'scanned' in result && ++pages === 2)
          throw new Error('second page failed');
        return result;
      });
    await expect(rebuildStaleKeys(failSecond, { pageSize: 1 })).rejects.toThrow(
      'second page failed',
    );
    await expectExactCounts(ws);
    await t.db.tenant(ws, async (tx) => {
      // A keyed identity needs no completion marker (its key rows are what the
      // probe reads), so the committed page shows as keys, not as a marker.
      const markers = (await tx.select().from(schema.identities)).map((i) => i.keysVersion);
      expect(markers.filter((v) => v === null)).toHaveLength(2);
      const keyed = await tx.execute<{ n: number }>(
        sql`select count(distinct identity_id)::int as n from identity_keys`,
      );
      expect(keyed.rows[0]?.n).toBe(1);
      expect(await keysBehind(tx)).toBe(false);
    });
    expect(await rebuildStaleKeys(tenantOf(ws), { pageSize: 1 })).toMatchObject({
      rebuilt: true,
      behind: false,
      identities: 1,
    });
    await expectExactCounts(ws);
    expect((await rebuildStaleKeys(tenantOf(ws))).rebuilt).toBe(false);
  });

  it('keys new evidence even when the identity already has a zero-key completion marker', async () => {
    const ws = await seedWorkspace(t.system);
    const id = await t.db.tenant(ws, (tx) => account(tx, 'Prince', 'slack', 'name'));
    await rebuildStaleKeys(tenantOf(ws));
    await t.db.tenant(ws, async (tx) => {
      await lockWorkspace(tx);
      const [original] = await tx.select().from(schema.observations);
      if (original === undefined) throw new Error('missing observation');
      await tx.insert(schema.observations).values({
        identityId: id,
        ingestRunId: original.ingestRunId,
        field: 'email',
        value: 'prince@personal.dev',
        valueNorm: 'prince@personal.dev',
        verified: true,
        observedAt: new Date(),
      });
      // Every ingest writer calls rebuildKeys directly for touched identities.
      const result = await rebuildKeys(tx, [id]);
      expect(result.keys).toBeGreaterThan(0);
      expect(result.unkeyable).toEqual([]);
      expect(await keysNeedRebuild(tx)).toBe(false);
    });
    await expectExactCounts(ws);
  });

  it('starts a worker rebuild for a keyless observation beside otherwise current keys', async () => {
    const ws = await seedWorkspace(t.system);
    const ids = await t.db.tenant(ws, async (tx) => {
      // The rolled-back normaliser could not read the wrapper and wrote no keys.
      const old = await account(tx, '<mailto:ada@personal.dev>');
      const fresh = await account(tx, 'ada@personal.dev', 'discourse');
      await rebuildKeys(tx, [fresh]);
      return [old, fresh];
    });
    const enqueued: string[] = [];
    await enqueueBehindKeyRebuilds(t.db, async (id) => {
      enqueued.push(id);
    });
    expect(enqueued).toContain(ws);
    const report = await rebuildStaleKeys(tenantOf(ws), { pageSize: 1 });
    expect(report).toMatchObject({ rebuilt: true, behind: false, identities: 1 });
    await t.db.tenant(ws, async (tx) => {
      expect(await keysBehind(tx)).toBe(false);
      const keys = await tx.select().from(schema.identityKeys);
      expect(keys.some((k) => k.identityId === ids[0] && k.value === 'ada@personal.dev')).toBe(
        true,
      );
      const report = await matchIdentities(tx, ids);
      expect(report.candidates).toBe(1);
    });
    expect((await rebuildStaleKeys(tenantOf(ws))).rebuilt).toBe(false);
  });

  it('matches a keyless identity before the startup repair job runs (pg-boss)', async () => {
    const ws = await seedWorkspace(t.system);
    const old = await t.db.tenant(ws, async (tx) => {
      const old = await account(tx, '<mailto:ada@personal.dev>');
      const fresh = await account(tx, 'ada@personal.dev', 'discourse');
      await rebuildKeys(tx, [fresh]);
      return old;
    });
    const jobs = pipelineJobs();
    const worker = createWorker({
      db: t.db,
      connectionString: t.url,
      jobs: [
        jobs.matchIdentity,
        jobs.keysRebuild,
        jobs.recompute,
      ] as unknown as JobDefinition<never>[],
      work: false,
    });
    await worker.start();
    try {
      await enqueueBehindKeyRebuilds(t.db, (workspaceId) =>
        worker.enqueue(jobs.keysRebuild, { workspaceId }),
      );
      expect(await t.db.tenant(ws, (tx) => keysBehind(tx))).toBe(false);
      await worker.enqueue(jobs.matchIdentity, { workspaceId: ws, identityId: old });
      // Fetch only matching: the startup walk is deliberately still queued.
      const [job] = await worker.boss.fetch<MatchIdentityPayload>('match.identity');
      if (job === undefined) throw new Error('missing match job');
      const ctx: JobContext = {
        db: t.db,
        jobId: job.id,
        jobName: job.name,
        log: () => {},
        now: () => new Date(),
        enqueue: (definition, payload, options) => worker.enqueue(definition, payload, options),
      };
      await t.db.tenant(ws, (tx) => jobs.matchIdentity.run(tx, job.data, ctx));
      await worker.boss.complete('match.identity', job.id);
      await t.db.tenant(ws, async (tx) => {
        const rows = await tx.select().from(schema.identities);
        expect(new Set(rows.map((i) => i.memberId)).size).toBe(1);
        expect(await keysBehind(tx)).toBe(false);
      });
      // A later startup walk cannot be required to rematch the completed job.
      await rebuildStaleKeys(tenantOf(ws));
    } finally {
      await worker.stop();
    }
  });

  it('the new rebuild walk releases an identity-only parked job from before upgrade', async () => {
    const ws = await seedWorkspace(t.system);
    const id = await t.db.tenant(ws, (tx) => account(tx, '<mailto:ada@upgrade.dev>'));
    const jobs = pipelineJobs();
    const worker = createWorker({
      db: t.db,
      connectionString: t.url,
      work: false,
      jobs: [jobs.matchIdentity, jobs.keysRebuild] as unknown as JobDefinition<never>[],
    });
    await worker.start();
    try {
      const parked = await worker.boss.send(
        jobs.matchIdentity.name,
        { workspaceId: ws, identityId: id, parked: true },
        { singletonKey: id, startAfter: new Date(Date.now() + 3600_000) },
      );
      await jobs.keysRebuild.run(
        { workspaceId: ws },
        {
          db: t.db,
          jobId: crypto.randomUUID(),
          jobName: jobs.keysRebuild.name,
          now: () => new Date(),
          log: () => {},
          enqueue: (definition, payload, options) => worker.enqueue(definition, payload, options),
          release: (queue, workspaceId) =>
            releaseParked(worker.boss, 'pgboss', queue, workspaceId, 0),
        },
      );
      const ready = await worker.boss.fetch(jobs.matchIdentity.name);
      expect(ready.map((job) => job.id)).toContain(parked);
    } finally {
      await worker.stop();
    }
  });

  it('tries a wholly keyless workspace, but does not strand unkeyable or erased observations', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      await account(tx, '<mailto:ada@solo.dev>');
      await account(tx, 'not an address');
      await account(tx, null); // retained erasure stamp
    });
    expect(await rebuildStaleKeys(tenantOf(ws), { pageSize: 1 })).toMatchObject({
      rebuilt: true,
      behind: false,
      identities: 2,
    });
    // Completed zero-key derivations are current too.
    expect(await t.db.tenant(ws, (tx) => keysBehind(tx))).toBe(false);
    expect(await t.db.tenant(ws, (tx) => keysNeedRebuild(tx))).toBe(false);
    expect((await rebuildStaleKeys(tenantOf(ws))).rebuilt).toBe(false);
    const empty = await seedWorkspace(t.system);
    await t.db.tenant(empty, (tx) => account(tx, null));
    expect((await rebuildStaleKeys(tenantOf(empty))).rebuilt).toBe(false);
  });
});
