/** Actual redactor-role snapshot writes, including partial payloads and 100-row batches and a 501-row history. */
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, schema, type TenantDb } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import type pg from 'pg';
import { expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { redactMember } from '../src/redact.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const isBatch = (text: string) => text.startsWith('with snapshot_write_');
const isSnapshotWrite = (text: string) =>
  isBatch(text) || text.startsWith('update "audit_events" set "before"');
type Mode = 'original' | 'batch';
type Sent = { text: string; values: unknown[]; rows: number; ms: number };

function meterPool(pool: pg.Pool) {
  const statements: Sent[] = [];
  const control = { mode: 'batch' as Mode, failBatch: 0, batches: 0 };
  const bind = <T extends object>(target: T): T =>
    new Proxy(target, {
      get(t, prop, receiver) {
        const value = Reflect.get(t, prop, receiver);
        if (prop === 'query' && typeof value === 'function')
          return async (...args: unknown[]) => {
            const config = args[0] as string | { text: string; values?: unknown[] };
            const text = typeof config === 'string' ? config : config.text;
            const values =
              (Array.isArray(args[1])
                ? args[1]
                : typeof config === 'string'
                  ? []
                  : config.values) ?? [];
            const send = async (
              queryArgs: unknown[],
              queryText: string,
              queryValues: unknown[],
            ) => {
              const start = performance.now();
              const result = await value.apply(t, queryArgs);
              statements.push({
                text: queryText,
                values: queryValues,
                rows: isBatch(queryText) ? Number(result.rows[0].updated) : (result.rowCount ?? 0),
                ms: performance.now() - start,
              });
              return result;
            };
            if (isSnapshotWrite(text)) {
              control.batches++;
              if (control.failBatch === control.batches)
                throw new Error('injected second snapshot batch failure');
              if (isBatch(text) && control.mode === 'original') {
                // Compare per-row UPDATEs under the same redactor transaction.
                // All other redactMember work stays unchanged.
                expect(values.length % 4).toBe(0);
                let result: pg.QueryResult | undefined;
                let rowCount = 0;
                for (let n = 0; n < values.length; n += 4) {
                  const oldText =
                    'update "audit_events" set "before" = $1, "after" = $2, "reason" = $3 where "audit_events"."id" = $4';
                  const oldValues = values.slice(n, n + 4);
                  result = await send([oldText, oldValues], oldText, oldValues);
                  rowCount += result?.rowCount ?? 0;
                }
                if (!result) throw Error('empty batch');
                return { ...result, rowCount };
              }
            }
            return send(args, text, values);
          };
        if (prop === 'connect' && typeof value === 'function')
          return async () => bind(await value.call(t));
        return typeof value === 'function' ? value.bind(t) : value;
      },
    });
  return { pool: bind(pool), statements, control };
}

type Audit = typeof schema.auditEvents.$inferSelect;
async function seed(t: TestDatabase, db: TenantDb, count: number, state: string, unrelated = 100) {
  await t.superuser.query('analyze audit_events;analyze members;analyze identities');
  const ws = await seedWorkspace(t.system),
    otherWs = await seedWorkspace(t.system);
  const f = await db.tenant(ws, async (tx) => {
    const connection = await seedConnection(tx);
    const person = await seedIdentity(tx, connection),
      bystander = await seedIdentity(tx, connection);
    const expected = new Map<string, Pick<Audit, 'before' | 'after' | 'reason'>>();
    const inserts: (typeof schema.auditEvents.$inferInsert)[] = [];
    for (let n = 0; n < count; n++) {
      const id = randomUUID(),
        keptFrom = randomUUID(),
        keptTo = randomUUID();
      const base = {
        id,
        actorType: 'user' as const,
        actorId: `operator-${n}`,
        groupId: randomUUID(),
      };
      if (n % 3 === 2) {
        const erasedMove = { from: person.memberId, to: randomUUID() };
        const keptMove = { from: keptFrom, to: keptTo };
        const survivor = { ...keptMove, survivor: '  $1 / 007  ', loser: null };
        const before = { untouched: [null, false, '001'] };
        const reason = `retain mixed reason ${n}`;
        const retained = { count: n, kept: [survivor], statusesKept: [survivor] };
        inserts.push({
          ...base,
          actorType: 'system',
          action: 'member.labels_adopted',
          subjects: { moves: [erasedMove, keptMove] },
          before,
          after: {
            count: n,
            kept: [{ ...erasedMove, survivor: 'erase' }, survivor, { survivor: 'unattributed' }],
            statusesKept: [{ ...erasedMove, loser: 'erase' }, survivor, { loser: 'legacy' }],
          },
          reason,
        });
        expected.set(id, { before, after: retained, reason });
      } else {
        inserts.push({
          ...base,
          action: n % 3 === 0 ? 'segment.member_status_changed' : 'member.labels_not_carried',
          subjects:
            n % 3 === 0
              ? { memberId: person.memberId }
              : { from: person.memberId, memberId: randomUUID() },
          before: { status: `old-${n}` },
          // Legacy JSONB can contain arrays although typed audit writers require objects.
          after: (n % 2 ? ['personal', null] : { status: `new-${n}` }) as unknown as Audit['after'],
          reason: `erase-${n}`,
        });
        expected.set(id, { before: null, after: null, reason: null });
      }
    }
    const changed = inserts.length
      ? await tx.insert(schema.auditEvents).values(inserts).returning()
      : [];
    const untouched = await tx
      .insert(schema.auditEvents)
      .values([
        ...Array.from({ length: 100 }, (_, n) => ({
          action: 'segment.member_status_changed',
          actorType: 'user' as const,
          subjects: { memberId: bystander.memberId },
          before: { status: `keep-${n}` },
          after: { status: 'still here' },
          reason: 'keep',
        })),
        {
          action: 'segment.member_status_changed',
          actorType: 'user' as const,
          subjects: { memberId: person.memberId },
          before: null,
          after: null,
          reason: null,
        },
        {
          action: 'member.labels_adopted',
          actorType: 'system' as const,
          subjects: {
            moves: [
              { from: person.memberId, to: randomUUID() },
              { from: randomUUID(), to: randomUUID() },
            ],
          },
          before: null,
          after: { count: 5 },
          reason: 'already pruned',
        },
        {
          action: 'member.merged',
          actorType: 'system' as const,
          subjects: { memberId: person.memberId },
          after: { structural: true },
          reason: 'keep structural event',
        },
      ])
      .returning();
    for (let offset = 100; offset < unrelated; offset += 500) {
      const extra = await tx
        .insert(schema.auditEvents)
        .values(
          Array.from({ length: Math.min(500, unrelated - offset) }, (_, n) => ({
            action: 'segment.member_status_changed',
            actorType: 'user' as const,
            subjects: { memberId: bystander.memberId },
            before: { status: `unrelated-${offset + n}` },
            after: { status: 'retained history' },
            reason: 'keep',
          })),
        )
        .returning();
      untouched.push(...extra);
    }
    return { person, changed, untouched, expected };
  });
  const remote = await db.tenant(otherWs, (tx) =>
    tx
      .insert(schema.auditEvents)
      .values({
        action: 'segment.member_status_changed',
        actorType: 'user',
        subjects: { memberId: f.person.memberId },
        after: { status: 'other tenant' },
      })
      .returning(),
  );
  if (state === 'healthy')
    await t.superuser.query('analyze audit_events;analyze members;analyze identities');
  return { ...f, ws, otherWs, remote };
}
async function verify(db: TenantDb, f: Awaited<ReturnType<typeof seed>>, erased: boolean) {
  const rows = await db.tenant(f.ws, (tx) => tx.select().from(schema.auditEvents));
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const row of f.changed)
    expect(byId.get(row.id)).toEqual(erased ? { ...row, ...f.expected.get(row.id) } : row);
  for (const row of f.untouched) expect(byId.get(row.id)).toEqual(row);
  expect(await db.tenant(f.otherWs, (tx) => tx.select().from(schema.auditEvents))).toEqual(
    f.remote,
  );
}
interface Plan {
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Join Filter'?: number;
  'Shared Hit Blocks'?: number;
  'Shared Read Blocks'?: number;
  Plans?: Plan[];
}
const work = (p: Plan): number =>
  ((p['Actual Rows'] ?? 0) +
    (p['Rows Removed by Filter'] ?? 0) +
    (p['Rows Removed by Join Filter'] ?? 0)) *
    (p['Actual Loops'] ?? 1) +
  (p.Plans ?? []).reduce((sum, child) => sum + work(child), 0);
