import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import * as enrichment from '../src/enrichment-state.js';
import * as organisations from '../src/organisations.js';
import { recomputeProfiles } from '../src/profiles.js';
import * as segments from '../src/segment-membership.js';
import { measurePool } from './measure-pool.js';

const tables = [
  'members',
  'identities',
  'observations',
  'activity_events',
  'member_profiles',
  'organisations',
  'organisation_members',
  'connections',
];
const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const reports: unknown[] = [];
describe.skipIf(databaseUrl() === null)('historical scoped profile organisation batching', () => {
  let t: TestDatabase;
  let measured: ReturnType<typeof measurePool>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    t = await freshDatabase();
    measured = measurePool(t.pool);
    db = createDb(measured.pool);
    await t.superuser.query(
      tables.map((x) => `alter table ${x} set (autovacuum_enabled=false)`).join(';'),
    );
  });
  afterAll(async () => {
    writeFileSync(
      join(tmpdir(), 'commonfolk-scoped-profile-final.json'),
      JSON.stringify(reports, null, 2),
    );
    await t?.close();
  });
  it.each([
    'healthy shared 500 historical',
    'unseen shared 500 historical',
    'healthy distinct 500 historical',
    'unseen distinct 500 historical',
    'healthy shared 1000 historical',
    'unseen shared 1000 historical',
    'healthy distinct 1000 historical',
    'unseen distinct 1000 historical',
    'healthy shared 500 normal',
    'healthy shared 1001 boundary',
  ])('%s', async (state) => {
    const count = state.includes('boundary')
      ? 1001
      : benchmark
        ? state.includes('1000')
          ? 1000
          : 500
        : 201;
    const historical = !state.includes('normal');
    await t.superuser.query(tables.map((x) => `analyze ${x}`).join(';'));
    const ws = await seedWorkspace(t.system);
    const ids = await t.db.tenant(ws, async (tx) => {
      const conn = await seedConnection(tx);
      const run = await seedIngestRun(tx, conn);
      await tx.execute(sql`with m as(insert into members(id) select gen_random_uuid() from generate_series(1,${count}) returning id)
        insert into identities(connection_id,source_kind,external_id,member_id,first_seen,last_seen)
        select ${conn}::uuid,'github',id::text,id,now()-interval '10 days',now() from m`);
      await tx.execute(sql`insert into observations(identity_id,field,value,value_norm,verified,observed_at,ingest_run_id)
        select id,'email',id::text||'@'||${state.includes('shared') ? sql`'acme'` : sql`'company'||row_number() over(order by id)`}||'.example',
        id::text||'@'||${state.includes('shared') ? sql`'acme'` : sql`'company'||row_number() over(order by id)`}||'.example',true,now(),${run}::uuid from identities`);
      await tx.execute(sql`insert into activity_events(connection_id,external_id,identity_id,type,occurred_at)
        select ${conn}::uuid,id::text,id,'comment',now() from identities`);
      return (await tx.execute<{ id: string }>(sql`select id from members order by id`)).rows.map(
        (r) => r.id,
      );
    });
    if (state.startsWith('healthy'))
      await t.superuser.query(tables.map((x) => `analyze ${x}`).join(';'));
    await db.tenant(ws, async (tx) => {
      if (benchmark) await tx.execute(sql`set local statement_timeout='5s'`);
      const spy = vi.spyOn(organisations, 'refreshOrganisationsFor');
      const segmentSpy = vi.spyOn(segments, 'evaluateSegmentsFor');
      const enrichmentSpy = vi.spyOn(enrichment, 'requestEligibleEnrichment');
      if (state.includes('boundary')) {
        // A prior employer loses members across the 1000-member boundary;
        // an unrelated membership stays outside this scoped refresh.
        await tx.execute(sql`insert into organisations(key,kind,name,domain,member_count)
          values('domain:old.example','email_domain','Old','old.example',${count})`);
        await tx.execute(sql`insert into organisation_members(organisation_id,member_id)
          select o.id,m.id from organisations o cross join members m where o.key='domain:old.example'`);
        await tx.execute(sql`with outside as(insert into members default values returning id)
          insert into organisation_members(organisation_id,member_id)
          select o.id,m.id from organisations o cross join outside m where o.key='domain:old.example'`);
        await tx.execute(
          sql`update organisations set member_count=member_count+1 where key='domain:old.example'`,
        );
        const excluded = (
          await tx.execute<{ id: string }>(sql`insert into members default values returning id`)
        ).rows[0]?.id;
        if (!excluded || !ids[0]) throw new Error('missing fixture member');
        await tx.execute(sql`insert into audit_events(actor_type,action,subjects)
          values('system','member.redacted',jsonb_build_object('memberId',${excluded}::text))`);
        ids.push(excluded, ids[0]);
      }
      try {
        for (const phase of ['initial', 'replay']) {
          spy.mockClear();
          segmentSpy.mockClear();
          enrichmentSpy.mockClear();
          measured.statements.length = 0;
          const start = performance.now();
          const result = await recomputeProfiles(tx, ids, { historical });
          const ms = performance.now() - start;
          const statements = measured.statements.length;
          expect(result.members).toBe(count);
          const scopes = spy.mock.calls.map((call) => call[1]);
          expect(scopes.flat()).toHaveLength(count);
          expect(new Set(scopes.flat()).size).toBe(count);
          expect(scopes.map((scope) => scope.length)).toEqual(
            Array.from({ length: Math.ceil(count / (historical ? 1000 : 100)) }, (_, i) =>
              Math.min(historical ? 1000 : 100, count - i * (historical ? 1000 : 100)),
            ),
          );
          const rows = (
            await tx.execute<{ key: string; member_count: number }>(
              sql`select key,member_count from organisations order by key`,
            )
          ).rows;
          expect(rows).toHaveLength(
            state.includes('boundary') ? 2 : state.includes('shared') ? 1 : count,
          );
          if (state.includes('boundary'))
            expect(rows.find((r) => r.key === 'domain:old.example')?.member_count).toBe(1);
          expect(rows.reduce((n, r) => n + r.member_count, 0)).toBe(
            count + (state.includes('boundary') ? 1 : 0),
          );
          expect(
            (
              await tx.execute<{ n: number; v: number }>(
                sql`select count(*)::int n,min(version)::int v from member_profiles`,
              )
            ).rows[0],
          ).toEqual({ n: count, v: 1 }); // A replay changes nothing, so it writes nothing.
          const events = (
            await tx.execute<{ topic: string; payload: Record<string, unknown> }>(
              sql`select topic,payload from outbound_events order by created_at,id`,
            )
          ).rows;
          if (historical) {
            expect(events).toHaveLength(0);
            expect(segmentSpy).not.toHaveBeenCalled();
            expect(enrichmentSpy).not.toHaveBeenCalled();
          } else {
            expect(events.filter((e) => e.topic === 'member.updated')).toHaveLength(count);
            expect(events.filter((e) => e.topic === 'organisation.created')).toHaveLength(1);
            expect(
              events
                .filter((e) => e.topic === 'organisation.updated')
                .map((e) => Number(e.payload.members))
                .sort((a, b) => a - b),
            ).toEqual(
              Array.from({ length: Math.ceil(count / 100) - 1 }, (_, i) =>
                Math.min(count, (i + 2) * 100),
              ),
            );
          }
          reports.push({
            state,
            phase,
            count,
            ms,
            statements,
            refreshScopes: scopes.map((s) => s.length),
          });
        }
        spy.mockClear();
        await recomputeProfiles(tx, [], { historical: true });
        expect(spy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
        segmentSpy.mockRestore();
        enrichmentSpy.mockRestore();
      }
    });
  });
});
