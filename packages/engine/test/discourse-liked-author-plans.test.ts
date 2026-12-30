/** Reconnect copies share one exact-scope liked-author erasure update. */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, schema, type TenantDb } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
} from '../../db/test/harness.js';
import { getInbound, recordInbound, replayInbound } from '../src/inbound.js';
import { redactMember } from '../src/redact.js';
import { measurePool } from './measure-pool.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';

it.skipIf(databaseUrl() === null)(
  'measures liked-author redaction across reconnect copies',
  async () => {
    const t = await freshDatabase(),
      meter = measurePool(t.pool),
      original = createDb(meter.pool);
    const db: TenantDb = {
      ...original,
      tenant: (ws, fn) =>
        original.tenant(ws, async (tx) => {
          if (benchmark) await tx.execute(sql`set local statement_timeout='5s'`);
          return fn(tx);
        }),
      redactor: (ws, fn) =>
        original.redactor(ws, async (tx) => {
          if (benchmark) await tx.execute(sql`set local statement_timeout='5s'`);
          return fn(tx);
        }),
      erasure: (ws, redact, finish) =>
        original.erasure(
          ws,
          async (tx) => {
            if (benchmark) await tx.execute(sql`set local statement_timeout='5s'`);
            return redact(tx);
          },
          finish,
        ),
    };
    const report: { error?: unknown; [key: string]: unknown }[] = [];
    try {
      for (const table of [
        'members',
        'identities',
        'activity_events',
        'connections',
        'inbound_events',
      ])
        await t.superuser.query(`alter table ${table} set(autovacuum_enabled=false)`);
      for (const copies of benchmark ? [1, 3, 10] : [1, 3])
        for (const history of benchmark ? [1_000, 50_000] : [300])
          for (const stats of ['unseen', 'healthy']) {
            await t.superuser.query(
              'analyze members;analyze identities;analyze activity_events;analyze connections;analyze inbound_events',
            );
            const ws = await seedWorkspace(t.system);
            const f = await t.db.tenant(ws, async (tx) => {
              const authors: string[] = [],
                receipts: string[] = [],
                likers: string[] = [];
              let memberId = '',
                firstConnection = '';
              for (let n = 0; n <= copies; n++) {
                const connection = await seedConnection(tx, 'discourse');
                await tx
                  .update(schema.connections)
                  .set({
                    status: 'active',
                    config: {
                      baseUrl:
                        n === copies ? 'https://other.example.test' : 'https://forum.example.test',
                    },
                  })
                  .where(eq(schema.connections.id, connection));
                const author = await seedIdentity(tx, connection, { externalId: '42' });
                const liker = await seedIdentity(tx, connection, { externalId: '43' });
                const run = await seedIngestRun(tx, connection);
                authors.push(author.id);
                likers.push(liker.id);
                if (n === 0) {
                  memberId = author.memberId;
                  firstConnection = connection;
                }
                await tx.insert(schema.activityEvents).values({
                  connectionId: connection,
                  identityId: liker.id,
                  ingestRunId: run,
                  externalId: 'target-like',
                  type: 'like',
                  occurredAt: new Date(),
                  payload: { liked_user_id: 42, post_id: 7 },
                });
                const receipt = await recordInbound(tx, {
                  connectionId: connection,
                  verified: true,
                  raw: Buffer.from(JSON.stringify({ like: { post: { user_id: 42 } } })),
                });
                await tx
                  .update(schema.inboundEvents)
                  .set({ ingestRunId: run, status: 'processed' })
                  .where(eq(schema.inboundEvents.id, receipt.inbound_event_id));
                receipts.push(receipt.inbound_event_id);
                if (n === 0) {
                  receipts.push(
                    (await replayInbound(tx, receipt.inbound_event_id)).inbound_event_id,
                  );
                  await tx.execute(sql`insert into activity_events(connection_id,identity_id,external_id,type,occurred_at,payload)
              select ${connection}::uuid,${liker.id}::uuid,'unrelated-'||n,case when n%2=0 then 'like' else 'post' end,now(),jsonb_build_object('liked_user_id',case when n%2=0 then 999 else 42 end,'post_id',n)
              from generate_series(1,${history})n`);
                }
              }
              return { memberId, authors, receipts, likers, firstConnection };
            });
            if (stats === 'healthy')
              await t.superuser.query(
                'analyze members;analyze identities;analyze activity_events;analyze connections;analyze inbound_events',
              );
            meter.statements.length = 0;
            const start = performance.now();
            try {
              const result = await redactMember(db, ws, {
                memberId: f.memberId,
                reason: 'round5 performance diagnostic',
              });
              const ms = performance.now() - start,
                statements = [...meter.statements];
              const updates = statements.filter((q) =>
                q.text.includes("set payload = a.payload - 'liked_user_id'"),
              );
              expect(updates).toHaveLength(1);
              expect(updates.reduce((n, q) => n + q.rows, 0)).toBe(copies);
              await t.db.tenant(ws, async (tx) => {
                const rows = (
                  await tx.execute<{ connection_id: string; payload: Record<string, unknown> }>(
                    sql`select connection_id,payload from activity_events where external_id='target-like' order by connection_id`,
                  )
                ).rows;
                expect(rows.filter((r) => r.payload?.liked_user_id === 42)).toHaveLength(1);
                expect(rows.filter((r) => !('liked_user_id' in r.payload))).toHaveLength(copies);
                expect(
                  (
                    await tx.execute<{ n: number }>(
                      sql`select count(*)::int n from activity_events where external_id like 'unrelated-%' and payload ? 'liked_user_id'`,
                    )
                  ).rows[0]?.n,
                ).toBe(history);
                for (const id of f.receipts.slice(0, -1))
                  expect((await getInbound(tx, id)).redacted).toBe(true);
                const otherReceipt = f.receipts.at(-1);
                if (!otherReceipt) throw new Error('missing unrelated receipt');
                expect((await getInbound(tx, otherReceipt)).redacted).toBe(false);
                const active = (
                  await tx.execute<{ n: number }>(
                    sql`select count(*)::int n from identities i join members m on m.id=i.member_id where i.external_id='43' and m.status='active'`,
                  )
                ).rows[0]?.n;
                expect(active).toBe(copies + 1);
              });
              // Erasure has already committed. These plans measure no-op
              // replay scans, not matched-row update work; the actual call's
              // timing, statement count and affected rows above are primary.
              const noOpReplayPlans: unknown[] = [];
              await db.redactor(ws, async (tx) => {
                for (const q of updates) {
                  const bound = sql.join(
                    q.text
                      .split(/(\$\d+)/)
                      .map((p) =>
                        /^\$\d+$/.test(p)
                          ? sql`${sql.param(q.values[Number(p.slice(1)) - 1])}`
                          : sql.raw(p),
                      ),
                    sql``,
                  );
                  noOpReplayPlans.push(
                    (await tx.execute(sql`explain(analyze,buffers,format json)${bound}`)).rows,
                  );
                }
              });
              report.push({
                copies,
                history,
                stats,
                ms,
                result,
                updates: updates.length,
                updatedRows: updates.reduce((n, q) => n + q.rows, 0),
                statements: statements.map((q) => ({ text: q.text, rows: q.rows })),
                noOpReplayPlans,
              });
            } catch (error) {
              report.push({
                copies,
                history,
                stats,
                ms: performance.now() - start,
                error: {
                  message: String(error),
                  code:
                    (error as { cause?: { code?: string }; code?: string }).cause?.code ??
                    (error as { code?: string }).code,
                },
                statements: meter.statements.map((q) => ({ text: q.text, rows: q.rows })),
              });
            }
          }
    } finally {
      writeFileSync(
        join(
          tmpdir(),
          `commonfolk-discourse-liked-author-${benchmark ? 'benchmark' : 'default'}.json`,
        ),
        JSON.stringify(report, null, 2),
      );
      await t.close();
    }
    expect(report.filter((r) => r.error)).toEqual([]);
  },
  120_000,
);
