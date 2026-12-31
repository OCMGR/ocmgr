import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@ocmgr/db';
import { createFakeJudgment } from '@ocmgr/judgment';
import { sql } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
} from '../../db/test/harness.js';
import { redactMember } from '../src/redact.js';
import { runTonePass } from '../src/tone.js';
import type { ToneEvent } from '../src/tone-state.js';
import { measurePool } from './measure-pool.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const size = benchmark ? 500 : 64;
type Plan = {
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Join Filter'?: number;
  'Shared Hit Blocks'?: number;
  'Shared Read Blocks'?: number;
  Plans?: Plan[];
};
const work = (p: Plan): number =>
  ((p['Actual Rows'] ?? 0) +
    (p['Rows Removed by Filter'] ?? 0) +
    (p['Rows Removed by Join Filter'] ?? 0)) *
    (p['Actual Loops'] ?? 0) +
  (p.Plans ?? []).reduce((n, c) => n + work(c), 0);
const bind = (text: string, values: unknown[]) =>
  sql.join(
    text
      .split(/(\$\d+)/)
      .map((p) =>
        /^\$\d+$/.test(p) ? sql`${sql.param(values[Number(p.slice(1)) - 1])}` : sql.raw(p),
      ),
    sql``,
  );
type Case = {
  stats: string;
  density: 'all' | 'sparse' | 'none';
  count: number;
  domains?: boolean;
  history?: boolean;
};
const cases: Case[] = [];
for (const stats of ['healthy', 'unseen'])
  for (const density of ['all', 'sparse', 'none'] as const)
    for (const count of [8, size]) cases.push({ stats, density, count });
for (const stats of ['activity_events', 'identities', 'activity_tone', 'member_tags', 'tags'])
  for (const count of [8, size])
    cases.push({
      stats,
      density: stats === 'member_tags' || stats === 'tags' ? 'sparse' : 'all',
      count,
    });
for (const stats of ['healthy', 'unseen'])
  for (const density of ['all', 'sparse'] as const)
    for (const count of [8, size]) cases.push({ stats, density, count, history: true });
for (const stats of ['healthy', 'unseen', 'observations'])
  for (const count of [8, size]) cases.push({ stats, density: 'all', count, domains: true });

