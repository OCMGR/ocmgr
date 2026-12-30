import type { QuizResultSnapshot } from '@ocmgr/core';
import { link, schema, type TenantTx } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  linkMeta,
  memberOf,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
  userActor,
} from '../../db/test/harness.js';
import { ingest } from '../src/ingest.js';
import { getMember } from '../src/query.js';
import { quizResultsReadQuery, readQuizResults, recordQuizResults } from '../src/quiz-results.js';
import { redactMember } from '../src/redact.js';
import { unmergeLink } from '../src/unmerge.js';

async function seedIdentity(tx: TenantTx, connectionId: string, options: { externalId: string }) {
  const [member] = await tx.insert(schema.members).values({}).returning();
  if (!member) throw new Error('Missing test member');
  const [identity] = await tx
    .insert(schema.identities)
    .values({
      connectionId,
      sourceKind: 'circle',
      externalId: options.externalId,
      memberId: member.id,
    })
    .returning();
  if (!identity) throw new Error('Missing test identity');
  return { id: identity.id, memberId: member.id, connectionId };
}

const first = '2026-09-01T10:00:00.000Z';
const later = '2026-09-02T10:00:00.000Z';
const snapshot = (changes: Partial<QuizResultSnapshot> = {}): QuizResultSnapshot => ({
  externalId: '42:user:7',
  courseId: '10',
  quizId: '20',
  attemptId: '30',
  attemptCreatedAt: first,
  result: 'failed',
  observedAt: first,
  ...changes,
});

