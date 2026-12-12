/**
 * Every path that turns planner settings off after proving stale statistics
 * (ADR 0039) gives the caller its settings back, whatever happens inside.
 *
 * Recovery is forced by answering the estimate probes as near-empty and the
 * witnesses as full, so each path takes its recovery branch on a small
 * fixture. The failures are injected into the first statement after the
 * settings change: a JavaScript error leaves the transaction live, so the
 * path itself must restore; a SQL error aborts it, so the original error must
 * surface and the savepoint rollback restores.
 */
import { schema, type TenantTx, withPlanRecovery } from '@ocmgr/db';
import { type SQLWrapper, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { memberLabels } from '../src/labels.js';
import { listMembers } from '../src/members-list.js';
import { communityNetwork, networkEvidence } from '../src/network.js';
import { deleteAllOrphanedOrganisations } from '../src/organisation-dissolution.js';
import { listOrganisations, rebuildOrganisations } from '../src/organisations.js';
import { listPresence } from '../src/presence.js';
import { communityPulse } from '../src/pulse.js';
import { readWithSinkHistoryPlan } from '../src/sinks/history-plan.js';

const text = (q: string | SQLWrapper) =>
  typeof q === 'string' ? q : new PgDialect().sqlToQuery(q.getSQL()).sql;
const settings = sql`select current_setting('jit') as jit, current_setting('enable_nestloop') as nestloop`;
const SETS = /set_config\('(enable_nestloop|jit)','off'/;

type Failure = 'javascript' | 'sql' | 'none';
/** A tenant handle that forces recovery and fails the first recovered statement. */
function forced(tx: TenantTx, failure: Failure, seen: { set: boolean }): TenantTx {
  let armed = false;
  return new Proxy(tx, {
    get(target, key, receiver) {
      if (key !== 'execute') return Reflect.get(target, key, receiver);
      return async (q: string | SQLWrapper) => {
        const s = text(q);
        if (s.startsWith('explain (format json)'))
          return { rows: [{ 'QUERY PLAN': [{ Plan: { 'Plan Rows': 1 } }] }] };
        if (/_sample\b/.test(s)) return { rows: [{ n: 100 }] };
        if (SETS.test(s)) {
          seen.set = true;
          armed = true;
          return target.execute(q);
        }
        if (armed && failure !== 'none' && !s.includes('set_config(')) {
          armed = false;
          if (failure === 'javascript') throw new Error('injected javascript failure');
          return target.execute(sql`select 1/0`);
        }
        return target.execute(q);
      };
    },
  });
}

const labelPairs = [
  ['member_tags', 'tags'],
  ['segment_members', 'segments'],
  ['member_custom_values', 'custom_fields'],
] as const;
type LabelRead = { relation: string; jit: string; nestloop: string };

/**
 * Label reads use Drizzle select builders, which bypass tx.execute. Intercept
 * their final thenable, after the entire query is built, so an injected error
 * happens inside the recovered callback rather than at an estimate probe.
 */
function forcedLabels(
  tx: TenantTx,
  stale: string | 'healthy' | 'tiny',
  failure: Failure,
  seen: { changes: number; reads: LabelRead[] },
): TenantTx {
  const recovered = labelPairs.find((pair) => pair.some((relation) => relation === stale))?.[0];
  const wrapBuilder = (builder: object): object =>
    new Proxy(builder, {
      get(target, key) {
        if (key === 'then') {
          return (resolve: (value: unknown) => unknown, reject: (error: unknown) => unknown) => {
            const read = async () => {
              const query = text(target as SQLWrapper);
              const relation = labelPairs.find(([name]) => query.includes(`from "${name}"`))?.[0];
              if (!relation) throw new Error(`unexpected label builder: ${query}`);
              const [current] = (await tx.execute<{ jit: string; nestloop: string }>(settings))
                .rows;
              if (!current) throw new Error('missing planner settings');
              seen.reads.push({ relation, ...current });
              if (relation === recovered && failure !== 'none') {
                if (failure === 'javascript') throw new Error('injected label javascript failure');
                return tx.execute(sql`select 1/0`);
              }
              return await (target as PromiseLike<unknown>);
            };
            return read().then(resolve, reject);
          };
        }
        const value = Reflect.get(target, key);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          const next: unknown = Reflect.apply(value, target, args);
          return next !== null && typeof next === 'object' ? wrapBuilder(next) : next;
        };
      },
    });
  return new Proxy(tx, {
    get(target, key, receiver) {
      if (key === 'select')
        return (...args: unknown[]) => wrapBuilder(Reflect.apply(target.select, target, args));
      if (key !== 'execute') return Reflect.get(target, key, receiver);
      return async (q: string | SQLWrapper) => {
        const query = text(q);
        if (query.startsWith('explain (format json)')) {
          const underestimated = stale === 'tiny' || query.includes(`from "${stale}"`);
          return {
            rows: [{ 'QUERY PLAN': [{ Plan: { 'Plan Rows': underestimated ? 1 : 1000 } }] }],
          };
        }
        if (/member_labels_sample\b/.test(query))
          return { rows: [{ n: stale === 'tiny' ? 1 : 8 }] };
        if (query.includes('set_config(')) seen.changes++;
        return target.execute(q);
      };
    },
  });
}

describe.skipIf(databaseUrl() === null)('planner settings are restored on every path', () => {
  let t: TestDatabase;
  let ws: string;
  let sinkId: string;
  let labelMemberId: string;
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    sinkId = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      const run = await seedIngestRun(tx, connectionId);
      const ada = await seedIdentity(tx, connectionId, { activity: 3 });
      labelMemberId = ada.memberId;
      await tx.insert(schema.observations).values({
        identityId: ada.id,
        ingestRunId: run,
        field: 'email',
        value: 'ada@acme.io',
        valueNorm: 'ada@acme.io',
        verified: true,
        observedAt: new Date(),
      });
      await rebuildOrganisations(tx);
      const [sink] = await tx
        .insert(schema.sinks)
        .values({
          name: 'crm',
          kind: 'crm',
          mapping: 'hubspot',
          connectionId,
          enabled: true,
          topics: ['member.updated'],
        })
        .returning({ id: schema.sinks.id });
      if (!sink) throw new Error('missing sink');
      return sink.id;
    });
  });
  afterAll(async () => {
    await t?.close();
  });

  const paths: [string, (tx: TenantTx) => Promise<unknown>][] = [
    ['members', (tx) => listMembers(tx, { sort: 'impact' })],
    // A page's decoration on underestimated identities.
    ['members default page', (tx) => listMembers(tx)],
    ['organisations', (tx) => listOrganisations(tx, { sort: 'impact' })],
    ['organisation rebuild', (tx) => rebuildOrganisations(tx)],
    ['full rebuild orphan cleanup', (tx) => deleteAllOrphanedOrganisations(tx)],
    ['presence', (tx) => listPresence(tx, {})],
    ['pulse', (tx) => communityPulse(tx)],
    ['network graph', (tx) => communityNetwork(tx)],
    ['network evidence', (tx) => networkEvidence(tx, { memberId: labelMemberId })],
    [
      'sink history',
      (tx) =>
        readWithSinkHistoryPlan(tx, sinkId, 'receipts', () =>
          tx.execute(sql`select event_id from sink_event_receipts`),
        ),
    ],
  ];

  describe.each(paths)('%s', (_name, run) => {
    it.each([
      ['on', 'on'],
      ['on', 'off'],
      ['off', 'on'],
    ] as const)(
      'restores jit=%s nestloop=%s after a JavaScript error it does not catch',
      async (jit, nestloop) => {
        await t.db.tenant(ws, async (tx) => {
          await tx.execute(
            sql`select set_config('jit',${jit},true),set_config('enable_nestloop',${nestloop},true)`,
          );
          const seen = { set: false };
          await expect(run(forced(tx, 'javascript', seen))).rejects.toThrow(
            'injected javascript failure',
          );
          expect(seen.set, 'the path took its recovery branch').toBe(true);
          // The transaction is still live, and the caller keeps its own settings.
          expect((await tx.execute(settings)).rows).toEqual([{ jit, nestloop }]);
        });
      },
    );

    it('surfaces a SQL error and restores through savepoint rollback', async () => {
      await t.db.tenant(ws, async (tx) => {
        await tx.execute(
          sql`select set_config('jit','on',true),set_config('enable_nestloop','on',true)`,
        );
        const seen = { set: false };
        await expect(
          tx.transaction(async (inner) =>
            run(forced(Object.assign(inner, { workspaceId: ws }) as TenantTx, 'sql', seen)),
          ),
        ).rejects.toMatchObject({ cause: { code: '22012' } });
        expect(seen.set).toBe(true);
        expect((await tx.execute(settings)).rows).toEqual([{ jit: 'on', nestloop: 'on' }]);
      });
    });

    it('leaves the settings alone on success', async () => {
      await t.db.tenant(ws, async (tx) => {
        await tx.execute(
          sql`select set_config('jit','on',true),set_config('enable_nestloop','on',true)`,
        );
        const seen = { set: false };
        await run(forced(tx, 'none', seen));
        expect(seen.set).toBe(true);
        expect((await tx.execute(settings)).rows).toEqual([{ jit: 'on', nestloop: 'on' }]);
      });
    });
  });

  describe.each(labelPairs.flatMap((pair) => [...pair]))('member labels: stale %s', (relation) => {
    const recovered = labelPairs.find((pair) => pair.some((name) => name === relation))?.[0];
    it.each([
      ['on', 'on'],
      ['on', 'off'],
      ['off', 'on'],
    ] as const)(
      'restores jit=%s nestloop=%s after a builder JavaScript error',
      async (jit, nestloop) => {
        await t.db.tenant(ws, async (tx) => {
          await tx.execute(
            sql`select set_config('jit',${jit},true),set_config('enable_nestloop',${nestloop},true)`,
          );
          const seen = { changes: 0, reads: [] as LabelRead[] };
          await expect(
            memberLabels(forcedLabels(tx, relation, 'javascript', seen), [labelMemberId]),
          ).rejects.toThrow('injected label javascript failure');
          expect(seen.reads.at(-1)).toEqual({ relation: recovered, jit: 'off', nestloop: 'off' });
          expect(seen.changes, 'one change statement and one restoration').toBe(2);
          expect((await tx.execute(settings)).rows).toEqual([{ jit, nestloop }]);
        });
      },
    );

    it('surfaces a builder SQL error and restores through savepoint rollback', async () => {
      await t.db.tenant(ws, async (tx) => {
        await tx.execute(
          sql`select set_config('jit','on',true),set_config('enable_nestloop','on',true)`,
        );
        const seen = { changes: 0, reads: [] as LabelRead[] };
        await expect(
          tx.transaction(async (inner) =>
            memberLabels(
              forcedLabels(
                Object.assign(inner, { workspaceId: ws }) as TenantTx,
                relation,
                'sql',
                seen,
              ),
              [labelMemberId],
            ),
          ),
        ).rejects.toMatchObject({ cause: { code: '22012' } });
        expect(seen.reads.at(-1)).toEqual({ relation: recovered, jit: 'off', nestloop: 'off' });
        expect(seen.changes, 'restoration is attempted even in the aborted savepoint').toBe(2);
        expect((await tx.execute(settings)).rows).toEqual([{ jit: 'on', nestloop: 'on' }]);
      });
    });

    it('restores before the next independently healthy label query', async () => {
      await t.db.tenant(ws, async (tx) => {
        await tx.execute(
          sql`select set_config('jit','on',true),set_config('enable_nestloop','on',true)`,
        );
        const seen = { changes: 0, reads: [] as LabelRead[] };
        const result = await memberLabels(forcedLabels(tx, relation, 'none', seen), [
          labelMemberId,
        ]);
        expect(result.get(labelMemberId)).toEqual({ tags: [], segments: [], customFields: [] });
        expect(seen.reads).toEqual(
          labelPairs.map(([name]) => ({
            relation: name,
            jit: name === recovered ? 'off' : 'on',
            nestloop: name === recovered ? 'off' : 'on',
          })),
        );
        expect(seen.changes).toBe(2);
        expect((await tx.execute(settings)).rows).toEqual([{ jit: 'on', nestloop: 'on' }]);
      });
    });
  });

  it.each(['healthy', 'tiny'] as const)(
    'member labels leave %s planner settings unchanged',
    async (state) => {
      await t.db.tenant(ws, async (tx) => {
        await tx.execute(
          sql`select set_config('jit','on',true),set_config('enable_nestloop','on',true)`,
        );
        const seen = { changes: 0, reads: [] as LabelRead[] };
        await memberLabels(forcedLabels(tx, state, 'none', seen), [labelMemberId]);
        expect(seen.changes).toBe(0);
        expect(seen.reads).toEqual(
          labelPairs.map(([relation]) => ({ relation, jit: 'on', nestloop: 'on' })),
        );
        expect((await tx.execute(settings)).rows).toEqual([{ jit: 'on', nestloop: 'on' }]);
      });
    },
  );

  it('the helper turns off only what the recovery needs, and only what is on', async () => {
    await t.db.tenant(ws, async (tx) => {
      await tx.execute(
        sql`select set_config('jit','on',true),set_config('enable_nestloop','on',true)`,
      );
      const inside = await withPlanRecovery(
        tx,
        'jit',
        async () => (await tx.execute(settings)).rows,
      );
      expect(inside).toEqual([{ jit: 'off', nestloop: 'on' }]);
      const joins = await withPlanRecovery(
        tx,
        'joins',
        async () => (await tx.execute(settings)).rows,
      );
      expect(joins).toEqual([{ jit: 'off', nestloop: 'off' }]);
      expect((await tx.execute(settings)).rows).toEqual([{ jit: 'on', nestloop: 'on' }]);
      await tx.execute(
        sql`select set_config('jit','off',true),set_config('enable_nestloop','off',true)`,
      );
      let statements = 0;
      const counted = new Proxy(tx, {
        get(target, key, receiver) {
          if (key !== 'execute') return Reflect.get(target, key, receiver);
          return (q: string | SQLWrapper) => {
            statements++;
            return target.execute(q);
          };
        },
      });
      await withPlanRecovery(counted, 'joins', async () => undefined, {
        jit: 'off',
        nestloop: 'off',
      });
      expect(statements, 'nothing to change, nothing sent').toBe(0);
      await withPlanRecovery(counted, false, async () => undefined);
      expect(statements).toBe(0);
    });
  });

  it('never outlives the transaction on a pooled connection', async () => {
    const pooled =
      "select current_setting('jit') as jit, current_setting('enable_nestloop') as nestloop";
    const before = (await t.pool.query(pooled)).rows;
    await t.db.tenant(ws, (tx) =>
      withPlanRecovery(tx, 'joins', async () => {
        throw new Error('left inside');
      }).catch(() => undefined),
    );
    expect((await t.pool.query(pooled)).rows).toEqual(before);
  });
});
