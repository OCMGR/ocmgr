/** Populated tone and tag reads, including independently stale tone statistics. */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, type TenantDb } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { getTag, listTags } from '../src/labels.js';
import { listActivity, listBusyThreads } from '../src/query.js';
import { toneSummary } from '../src/tone-summary.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const count = benchmark ? 5000 : 150;
type Statement = { text: string; values: unknown[] };
const statements: Statement[] = [];
let failTagRead = false;
function tracked<T extends object>(target: T): T {
  return new Proxy(target, {
    get(object, prop, receiver) {
      const value = Reflect.get(object, prop, receiver);
      if (prop === 'connect' && typeof value === 'function')
        return async () => tracked(await value.call(object));
      if (prop === 'query' && typeof value === 'function')
        return async (...args: unknown[]) => {
          const config = args[0] as string | { text: string; values?: unknown[] };
          statements.push({
            text: typeof config === 'string' ? config : config.text,
            values:
              (Array.isArray(args[1])
                ? args[1]
                : typeof config === 'string'
                  ? []
                  : config.values) ?? [],
          });
          const text = typeof config === 'string' ? config : config.text;
          if (failTagRead && text.includes('as activity_count'))
            throw Error('injected tag read failure');
          return value.apply(object, args);
        };
      return typeof value === 'function' ? value.bind(object) : value;
    },
  });
}
const bind = (q: Statement) =>
  sql.join(
    q.text
      .split(/(\$\d+)/)
      .map((p) =>
        /^\$\d+$/.test(p) ? sql`${sql.param(q.values[Number(p.slice(1)) - 1])}` : sql.raw(p),
      ),
    sql``,
  );
type Plan = {
  'Relation Name'?: string;
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Join Filter'?: number;
  'Shared Hit Blocks': number;
  'Shared Read Blocks': number;
  Plans?: Plan[];
};
const nodes = (p: Plan): Plan[] => [p, ...(p.Plans ?? []).flatMap(nodes)];
const reports: unknown[] = [];