describe.skipIf(databaseUrl() === null)('current account quiz results', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  async function setup() {
    const ws = await seedWorkspace(t.system);
    const data = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'circle');
      await tx
        .update(schema.connections)
        .set({ config: { communityId: '42' } })
        .where(eq(schema.connections.id, connectionId));
      return {
        connectionId,
        identity: await seedIdentity(tx, connectionId, { externalId: '42:user:7' }),
      };
    });
    return { ws, ...data };
  }
  it('records and announces only known accounts, without observations or matcher effects', async () => {
    const { ws, connectionId, identity } = await setup();
    await t.db.tenant(ws, async (tx) => {
      const result = await ingest(tx, {
        connectionId,
        ingestRunId: await seedIngestRun(tx, connectionId),
        fragments: [],
        activities: [],
        quizResults: [snapshot(), snapshot(), snapshot({ externalId: 'unknown' })],
      });
      expect(result).toMatchObject({
        identitiesCreated: 0,
        observations: 0,
        activityEvents: 1,
        touchedIdentityIds: [identity.id],
        quizResults: { written: 1, unknown: 1, erased: 0 },
      });
      expect(await tx.select().from(schema.outboundEvents)).toMatchObject([
        { topic: 'activity.created', payload: { type: 'circle.quiz_failed' } },
      ]);
      expect(await tx.select().from(schema.identityKeys)).toHaveLength(0);
      expect((await getMember(tx, identity.memberId)).identities[0]?.quizResults).toBeUndefined();
      expect(
        (await getMember(tx, identity.memberId, { fields: ['quizResults'] })).identities[0]
          ?.quizResults,
      ).toMatchObject({
        hasMore: false,
        records: [{ result: 'failed', attemptCreatedAt: first, observedAt: first }],
      });
    });
  });
  it.each(['one page', 'two pages'] as const)(
    'keeps the latest attempt across %s and ignores stale replays',
    async (mode) => {
      const { ws, connectionId, identity } = await setup();
      await t.db.tenant(ws, async (tx) => {
        const write = async (quizResults: QuizResultSnapshot[]) =>
          ingest(tx, {
            connectionId,
            ingestRunId: await seedIngestRun(tx, connectionId),
            fragments: [],
            activities: [],
            quizResults,
          });
        const old = snapshot({ attemptCreatedAt: '2026-09-01T09:59:59.123100Z' });
        const pass = snapshot({
          attemptId: '31',
          result: 'passed',
          attemptCreatedAt: '2026-09-01T10:59:59.123783+01:00',
        });
        if (mode === 'two pages') await write([old]);
        const result = await write(mode === 'one page' ? [old, pass] : [pass]);
        expect(result.activityEvents).toBe(1);
        expect((await write([{ ...old, observedAt: later }])).activityEvents).toBe(0);
        expect((await readQuizResults(tx, [identity.id])).get(identity.id)?.records).toMatchObject([
          { result: 'passed', attemptId: '31', attemptCreatedAt: '2026-09-01T09:59:59.123783Z' },
        ]);
        expect(await tx.select().from(schema.outboundEvents)).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              payload: expect.objectContaining({ type: 'circle.quiz_passed' }),
            }),
          ]),
        );
      });
    },
  );

  it('updates mutable results, preserves stale/absent values and makes unknown explicit', async () => {
    const { ws, connectionId, identity } = await setup();
    await t.db.tenant(ws, async (tx) => {
      await recordQuizResults(tx, connectionId, [snapshot()]);
      expect((await recordQuizResults(tx, connectionId, [snapshot()])).written).toBe(0);
      await recordQuizResults(tx, connectionId, [
        snapshot({ result: 'passed', observedAt: later }),
      ]);
      await recordQuizResults(tx, connectionId, [snapshot()]);
      await recordQuizResults(tx, connectionId, []);
      expect((await readQuizResults(tx, [identity.id])).get(identity.id)?.records[0]?.result).toBe(
        'passed',
      );
      await recordQuizResults(tx, connectionId, [
        snapshot({ result: null, observedAt: '2026-09-03T10:00:00Z' }),
      ]);
      expect(
        (await readQuizResults(tx, [identity.id])).get(identity.id)?.records[0]?.result,
      ).toBeNull();
    });
  });
  it('refuses an older attempt even when observed later, but accepts a newer attempt', async () => {
    const { ws, connectionId, identity } = await setup();
    await t.db.tenant(ws, async (tx) => {
      await recordQuizResults(tx, connectionId, [snapshot()]);
      expect(
        (
          await recordQuizResults(tx, connectionId, [
            snapshot({
              attemptId: '29',
              attemptCreatedAt: '2026-08-01T10:00:00Z',
              observedAt: later,
            }),
          ])
        ).written,
      ).toBe(0);
      await recordQuizResults(tx, connectionId, [
        snapshot({ attemptId: '31', attemptCreatedAt: later, observedAt: later }),
      ]);
      expect(
        (await readQuizResults(tx, [identity.id])).get(identity.id)?.records[0]?.attemptId,
      ).toBe('31');
    });
  });
  it('retains account ownership across merge and split', async () => {
    const { ws, connectionId, identity } = await setup();
    await t.db.tenant(ws, async (tx) => {
      const second = await seedIdentity(tx, connectionId, { externalId: '42:user:8' });
      await recordQuizResults(tx, connectionId, [
        snapshot(),
        snapshot({ externalId: '42:user:8', result: 'passed' }),
      ]);
      const { linkId } = await link(tx, identity.id, second.id, linkMeta());
      const merged = await getMember(tx, await memberOf(tx, identity.id), {
        fields: ['quizResults'],
      });
      expect(merged.identities.map((i) => i.quizResults?.records[0]?.result).sort()).toEqual([
        'failed',
        'passed',
      ]);
      await unmergeLink(tx, linkId, { by: userActor, reason: 'Quiz account test' });
      expect(await memberOf(tx, identity.id)).not.toBe(await memberOf(tx, second.id));
      expect(
        (await readQuizResults(tx, [identity.id, second.id])).get(identity.id)?.records[0]?.result,
      ).toBe('failed');
    });
  });
  it('enforces RLS and source-account ownership even on direct SQL', async () => {
    const { ws, connectionId, identity } = await setup();
    const other = await seedWorkspace(t.system);
    await t.db.tenant(ws, (tx) => recordQuizResults(tx, connectionId, [snapshot()]));
    expect(await t.db.tenant(other, (tx) => readQuizResults(tx, [identity.id]))).toEqual(new Map());
    await expect(
      t.db.tenant(other, (tx) => recordQuizResults(tx, connectionId, [snapshot()])),
    ).rejects.toThrow();
    const wrong = await t.db.tenant(ws, (tx) => seedConnection(tx, 'circle'));
    await expect(
      t.db.tenant(ws, (tx) =>
        tx.insert(schema.identityQuizResults).values({
          connectionId: wrong,
          identityId: identity.id,
          courseId: '1',
          quizId: '2',
          attemptId: '3',
          attemptCreatedAt: new Date(first),
          observedAt: new Date(first),
        }),
      ),
    ).rejects.toThrow();
  });
  it('clears all provider identifiers on erasure, blocks replay and withholds legacy twins', async () => {
    const { ws, connectionId, identity } = await setup();
    const twin = await t.db.tenant(ws, async (tx) => {
      const second = await seedConnection(tx, 'circle');
      await tx
        .update(schema.connections)
        .set({ config: { communityId: '42' } })
        .where(eq(schema.connections.id, second));
      const account = await seedIdentity(tx, second, { externalId: '42:user:7' });
      await recordQuizResults(tx, connectionId, [snapshot()]);
      await recordQuizResults(tx, second, [snapshot()]);
      return { connectionId: second, account };
    });
    await redactMember(t.db, ws, { memberId: identity.memberId, reason: 'Quiz erasure test' });
    await t.db.tenant(ws, async (tx) => {
      const erasedRows = await tx.select().from(schema.identityQuizResults);
      expect(erasedRows).toHaveLength(2);
      for (const row of erasedRows)
        expect(row).toMatchObject({
          courseId: null,
          quizId: null,
          attemptId: null,
          attemptCreatedAt: null,
          result: null,
          observedAt: null,
          redactedAt: expect.any(Date),
        });
      expect(
        (await recordQuizResults(tx, connectionId, [snapshot({ observedAt: later })])).erased,
      ).toBe(1);
      expect(
        (await recordQuizResults(tx, twin.connectionId, [snapshot({ observedAt: later })])).erased,
      ).toBe(1);
      expect(
        (await getMember(tx, twin.account.memberId, { fields: ['quizResults'] })).identities[0]
          ?.quizResults,
      ).toBeUndefined();
    });
    await expect(
      t.db.tenant(ws, (tx) =>
        tx
          .update(schema.identityQuizResults)
          .set({ result: 'passed', observedAt: new Date(later) }),
      ),
    ).rejects.toThrow();
    await expect(t.db.tenant(ws, (tx) => tx.delete(schema.identityQuizResults))).rejects.toThrow();
    const live = await setup();
    await t.db.tenant(live.ws, async (tx) => {
      await recordQuizResults(tx, live.connectionId, [snapshot()]);
      await tx.insert(schema.auditEvents).values({
        actorType: 'system',
        action: 'member.redacted',
        subjects: { twinIdentityIds: [live.identity.id] },
      });
      expect(
        (await getMember(tx, live.identity.memberId, { fields: ['quizResults'] })).identities[0]
          ?.quizResults,
      ).toBeUndefined();
    });
  });
  it.skipIf(process.env.DATABASE_PERFORMANCE_BENCHMARK !== '1')(
    'bounds the actual read plan on a large account',
    async () => {
      const { ws, connectionId, identity } = await setup();
      await t.db.tenant(ws, async (tx) => {
        await tx.execute(sql`insert into identity_quiz_results (connection_id, identity_id, course_id, quiz_id, attempt_id, attempt_created_at, observed_at, result)
        select ${connectionId}::uuid, ${identity.id}::uuid, '10', n::text, n::text, ${first}::timestamptz, ${first}::timestamptz, 'passed'
        from generate_series(1, 10000) n`);
      });
      await t.system.execute(sql`ANALYZE identity_quiz_results`);
      await t.db.tenant(ws, async (tx) => {
        const explained = await tx.execute(
          sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${quizResultsReadQuery([identity.id])}`,
        );
        const serialized = JSON.stringify(explained.rows);
        expect(serialized).toContain('identity_quiz_results_identity_idx');
        const nodes: Record<string, unknown>[] = [];
        function walk(value: unknown): void {
          if (Array.isArray(value)) {
            for (const item of value) walk(item);
            return;
          }
          if (value && typeof value === 'object') {
            const object = value as Record<string, unknown>;
            if (object['Node Type']) nodes.push(object);
            for (const item of Object.values(object)) walk(item);
          }
        }
        walk(explained.rows);
        const scan = nodes.find(
          (node) => node['Index Name'] === 'identity_quiz_results_identity_idx',
        );
        expect(scan?.['Actual Rows']).toBeLessThanOrEqual(101);
        expect(
          nodes.some((node) => node['Node Type'] === 'Limit' && node['Actual Rows'] === 101),
        ).toBe(true);
        expect(
          nodes.some(
            (node) =>
              node['Node Type'] === 'Seq Scan' && node['Relation Name'] === 'identity_quiz_results',
          ),
        ).toBe(false);
      });
    },
  );
  it('caps account reads with an indexed per-account limit and explicit hasMore', async () => {
    const { ws, connectionId, identity } = await setup();
    await t.db.tenant(ws, async (tx) => {
      await recordQuizResults(
        tx,
        connectionId,
        Array.from({ length: 150 }, (_, index) => snapshot({ quizId: String(1000 + index) })),
      );
      const read = (await readQuizResults(tx, [identity.id])).get(identity.id);
      expect(read?.records).toHaveLength(100);
      expect(read?.hasMore).toBe(true);
      const index = await tx.execute<{ indexdef: string }>(
        sql`select indexdef from pg_indexes where indexname='identity_quiz_results_identity_idx'`,
      );
      expect(index.rows[0]?.indexdef).toMatch(
        /workspace_id, identity_id, observed_at DESC NULLS LAST, course_id, quiz_id/,
      );
    });
  });
});