const bind = (q: Sent) =>
  sql.join(
    q.text
      .split(/\$(\d+)/)
      .map((part, i) => (i % 2 ? sql`${sql.param(q.values[Number(part) - 1])}` : sql.raw(part))),
    sql``,
  );

it.skipIf(databaseUrl() === null)(
  'writes exactly the changed label snapshots in bounded batches',
  async () => {
    const t = await freshDatabase(),
      meter = meterPool(t.pool),
      db = createDb(meter.pool),
      report: unknown[] = [];
    try {
      for (const table of ['audit_events', 'members', 'identities'])
        await t.superuser.query(`alter table ${table} set(autovacuum_enabled=false)`);
      const cases = [0, 1, 8, 100, 101, 501].map((count) => ({ count, unrelated: 100 }));
      if (benchmark) cases.push({ count: 1, unrelated: 10000 }, { count: 501, unrelated: 10000 });
      for (const { count, unrelated } of cases)
        for (const state of ['healthy', 'unseen'])
          for (let repeat = 0; repeat < (benchmark ? 2 : 1); repeat++)
            for (const mode of benchmark
              ? ((repeat % 2 ? ['batch', 'original'] : ['original', 'batch']) as Mode[])
              : (['batch'] as Mode[])) {
              const f = await seed(t, db, count, state, unrelated);
              meter.control.mode = mode;
              meter.control.batches = 0;
              meter.statements.length = 0;
              const start = performance.now();
              await redactMember(db, f.ws, {
                memberId: f.person.memberId,
                reason: 'snapshot batch control',
              });
              const ms = performance.now() - start,
                statements = [...meter.statements];
              await verify(db, f, true);
              const updates = statements.filter((q) => isSnapshotWrite(q.text));
              expect(updates).toHaveLength(mode === 'original' ? count : Math.ceil(count / 100));
              expect(updates.reduce((sum, q) => sum + q.rows, 0)).toBe(count);
              if (mode === 'batch') {
                expect(updates.filter((q) => !isBatch(q.text))).toHaveLength(
                  count % 100 === 1 ? 1 : 0,
                );
                for (const update of updates) expect(update.values.length).toBeLessThanOrEqual(400);
              }
              meter.statements.length = 0;
              meter.control.batches = 0;
              const retryStart = performance.now();
              await redactMember(db, f.ws, {
                memberId: f.person.memberId,
                reason: 'snapshot replay',
              });
              const retryMs = performance.now() - retryStart;
              expect(meter.statements.filter((q) => isSnapshotWrite(q.text))).toEqual([]);
              await verify(db, f, true);
              // These post-erasure plans rewrite the same already-redacted payloads,
              // then roll back. Initial-write cost is measured by the actual call above.
              const replayPlans: unknown[] = [];
              report.push({
                count,
                unrelated,
                state,
                repeat,
                mode,
                ms,
                retryMs,
                updates: updates.length,
                updateMs: updates.reduce((sum, q) => sum + q.ms, 0),
                statements,
                replayPlans,
              });
              if (benchmark && mode === 'batch')
                for (const q of updates) {
                  const rollback = new Error('rollback plan replay');
                  let plan: Plan | undefined;
                  try {
                    await db.redactor(f.ws, async (tx) => {
                      await tx.execute(sql`set local statement_timeout='5s'`);
                      const result = await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
                        sql`explain(analyze,buffers,wal,format json) ${bind(q)}`,
                      );
                      plan = result.rows[0]?.['QUERY PLAN'][0]?.Plan;
                      replayPlans.push({ text: q.text, rows: q.rows, plan: result.rows });
                      throw rollback;
                    });
                  } catch (error) {
                    if (error !== rollback) throw error;
                  }
                  if (!plan) throw Error('missing snapshot write plan');
                  expect(work(plan)).toBeLessThan(10000 + q.rows * 10);
                  expect(
                    (plan['Shared Hit Blocks'] ?? 0) + (plan['Shared Read Blocks'] ?? 0),
                  ).toBeLessThan(1000 + q.rows * 40);
                }
            }
      expect(report).toHaveLength(benchmark ? 64 : 12);
    } finally {
      writeFileSync(
        join(tmpdir(), `commonfolk-label-snapshot-${benchmark ? 'benchmark' : 'default'}.json`),
        JSON.stringify(report, null, 2),
      );
      await t.close();
    }
  },
  120000,
);

it.skipIf(databaseUrl() === null).each([2, 6])(
  'rolls back all snapshot writes when batch %i fails',
  async (failureBatch) => {
    const t = await freshDatabase(),
      meter = meterPool(t.pool),
      db = createDb(meter.pool);
    try {
      const f = await seed(t, db, 501, 'unseen');
      meter.control.failBatch = failureBatch;
      let failure: unknown;
      try {
        await redactMember(db, f.ws, { memberId: f.person.memberId, reason: 'failure control' });
      } catch (error) {
        failure = error;
      }
      const messages: string[] = [];
      while (failure instanceof Error) {
        messages.push(failure.message);
        failure = failure.cause;
      }
      expect(messages).toContain('injected second snapshot batch failure');
      await verify(db, f, false);
      meter.control.failBatch = 0;
      meter.control.batches = 0;
      await redactMember(db, f.ws, { memberId: f.person.memberId, reason: 'retry after rollback' });
      await verify(db, f, true);
    } finally {
      await t.close();
    }
  },
);