it.skipIf(databaseUrl() === null)(
  'bounds both tone eligibility reads across independent statistics and team densities',
  async () => {
    const t = await freshDatabase(),
      oldKeys = process.env.OCMGR_MASTER_KEYS;
    process.env.OCMGR_MASTER_KEYS = `tone:${randomBytes(32).toString('base64')}`;
    const measured = measurePool(t.pool),
      db = createDb(measured.pool),
      reports: unknown[] = [];
    const tables = [
      'members',
      'identities',
      'activity_events',
      'activity_tone',
      'audit_events',
      'member_tags',
      'tags',
      'observations',
      'connections',
    ];
    try {
      await t.superuser.query(
        tables.map((x) => `alter table ${x} set(autovacuum_enabled=false)`).join(';'),
      );
      for (const c of cases) {
        await t.superuser.query(tables.map((x) => `analyze ${x}`).join(';'));
        const ws = await seedWorkspace(t.system);
        const { events, run } = await db.tenant(ws, async (tx) => {
          const conn = await seedConnection(tx, 'slack'),
            run = await seedIngestRun(tx, conn);
          await tx.execute(sql`with m as(insert into members(id)select gen_random_uuid()from generate_series(1,${size})returning id)
          insert into identities(connection_id,source_kind,external_id,member_id)select ${conn}::uuid,'slack',id::text,id from m`);
          await tx.execute(sql`insert into activity_events(connection_id,external_id,identity_id,type,occurred_at,payload)
          select ${conn}::uuid,id::text,id,'message',now(),'{"channel":"C1"}'::jsonb from identities`);
          const events = (
            await tx.execute<{ id: string }>(sql`select id from activity_events order by id`)
          ).rows.map(
            (r): ToneEvent => ({
              eventId: r.id,
              threadRef: null,
              source: 'slack',
              type: 'message',
              isRoot: true,
              body: 'This new release is excellent and makes my community work much easier.',
            }),
          );
          return { events, run };
        });
        const provider = createFakeJudgment({ env: { OCMGR_JUDGMENT_FAKE: '1' } }),
          originalAsk = provider.ask.bind(provider),
          asks = vi.spyOn(provider, 'ask');
        const seeded: string[] = [];
        await runTonePass(db, ws, events, {
          provider: { id: 'fake', capCalls: 1000, provider },
          now: new Date('2026-10-15T12:00:00Z'),
          onWritten: async (ids) => {
            seeded.push(...ids);
          },
        });
        expect(seeded).toEqual(events.map((e) => e.eventId));
        await db.tenant(ws, async (tx) => {
          if (c.stats === 'tags')
            await tx.execute(
              sql`insert into tags(name)select 'noise-'||n from generate_series(1,100)n`,
            );
          if (c.domains) {
            // Slack exports re-read the newest sighting: an older true flag must
            // not promote an author whose newest verification was withdrawn.
            await tx.execute(
              sql`update connections set config='{"connector":"slack-export"}'::jsonb`,
            );
            await tx.execute(
              sql`insert into workspace_settings(workspace_id,team_domains)values(${ws}::uuid,array['staff.example'])on conflict(workspace_id)do update set team_domains=excluded.team_domains`,
            );
            await tx.execute(sql`insert into observations(identity_id,field,value,value_norm,verified,observed_at,ingest_run_id)
            select id,'email',id::text||'@staff.example',id::text||'@staff.example',true,'2026-01-01'::timestamptz,${run}::uuid from identities`);
            await tx.execute(sql`insert into observations(identity_id,field,value,value_norm,verified,observed_at,ingest_run_id)
            select identity_id,'email',identity_id::text||'@staff.example',identity_id::text||'@staff.example',n%2=0,'2026-02-01'::timestamptz,${run}::uuid
            from(select identity_id,row_number()over(order by id)n from activity_events)a`);
          }
          if (c.density !== 'all' || c.domains) {
            await tx.execute(sql`insert into tags(name)values('team')`);
            await tx.execute(sql`insert into member_tags(member_id,tag_id)
            select a.member_id,t.id from(select i.member_id,row_number()over(order by a.id)n from activity_events a join identities i on i.id=a.identity_id)a cross join tags t
            where lower(t.name)='team'and ${c.domains ? sql`a.n%10=1` : c.density === 'none' ? sql`true` : sql`a.n%10<>1`}`);
          }
          if (c.history) {
            await tx.execute(sql`insert into activity_events(connection_id,external_id,identity_id,type,occurred_at,payload)
            select i.connection_id,'old:'||i.id::text||':'||n,i.id,'message',now()-interval '1 year','{}'::jsonb from identities i cross join generate_series(1,20)n`);
            await tx.execute(sql`insert into activity_tone(activity_event_id,label,probability,confidence,provider,model,requested_model,text_hash)
            select id,'neutral',1,1,'fake','fake-0','fake-0','background' from activity_events where external_id like 'old:%'`);
          }
        });
        if (c.stats !== 'unseen')
          await t.superuser.query(
            tables
              .filter((x) => c.stats === 'healthy' || x !== c.stats)
              .map((x) => `analyze ${x}`)
              .join(';'),
          );
        const selected = events.slice(0, c.count);
        const expected = selected
          .filter((_, i) =>
            c.domains
              ? i % 2 === 0 && i % 10 !== 0
              : c.density === 'all' || (c.density === 'sparse' && i % 10 === 0),
          )
          .map((e) => e.eventId);
        const captured: { role: string; text: string; values: unknown[]; rows: number }[] = [];
        const operations: unknown[] = [];
        for (const phase of ['unchanged', 'changed']) {
          asks.mockClear();
          measured.statements.length = 0;
          const written: string[] = [];
          const start = performance.now();
          await runTonePass(
            db,
            ws,
            phase === 'unchanged'
              ? selected
              : selected.map((e) => ({
                  ...e,
                  body: 'The latest change caused a serious problem with our community workflow.',
                })),
            {
              provider: { id: 'fake', capCalls: 1000, provider },
              now: new Date('2026-10-15T12:01:00Z'),
              onWritten: async (ids) => {
                written.push(...ids);
              },
            },
          );
          const ms = performance.now() - start;
          expect(written).toEqual(phase === 'unchanged' ? [] : expected);
          expect(asks).toHaveBeenCalledTimes(
            phase === 'unchanged' ? 0 : Math.ceil(expected.length / 15),
          );
          const initial = measured.statements.find((q) =>
            q.text.includes('select a.id, t.text_hash as hash'),
          );
          if (!initial) throw new Error('initial eligibility read missing');
          expect(initial.rows).toBe(expected.length);
          if (phase === 'unchanged') captured.push({ role: 'initial', ...initial });
          const alive = measured.statements.find((q) =>
            q.text.trimStart().startsWith('select a.id from activity_events'),
          );
          if (phase === 'changed' && expected.length) {
            if (!alive) throw new Error('locked eligibility read missing');
            expect(alive.rows).toBe(expected.length);
            captured.push({ role: 'alive', ...alive });
          } else expect(alive).toBeUndefined();
          operations.push({
            phase,
            ms,
            statements: measured.statements.length,
            providerCalls: asks.mock.calls.length,
            written: written.length,
          });
        }
        const labels = await db.tenant(
          ws,
          async (tx) =>
            (
              await tx.execute<{ id: string; at: string }>(
                sql`select activity_event_id id,created_at at from activity_tone where activity_event_id=any(${sql.param(events.map((e) => e.eventId))}::uuid[])`,
              )
            ).rows,
        );
        expect(labels).toHaveLength(size);
        const changedSet = new Set(expected);
        expect(
          labels.every(
            (r) =>
              new Date(r.at).getTime() ===
              new Date(
                changedSet.has(r.id) ? '2026-10-15T12:01:00Z' : '2026-10-15T12:00:00Z',
              ).getTime(),
          ),
        ).toBe(true);
        const plans: unknown[] = [];
        await db.tenant(ws, async (tx) => {
          if (benchmark) await tx.execute(sql`set local statement_timeout='5s'`);
          for (const q of captured) {
            if (c.stats === 'healthy') expect(q.text).not.toContain('join lateral');
            if (q.role === 'alive') expect(q.text).not.toContain('activity_tone');
            if (c.stats === 'activity_tone') {
              if (q.role === 'initial') expect(q.text).toContain('join lateral');
              else expect(q.text).not.toContain('join lateral');
            }
            const plan = (
              await tx.execute(sql`explain(analyze,buffers,format json)${bind(q.text, q.values)}`)
            ).rows[0]?.['QUERY PLAN'] as { Plan: Plan; 'Execution Time': number }[];
            const root = plan[0]?.Plan;
            if (!root) throw new Error('missing eligibility plan');
            const rowWork = work(root),
              buffers = (root['Shared Hit Blocks'] ?? 0) + (root['Shared Read Blocks'] ?? 0);
            if (benchmark) {
              expect(rowWork).toBeLessThan(size * 80 + (c.history ? size * 60 : 0));
              expect(buffers).toBeLessThan(size * 30 + (c.history ? size * 40 : 0));
            }
            plans.push({
              role: q.role,
              bounded: q.text.includes('join lateral'),
              work: rowWork,
              buffers,
              ms: plan[0]?.['Execution Time'],
              plan,
            });
          }
        });
        if (
          c.stats === 'unseen' &&
          c.density === 'all' &&
          c.count === size &&
          !c.history &&
          !c.domains
        ) {
          const erasedId = selected[0]?.eventId as string;
          const memberId = await db.tenant(
            ws,
            async (tx) =>
              (
                await tx.execute<{ id: string }>(
                  sql`select i.member_id id from activity_events a join identities i on i.id=a.identity_id where a.id=${erasedId}::uuid`,
                )
              ).rows[0]?.id as string,
          );
          let erased = false;
          asks.mockImplementation(async (state, questions) => {
            if (!erased) {
              erased = true;
              await redactMember(db, ws, {
                memberId,
                reason: 'tone provider in-flight erasure',
                actor: { type: 'user' },
              });
            }
            return originalAsk(state, questions);
          });
          const third = selected.map((e) => ({
            ...e,
            body: 'I am grateful for the thoughtful help fixing this issue today.',
          }));
          const written: string[] = [];
          measured.statements.length = 0;
          await runTonePass(db, ws, third, {
            provider: { id: 'fake', capCalls: 1000, provider },
            onWritten: async (ids) => {
              written.push(...ids);
            },
          });
          expect(erased).toBe(true);
          expect(written).toEqual(expected.filter((id) => id !== erasedId));
          const alive = measured.statements.find((q) =>
            q.text.trimStart().startsWith('select a.id from activity_events'),
          );
          expect(alive?.text).toContain('join lateral');
          const tombstone = await db.tenant(
            ws,
            async (tx) =>
              (
                await tx.execute<{ text_hash: string | null; redacted_at: string | null }>(
                  sql`select text_hash,redacted_at from activity_tone where activity_event_id=${erasedId}::uuid`,
                )
              ).rows[0],
          );
          expect(tombstone?.text_hash).toBeNull();
          expect(tombstone?.redacted_at).toBeTruthy();
          asks.mockClear();
          written.length = 0;
          await runTonePass(db, ws, third, {
            provider: { id: 'fake', capCalls: 1000, provider },
            onWritten: async (ids) => {
              written.push(...ids);
            },
          });
          expect(asks).not.toHaveBeenCalled();
          expect(written).toEqual([]);
        }
        reports.push({ ...c, eligible: expected.length, operations, plans });
        asks.mockRestore();
      }
    } finally {
      writeFileSync(
        join(tmpdir(), 'commonfolk-tone-eligibility-final.json'),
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