type Fixture = { ws: string; member: string; segment: string };
describe.skipIf(databaseUrl() === null)('populated tone and tag reads', () => {
  let t: TestDatabase;
  let db: TenantDb;
  let healthy: Fixture;
  let unseen: Fixture;
  let tiny: Fixture;
  beforeAll(async () => {
    t = await freshDatabase();
    db = createDb(tracked(t.pool));
    await t.superuser.query(
      [
        'members',
        'identities',
        'activity_events',
        'activity_tone',
        'activity_tags',
        'segment_memberships',
      ]
        .map((n) => `alter table ${n} set(autovacuum_enabled=false)`)
        .join(';'),
    );
    const seed = async (size = count) => {
      const ws = await seedWorkspace(t.system);
      return t.db.tenant(ws, async (tx) => {
        const c = await seedConnection(tx);
        await tx.execute(sql`with seeded as(insert into members(id) select gen_random_uuid() from generate_series(1,${size}) returning id)
      insert into identities(connection_id,source_kind,external_id,member_id) select ${c}::uuid,'github',id::text||':'||g,id from seeded cross join generate_series(1,3)g`);
        const member = (
          await tx.execute<{ id: string }>(sql`select id from members order by id desc limit 1`)
        ).rows[0]?.id;
        if (!member) throw Error('Missing member');
        await tx.execute(sql`insert into activity_events(connection_id,identity_id,external_id,type,occurred_at,thread_ref,payload)
      select connection_id,id,external_id,'comment',now()-interval '1 day',id::text,'{"title":"Fixture"}'::jsonb from identities`);
        await tx.execute(sql`insert into activity_tone(activity_event_id,label,probability,confidence,provider,model,requested_model,text_hash,redacted_at)
      select id,case when external_id=${member}||':3' then null when external_id=${member}||':1' then 'negative' else 'neutral' end,
        case when external_id=${member}||':3' then null else 0.9 end,
        case when external_id=${member}||':3' then null when external_id=${member}||':2' then 0.1 else 0.9 end,
        'fake','fixture','fixture',case when external_id=${member}||':3' then null else 'fixture' end,
        case when external_id=${member}||':3' then now() else null end from activity_events`);
        const tag = (
          await tx.execute<{ id: string }>(
            sql`insert into tags(name) values('fixture') returning id`,
          )
        ).rows[0]?.id;
        const team = (
          await tx.execute<{ id: string }>(sql`insert into tags(name) values('team') returning id`)
        ).rows[0]?.id;
        const segment = (
          await tx.execute<{ id: string }>(
            sql`insert into segments(name) values('Fixture') returning id`,
          )
        ).rows[0]?.id;
        if (!tag || !team || !segment) throw Error('Missing labels');
        await tx.execute(
          sql`insert into member_tags(member_id,tag_id) select id,${team}::uuid from members order by id limit 1`,
        );
        await tx.execute(sql`insert into activity_tags(activity_event_id,tag_id,removed_at)
      select id,${tag}::uuid,case when external_id=${member}||':3' then now() else null end from activity_events`);
        await tx.execute(
          sql`insert into segment_memberships(segment_id,member_id) select ${segment}::uuid,id from members`,
        );
        return { ws, member, segment };
      });
    };
    healthy = await seed();
    await t.superuser.query('analyze');
    unseen = await seed();
    tiny = await seed(2);
  }, 60000);
  afterAll(async () => {
    writeFileSync(
      join(tmpdir(), 'ocmgr-tone-tag-read-plans.json'),
      JSON.stringify(reports, null, 2),
    );
    await t?.close();
  });
  async function check(f: Fixture, bounded: boolean, label: string) {
    statements.length = 0;
    await db.tenant(f.ws, async (tx) => {
      if (benchmark) await tx.execute(sql`set local statement_timeout='10s'`);
      const tag = await getTag(tx, 'fixture');
      expect(tag.activity_count).toBe(count * 3 - 4);
      const tags = await listTags(tx);
      expect(tags.tags.find((t) => t.name === 'fixture')?.activity_count).toBe(tag.activity_count);
      const events = await listActivity(tx, { memberId: f.member });
      expect(events.events).toHaveLength(3);
      expect(events.events.filter((e) => e.tone)).toHaveLength(2);
      const filtered = await listActivity(tx, { memberId: f.member, tone: ['negative'] });
      expect(filtered.events).toHaveLength(1);
      const broad = await listActivity(tx, { limit: 25 });
      expect(broad.events).toHaveLength(25);
      const summary = await toneSummary(tx, { segment: f.segment });
      expect(summary.threads).toBe(count * 3 - 4);
      expect(summary.by_label.negative).toBe(1);
      expect(summary.unclear).toBe(1);
      const threads = await listBusyThreads(tx, { memberId: f.member });
      expect(threads.threads).toHaveLength(3);
      expect(threads.threads.reduce((n, t) => n + t.negative, 0)).toBe(1);
    });
    const actual = [...statements];
    if (!bounded) expect(actual.some((q) => q.text.includes("set_config('jit','off'"))).toBe(false);
    const queries = actual.filter((q) =>
      /with activity_page as|with selected as|as activity_count|with matched as/.test(q.text),
    );
    expect(queries).toHaveLength(7);
    for (const q of queries.filter((q) => /with activity_page as|with matched as/.test(q.text)))
      expect(/\bt\.workspace_id = a\.workspace_id/.test(q.text)).toBe(bounded);
    // The staff thread probe must stay correlated, or stale estimates pair
    // every event in the workspace with every account.
    for (const q of queries.filter((q) => q.text.includes('as activity_count')))
      expect(/activity_events peer cross join lateral/.test(q.text)).toBe(
        bounded && label !== 'tone-only',
      );
    if (!benchmark) return;
    for (const q of queries)
      await t.db.tenant(f.ws, async (tx) => {
        await tx.execute(sql`set local statement_timeout='10s'`);
        for (const setting of actual
          .slice(0, actual.indexOf(q))
          .filter((s) => /set_config\('(?:enable_nestloop|jit)'/.test(s.text)))
          await tx.execute(bind(setting));
        const p = (await tx.execute(sql`explain(analyze,buffers,format json)${bind(q)}`))
          .rows[0] as { 'QUERY PLAN': { Plan: Plan; 'Execution Time': number }[] };
        const r = p['QUERY PLAN'][0];
        if (!r) throw Error('Missing plan');
        reports.push({ label, sql: q.text, ...r });
        if (bounded) {
          if (q.text.includes('as activity_count') && label !== 'tone-only')
            expect(r).not.toHaveProperty('JIT');
          const visited = nodes(r.Plan)
            .filter((n) => n['Relation Name'] === 'activity_tone')
            .reduce(
              (sum, n) =>
                sum + (n['Actual Rows'] + (n['Rows Removed by Filter'] ?? 0)) * n['Actual Loops'],
              0,
            );
          // A broad summary can scan the tenant once; page decoration cannot repeat it.
          expect(visited).toBeLessThan(count * 7);
          expect(r.Plan['Shared Hit Blocks'] + r.Plan['Shared Read Blocks']).toBeLessThan(
            count * 35,
          );
        }
      });
  }
  it('retains healthy plans and staff/redaction/confidence semantics', () =>
    check(healthy, false, 'healthy'));
  it('bounds populated unseen tone and tag reads', () => check(unseen, true, 'unseen'));
  it('leaves tiny tenant JIT settings unchanged', async () => {
    statements.length = 0;
    await db.tenant(tiny.ws, async (tx) => {
      await tx.execute(sql`set local jit='on'`);
      expect((await getTag(tx, 'fixture')).activity_count).toBe(2);
      expect(
        (await tx.execute<{ jit: string }>(sql`select current_setting('jit') as jit`)).rows[0]?.jit,
      ).toBe('on');
    });
    expect(statements.some((q) => q.text.includes("set_config('jit','off'"))).toBe(false);
  });
  it('restores caller JIT after recovered reads and failures', async () => {
    await db.tenant(unseen.ws, async (tx) => {
      for (const initial of ['on', 'off']) {
        await tx.execute(sql`select set_config('jit',${initial},true)`);
        expect((await getTag(tx, 'fixture')).activity_count).toBe(count * 3 - 4);
        expect(
          (await tx.execute<{ jit: string }>(sql`select current_setting('jit') as jit`)).rows[0]
            ?.jit,
        ).toBe(initial);
        failTagRead = true;
        try {
          const error = await getTag(tx, 'fixture').then(
            () => undefined,
            (error: unknown) => error,
          );
          expect(error).toBeInstanceOf(Error);
          const cause = (error as Error & { cause?: unknown }).cause ?? error;
          expect(cause).toMatchObject({ message: 'injected tag read failure' });
        } finally {
          failTagRead = false;
        }
        expect(
          (await tx.execute<{ jit: string }>(sql`select current_setting('jit') as jit`)).rows[0]
            ?.jit,
        ).toBe(initial);
      }
    });
  });
  it('recovers independently stale activity with current assignments and accounts', async () => {
    await t.superuser.query(
      'analyze members;analyze identities;analyze activity_tags;analyze segment_memberships',
    );
    await check(unseen, true, 'activity-only');
  });
  it('recovers tone independently after activity/account statistics refresh', async () => {
    await t.superuser.query(
      'analyze members;analyze identities;analyze activity_events;analyze activity_tags;analyze segment_memberships',
    );
    await check(unseen, true, 'tone-only');
  });
});
