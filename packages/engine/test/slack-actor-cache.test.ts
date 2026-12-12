import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, lockWorkspace, schema } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { readPieceStore, writePieceStore } from '../src/piece-store.js';
import { redactMember } from '../src/redact.js';
import { erasedSlackActors } from '../src/slack-actor-cache.js';
import { measurePool } from './measure-pool.js';

const key = 'slack:actors';
const cache = (connectionId: string) => ({
  [key]: {
    connectionId,
    teamId: 'TA',
    entries: {
      UERASE: { human: true, checkedAt: '2026-10-31T00:00:00.000Z' },
      UBOT: { human: false, checkedAt: '2026-10-31T00:00:00.000Z' },
      UKEEP: { human: true, checkedAt: '2026-10-31T00:00:00.000Z' },
    },
  },
  'slack:poll': { history: { C1: '100' } },
});

describe.skipIf(databaseUrl() === null)('Slack account classification cache erasure', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());
  it('clears attributable scopes, fences stale writes, and refuses erased twins without touching unrelated tenants or bots', async () => {
    const ws = await seedWorkspace(t.system),
      otherWs = await seedWorkspace(t.system);
    const fixture = await t.db.tenant(ws, async (tx) => {
      const primary = await seedConnection(tx, 'slack');
      const twin = await seedConnection(tx, 'slack');
      const unrelated = await seedConnection(tx, 'github');
      await tx
        .update(schema.connections)
        .set({ config: { teamId: 'TA' } })
        .where(eq(schema.connections.id, primary));
      await tx
        .update(schema.connections)
        .set({ config: { teamId: 'TA' } })
        .where(eq(schema.connections.id, twin));
      await tx
        .update(schema.connections)
        .set({ config: { teamId: 'TB' } })
        .where(eq(schema.connections.id, unrelated));
      const target = await seedIdentity(tx, primary, { externalId: 'UERASE' });
      const twinAccount = await seedIdentity(tx, twin, { externalId: 'UERASE' });
      // Keep the twin's holder alive so the erased-twin guard is necessary.
      await tx.insert(schema.identities).values({
        connectionId: twin,
        sourceKind: 'slack',
        externalId: 'UKEEP',
        memberId: twinAccount.memberId,
      });
      for (const id of [primary, twin, unrelated]) await writePieceStore(tx, id, 0, cache(id));
      return { primary, twin, unrelated, target, twinAccount };
    });
    const foreign = await t.db.tenant(otherWs, async (tx) => {
      const id = await seedConnection(tx, 'slack');
      await tx
        .update(schema.connections)
        .set({ config: { teamId: 'TA' } })
        .where(eq(schema.connections.id, id));
      await writePieceStore(tx, id, 0, cache(id));
      return id;
    });
    await redactMember(t.db, ws, {
      memberId: fixture.target.memberId,
      reason: 'Erase synthetic test member',
    });
    await t.db.tenant(ws, async (tx) => {
      await lockWorkspace(tx);
      for (const id of [fixture.primary, fixture.twin]) {
        const state = await readPieceStore(tx, id);
        expect(state.revision).toBe(2);
        expect(state.store[key]).toBeUndefined();
        expect(state.store['slack:poll']).toEqual({ history: { C1: '100' } });
        expect(await erasedSlackActors(tx, id, ['UERASE', 'UBOT', 'UKEEP'])).toEqual(
          new Set(['UERASE']),
        );
      }
      expect((await readPieceStore(tx, fixture.unrelated)).store).toEqual(cache(fixture.unrelated));
    });
    await expect(
      t.db.tenant(ws, (tx) => writePieceStore(tx, fixture.primary, 1, cache(fixture.primary))),
    ).rejects.toThrow('changed');
    for (const id of [fixture.primary, fixture.twin])
      await t.db.tenant(ws, async (tx) => {
        await lockWorkspace(tx);
        await writePieceStore(tx, id, 2, cache(id));
        expect((await readPieceStore(tx, id)).store[key]).toMatchObject({
          entries: { UBOT: { human: false }, UKEEP: { human: true } },
        });
        expect(JSON.stringify((await readPieceStore(tx, id)).store)).not.toContain('UERASE');
      });
    expect(
      await t.db.tenant(otherWs, async (tx) => (await readPieceStore(tx, foreign)).store),
    ).toEqual(cache(foreign));
    expect(await t.db.tenant(otherWs, (tx) => erasedSlackActors(tx, foreign, ['UERASE']))).toEqual(
      new Set(),
    );
  });

  it.each(['slack-export', 'generic'] as const)(
    'honours erasure originating from %s in the shared Slack namespace',
    async (kind) => {
      const ws = await seedWorkspace(t.system);
      const fixture = await t.db.tenant(ws, async (tx) => {
        const origin = await seedConnection(tx, kind === 'slack-export' ? 'slack' : 'generic');
        const consumer = await seedConnection(tx, 'generic');
        await tx
          .update(schema.connections)
          .set({ config: { connector: 'slack' } })
          .where(eq(schema.connections.id, consumer));
        await tx
          .update(schema.connections)
          .set({ config: { connector: kind === 'slack-export' ? 'slack-export' : 'slack' } })
          .where(eq(schema.connections.id, origin));
        const identity = await seedIdentity(tx, origin, { externalId: 'UERASE' });
        await writePieceStore(tx, consumer, 0, cache(consumer));
        return { identity, consumer };
      });
      await redactMember(t.db, ws, {
        memberId: fixture.identity.memberId,
        reason: 'Erase legacy Slack source account',
      });
      await t.db.tenant(ws, async (tx) => {
        await lockWorkspace(tx);
        expect((await readPieceStore(tx, fixture.consumer)).store[key]).toBeUndefined();
        await writePieceStore(tx, fixture.consumer, 2, cache(fixture.consumer));
        expect(JSON.stringify((await readPieceStore(tx, fixture.consumer)).store)).not.toContain(
          'UERASE',
        );
      });
    },
  );

  it('checks a full supported cache with bounded SQL parameters and retains bot IDs with no graph account', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      await lockWorkspace(tx);
      const id = await seedConnection(tx, 'slack');
      const entries = Object.fromEntries(
        Array.from({ length: 2000 }, (_, i) => [
          `BOT${i}`,
          { human: false, checkedAt: '2026-10-31T00:00:00.000Z' },
        ]),
      );
      if (process.env.DATABASE_PERFORMANCE_BENCHMARK === '1')
        await tx.execute(sql`set local statement_timeout='5s'`);
      await writePieceStore(tx, id, 0, { [key]: { connectionId: id, teamId: 'TA', entries } });
      expect((await readPieceStore(tx, id)).store[key]).toEqual({
        connectionId: id,
        teamId: 'TA',
        entries,
      });
    });
  });
  it.skipIf(process.env.DATABASE_PERFORMANCE_BENCHMARK !== '1')(
    'bounds the actual erasure query in a populated tenant',
    async () => {
      const ws = await seedWorkspace(t.system);
      const connection = await t.db.tenant(ws, (tx) => seedConnection(tx, 'slack'));
      await t.db.tenant(ws, async (tx) => {
        await tx.execute(sql`with seeded as (
        insert into members(workspace_id) select ${ws}::uuid from generate_series(1,50000) returning id
      ) insert into identities(workspace_id,connection_id,member_id,source_kind,external_id)
        select ${ws}::uuid,${connection}::uuid,id,'slack','U'||row_number() over() from seeded`);
        await tx.execute(sql`insert into audit_events(workspace_id,actor_type,action,subjects)
        select ${ws}::uuid,'system','member.redacted',jsonb_build_object('memberId',member_id::text)
        from identities where connection_id=${connection}::uuid and substring(external_id from 2)::int % 10 = 0`);
      });
      await t.superuser.query('analyze identities');
      await t.superuser.query('analyze audit_events');
      const measured = measurePool(t.pool);
      const db = createDb(measured.pool);
      const keys = Array.from({ length: 2000 }, (_, i) => `U${i + 1}`);
      const start = performance.now();
      expect(
        (
          await db.tenant(ws, async (tx) => {
            await lockWorkspace(tx);
            return erasedSlackActors(tx, connection, keys);
          })
        ).size,
      ).toBe(200);
      expect(performance.now() - start).toBeLessThan(5000);
      const query = measured.statements.find((q) =>
        q.text.includes('select distinct candidates.external_id'),
      );
      if (!query) throw new Error('Missing actual cache erasure statement');
      expect(query.values.some((value) => Array.isArray(value) && value.length === 2000)).toBe(
        true,
      );
      expect(query.values.length).toBeLessThan(12);
      const client = await t.pool.connect();
      try {
        await client.query('begin');
        await client.query('set local role ocmgr_app');
        await client.query("select set_config('app.workspace_id',$1,true)", [ws]);
        await client.query("set local statement_timeout='5s'");
        const result = await client.query(
          `explain(analyze,buffers,format json) ${query.text}`,
          query.values,
        );
        const plan = result.rows[0]['QUERY PLAN'][0].Plan;
        writeFileSync(join(tmpdir(), 'slack-actor-cache-plan.json'), JSON.stringify(plan, null, 2));
        expect(plan['Shared Hit Blocks'] + plan['Shared Read Blocks']).toBeLessThan(100000);
        const visit = (node: Record<string, unknown>): void => {
          if (node['Relation Name'] === 'identities' && node['Node Type'] === 'Seq Scan')
            expect(
              Number(node['Actual Rows']) + Number(node['Rows Removed by Filter'] ?? 0),
            ).toBeLessThanOrEqual(2000);
          for (const child of (node.Plans ?? []) as Record<string, unknown>[]) visit(child);
        };
        visit(plan);
      } finally {
        await client.query('rollback');
        client.release();
      }
    },
    120000,
  );
});
