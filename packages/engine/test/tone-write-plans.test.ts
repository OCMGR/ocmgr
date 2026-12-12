import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, schema, type TenantDb } from '@ocmgr/db';
import { createFakeJudgment } from '@ocmgr/judgment';
import { sql } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
} from '../../db/test/harness.js';
import { tagMember } from '../src/labels.js';
import { runTonePass } from '../src/tone.js';
import type { ToneEvent } from '../src/tone-state.js';
import { measurePool } from './measure-pool.js';

it.skipIf(databaseUrl() === null)(
  'batches actual tone writes with changed, unchanged and batch-boundary controls',
  async () => {
    const t = await freshDatabase();
    const oldKeys = process.env.OCMGR_MASTER_KEYS;
    process.env.OCMGR_MASTER_KEYS = `tone:${randomBytes(32).toString('base64')}`;
    const measured = measurePool(t.pool);
    const db = createDb(measured.pool);
    const reports: unknown[] = [];
    const tables = [
      'members',
      'identities',
      'activity_events',
      'activity_tone',
      'audit_events',
      'member_tags',
      'tags',
    ];
    try {
      await t.superuser.query(
        tables.map((x) => `alter table ${x} set(autovacuum_enabled=false)`).join(';'),
      );
      for (const stats of ['healthy', 'unseen']) {
        for (const count of [
          8,
          process.env.DATABASE_PERFORMANCE_BENCHMARK === '1' ? 500 : 31,
          501,
        ]) {
          await t.superuser.query(tables.map((x) => `analyze ${x}`).join(';'));
          const ws = await seedWorkspace(t.system);
          const events = await db.tenant(ws, async (tx) => {
            const conn = await seedConnection(tx, 'slack');
            await tx.execute(sql`with m as(insert into members(id)select gen_random_uuid()from generate_series(1,${count})returning id)
            insert into identities(connection_id,source_kind,external_id,member_id)
            select ${conn}::uuid,'slack',id::text,id from m`);
            await tx.execute(sql`insert into activity_events(connection_id,external_id,identity_id,type,occurred_at,payload)
            select ${conn}::uuid,id::text,id,'message',now(),'{"channel":"C1"}'::jsonb from identities`);
            const rows = (
              await tx.execute<{ id: string }>(sql`select id from activity_events order by id`)
            ).rows;
            return rows.map(
              (r): ToneEvent => ({
                eventId: r.id,
                threadRef: null,
                source: 'slack',
                type: 'message',
                isRoot: true,
                body: 'This new release is excellent and makes my community work much easier.',
              }),
            );
          });
          if (stats === 'healthy')
            await t.superuser.query(tables.map((x) => `analyze ${x}`).join(';'));
          const provider = createFakeJudgment({ env: { OCMGR_JUDGMENT_FAKE: '1' } });
          const realAsk = provider.ask.bind(provider);
          let call = 0;
          const asks = vi.spyOn(provider, 'ask').mockImplementation(async (...args) => ({
            ...(await realAsk(...args)),
            model: `fake-${++call}`,
          }));
          let firstHashes: string[] = [];
          for (const phase of ['initial', 'unchanged', 'changed']) {
            asks.mockClear();
            call = 0;
            measured.statements.length = 0;
            const written: string[] = [];
            const now = new Date(
              phase === 'changed' ? '2026-10-15T12:01:00Z' : '2026-10-15T12:00:00Z',
            );
            const start = performance.now();
            await runTonePass(
              db,
              ws,
              phase === 'changed'
                ? events.map((e) => ({
                    ...e,
                    body: 'This new release broke the entire workflow and I am really disappointed.',
                  }))
                : events,
              {
                now,
                provider: { id: 'fake', capCalls: 200, provider },
                onWritten: async (ids) => {
                  written.push(...ids);
                },
              },
            );
            const ms = performance.now() - start;
            const statements = [...measured.statements];
            const labels = await db.tenant(
              ws,
              async (tx) =>
                (
                  await tx.execute<{
                    id: string;
                    hash: string;
                    created_at: string;
                    model: string;
                    requested_model: string;
                  }>(
                    sql`select activity_event_id id,text_hash hash,created_at,model,requested_model from activity_tone order by activity_event_id`,
                  )
                ).rows,
            );
            expect(labels).toHaveLength(count);
            expect(written).toEqual(phase === 'unchanged' ? [] : events.map((e) => e.eventId));
            if (phase === 'initial') firstHashes = labels.map((r) => r.hash);
            if (phase === 'unchanged') {
              expect(asks).not.toHaveBeenCalled();
              expect(labels.map((r) => r.hash)).toEqual(firstHashes);
            } else expect(asks).toHaveBeenCalledTimes(Math.ceil(count / 15));
            if (phase === 'changed')
              expect(labels.every((r, i) => r.hash !== firstHashes[i])).toBe(true);
            expect(labels.every((r) => new Date(r.created_at).getTime() === now.getTime())).toBe(
              true,
            );
            expect(
              labels.every(
                (row, i) =>
                  row.model === `fake-${Math.floor(i / 15) + 1}` &&
                  row.requested_model === 'fake-0',
              ),
            ).toBe(true);
            expect(
              statements.filter((s) => s.text.startsWith('insert into "activity_tone"')),
            ).toHaveLength(phase === 'unchanged' ? 0 : Math.ceil(count / 500));
            expect(
              statements.filter((s) => s.text.includes('select a.id from activity_events')),
            ).toHaveLength(phase === 'unchanged' ? 0 : Math.ceil(count / 500));
            reports.push({
              stats,
              count,
              phase,
              ms,
              statements: statements.length,
              alive: statements.filter((s) => s.text.includes('select a.id from activity_events'))
                .length,
              writes: statements.filter((s) => s.text.startsWith('insert into "activity_tone"'))
                .length,
              providerCalls: asks.mock.calls.length,
              written: written.length,
            });
          }
          if (count === 501) {
            // A later batch failure still rolls back the whole final transaction,
            // and the public best-effort API must not report any written IDs.
            let attempts = 0;
            const faulting = (base: TenantDb): TenantDb => ({
              ...base,
              tenant: (workspaceId, fn) =>
                base.tenant(workspaceId, async (tx) => {
                  const insert = tx.insert.bind(tx);
                  const spy = vi.spyOn(tx, 'insert').mockImplementation((table) => {
                    if (table === schema.activityTone && ++attempts === 2)
                      throw new Error('injected second tone batch failure');
                    return insert(table);
                  });
                  try {
                    return await fn(tx);
                  } finally {
                    spy.mockRestore();
                  }
                }),
              toneLease: async (workspaceId, ids, run) => {
                await base.toneLease?.(workspaceId, ids, (leased, held) =>
                  run(faulting(leased), held),
                );
              },
            });
            const onFailed = vi.fn();
            await runTonePass(
              faulting(db),
              ws,
              events.map((e) => ({
                ...e,
                body: 'A failed persistence attempt should leave every previous label exactly as it was.',
              })),
              {
                provider: { id: 'fake', capCalls: 200, provider },
                now: new Date('2026-10-15T12:02:00Z'),
                onWritten: onFailed,
              },
            );
            expect(attempts).toBe(2);
            expect(onFailed).not.toHaveBeenCalled();
            const afterFailure = await db.tenant(
              ws,
              async (tx) =>
                (await tx.execute<{ at: string }>(sql`select created_at at from activity_tone`))
                  .rows,
            );
            expect(afterFailure).toHaveLength(501);
            expect(
              afterFailure.every(
                (row) => new Date(row.at).getTime() === new Date('2026-10-15T12:01:00Z').getTime(),
              ),
            ).toBe(true);
            // Missing, invalid and aliased answers leave existing labels alone;
            // duplicate supplied events still produce at most one saved label.
            call = 0;
            const becomingStaff = await db.tenant(
              ws,
              async (tx) =>
                (
                  await tx.execute<{ member_id: string }>(
                    sql`select i.member_id from activity_events a join identities i on i.id=a.identity_id where a.id=${events[17]?.eventId}::uuid`,
                  )
                ).rows[0]?.member_id,
            );
            if (!becomingStaff) throw new Error('missing member for in-flight team control');
            asks.mockImplementation(async (...args) => {
              if (call === 0)
                await db.tenant(ws, (tx) =>
                  tagMember(tx, { memberId: becomingStaff, tag: 'team' }),
                );
              const reply = await realAsk(...args);
              delete reply.answers.tone_500;
              if (reply.answers.tone_16)
                reply.answers.tone_16 = {
                  type: 'choice',
                  choice: 'invalid-label',
                  probability: 0.7,
                  confidence: 0.7,
                  probabilities: { 'invalid-label': 1 },
                };
              return { ...reply, model: ++call === 1 ? 'fake-latest' : `fake-${call}` };
            });
            const written: string[] = [];
            const mixed = events.map((e) => ({
              ...e,
              body: 'The latest improvement is helpful but some broken features remain frustrating.',
            }));
            await runTonePass(db, ws, [...mixed, ...mixed.slice(0, 3)], {
              provider: { id: 'fake', capCalls: 200, provider },
              now: new Date('2026-10-15T12:02:00Z'),
              onWritten: async (ids) => {
                written.push(...ids);
              },
            });
            expect(written).toEqual(
              events
                .filter((_, i) => i >= 15 && i !== 16 && i !== 17 && i !== 500)
                .map((e) => e.eventId),
            );
            const times = await db.tenant(
              ws,
              async (tx) =>
                (
                  await tx.execute<{ id: string; at: string }>(
                    sql`select activity_event_id id,created_at at from activity_tone order by activity_event_id`,
                  )
                ).rows,
            );
            expect(times).toHaveLength(501);
            expect(
              times.every(
                (row, i) =>
                  new Date(row.at).getTime() ===
                  new Date(
                    i >= 15 && i !== 16 && i !== 17 && i !== 500
                      ? '2026-10-15T12:02:00Z'
                      : '2026-10-15T12:01:00Z',
                  ).getTime(),
              ),
            ).toBe(true);
          }
          asks.mockRestore();
        }
      }
    } finally {
      writeFileSync(
        join(tmpdir(), 'commonfolk-tone-write-final.json'),
        JSON.stringify(reports, null, 2),
      );
      vi.restoreAllMocks();
      if (oldKeys === undefined) delete process.env.OCMGR_MASTER_KEYS;
      else process.env.OCMGR_MASTER_KEYS = oldKeys;
      await t.close();
    }
  },
  120000,
);
