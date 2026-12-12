import type { SegmentFilter } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { type SQLWrapper, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
} from '../../db/test/harness.js';
import { listMembers } from '../src/members-list.js';
import { segmentPredicate } from '../src/segment-filter.js';

interface Plan {
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Join Filter'?: number;
  Plans?: Plan[];
}
function work(p: Plan): number {
  return (
    (p['Actual Rows'] +
      (p['Rows Removed by Filter'] ?? 0) +
      (p['Rows Removed by Join Filter'] ?? 0)) *
      p['Actual Loops'] +
    (p.Plans ?? []).reduce((n, c) => n + work(c), 0)
  );
}
/**
 * Thresholds on the plan Postgres picks, and wall-clock statement timeouts,
 * run only here: on a loaded runner or another Postgres minor they can flake
 * without anything being wrong. Results, the recovery decision and
 * restoration are asserted in the default suite regardless.
 */
const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const text = (q: string | SQLWrapper) =>
  typeof q === 'string' ? q : new PgDialect().sqlToQuery(q.getSQL()).sql;
it.skipIf(databaseUrl() === null)(
  'bounds email filters across independent tenant statistics and preserves negative counts and cursors',
  async () => {
    const t = await freshDatabase();
    try {
      await t.superuser.query(
        'alter table members set(autovacuum_enabled=false);alter table identities set(autovacuum_enabled=false);alter table observations set(autovacuum_enabled=false);alter table member_profiles set(autovacuum_enabled=false)',
      );
      const seed = async () => {
        const ws = await seedWorkspace(t.system);
        await t.db.tenant(ws, async (tx) => {
          const c = await seedConnection(tx);
          const run = (
            await tx
              .insert(schema.ingestRuns)
              .values({ connectionId: c, kind: 'backfill', status: 'succeeded' })
              .returning({ id: schema.ingestRuns.id })
          )[0];
          if (!run) throw Error('run');
          await tx.execute(
            sql`insert into members(id)select gen_random_uuid()from generate_series(1,3000)`,
          );
          await tx.execute(
            sql`insert into identities(connection_id,source_kind,external_id,member_id)select ${c}::uuid,'github',id::text,id from members`,
          );
          await tx.execute(
            sql`insert into observations(identity_id,field,value,value_norm,verified,observed_at,ingest_run_id)select id,'email',id::text||'@acme.example',id::text||'@acme.example',true,now(),${run.id}::uuid from identities`,
          );
        });
        return ws;
      };
      const current = await seed();
      await t.superuser.query(
        'analyze members;analyze identities;analyze observations;analyze member_profiles',
      );
      for (const state of [
        'current',
        'mixed',
        'observations-stale',
        'identities-stale',
        'all-stale',
      ]) {
        if (state !== 'current')
          await t.superuser.query(
            'analyze members;analyze identities;analyze observations;analyze member_profiles',
          );
        const ws = state === 'current' ? current : await seed();
        if (state === 'mixed') await t.superuser.query('analyze members;analyze member_profiles');
        if (state === 'observations-stale')
          await t.superuser.query('analyze members;analyze identities;analyze member_profiles');
        if (state === 'identities-stale')
          await t.superuser.query('analyze members;analyze observations;analyze member_profiles');
        for (const filter of [
          { field: 'contact.has_email', op: 'is', value: true },
          { field: 'contact.has_email', op: 'is', value: false },
          { field: 'contact.email_domain', op: 'is', value: 'acme.example' },
          { field: 'contact.email_domain', op: 'is_not', value: 'absent.example' },
        ] satisfies SegmentFilter[]) {
          await t.db.tenant(ws, async (tx) => {
            // A wall-clock limit flakes on a loaded runner: benchmark only.
            if (benchmark) await tx.execute(sql`set local statement_timeout='4s'`);
            const capture = vi.spyOn(tx, 'execute');
            const page = await listMembers(tx, { filter, limit: 5 });
            const queries = capture.mock.calls.map(([q]) => q);
            capture.mockRestore();
            expect(page.total).toBe(filter.value === false ? 0 : 3000);
            const count = queries.find((q) =>
              text(q).includes('select count(*)::int as n, current_setting'),
            );
            if (!count || typeof count === 'string') throw Error('Missing count');
            const plan = (
              await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
                sql`explain(analyze,buffers,format json) ${count}`,
              )
            ).rows[0]?.['QUERY PLAN'][0]?.Plan;
            if (!plan) throw Error('Missing plan');
            // The bound is on the plan Postgres picks: benchmark only.
            if (benchmark) expect(work(plan)).toBeLessThan(150000);
            if (page.nextCursor) {
              const next = await listMembers(tx, { filter, limit: 5, cursor: page.nextCursor });
              expect(next.total).toBe(3000);
              expect(next.members).toHaveLength(5);
              expect(
                next.members.every((m) => !page.members.some((p) => p.memberId === m.memberId)),
              ).toBe(true);
            }
            const compiled = await segmentPredicate(tx, { filter });
            expect(text(compiled ?? sql`true`).includes('offset 0')).toBe(state !== 'current');
          });
        }
      }

      // A genuine empty or singleton tenant must not trigger the guarded EXISTS.
      for (const size of [0, 1]) {
        const ws = await seedWorkspace(t.system);
        await t.db.tenant(ws, async (tx) => {
          if (size) {
            const c = await seedConnection(tx);
            const m = (
              await tx.insert(schema.members).values({}).returning({ id: schema.members.id })
            )[0];
            if (!m) throw Error('member');
            await tx.insert(schema.identities).values({
              connectionId: c,
              sourceKind: 'github',
              externalId: 'tiny',
              memberId: m.id,
            });
          }
          const filter = { field: 'contact.has_email', op: 'is', value: false } as const;
          const compiled = await segmentPredicate(tx, { filter });
          expect(text(compiled ?? sql`true`)).not.toContain('offset 0');
          expect((await listMembers(tx, { filter })).total).toBe(size);
        });
      }
      // Inspect caching independently of query execution, including nested expansion.
      const ws = await seed();
      await t.db.tenant(ws, async (tx) => {
        await tx.insert(schema.segments).values({
          name: 'Email nested',
          definition: { filter: { field: 'contact.has_email', op: 'is', value: true } },
        });
        const capture = vi.spyOn(tx, 'execute');
        await segmentPredicate(tx, {
          filter: {
            all: [
              { field: 'contact.email_domain', op: 'is', value: 'acme.example' },
              { field: 'contact.segments', op: 'any_of', value: ['Email nested'] },
            ],
          },
        });
        expect(
          capture.mock.calls.filter(([q]) => text(q).includes('email_filter_sample')),
        ).toHaveLength(1);
        capture.mockRestore();
        // The recovered path keeps verification, redaction, NULL and exclusion semantics.
        const c = await seedConnection(tx);
        const run = (
          await tx
            .insert(schema.ingestRuns)
            .values({ connectionId: c, kind: 'backfill' })
            .returning({ id: schema.ingestRuns.id })
        )[0];
        if (!run) throw Error('run');
        for (const label of [
          'unverified',
          'redacted',
          'null',
          'profile',
          'commit',
          'enrichment',
          'duplicate',
        ]) {
          const m = (
            await tx.insert(schema.members).values({}).returning({ id: schema.members.id })
          )[0];
          if (!m) throw Error('member');
          const i = (
            await tx
              .insert(schema.identities)
              .values({
                connectionId: c,
                sourceKind: label === 'enrichment' ? 'enrichment' : 'github',
                externalId: label,
                memberId: m.id,
              })
              .returning({ id: schema.identities.id })
          )[0];
          if (!i) throw Error('identity');
          if (label === 'profile') {
            await tx
              .insert(schema.memberProfiles)
              .values({ memberId: m.id, attrs: { email: 'profile@acme.example' } });
            continue;
          }
          const value = label === 'null' || label === 'redacted' ? null : `${label}@AcMe.Example`;
          await tx.insert(schema.observations).values({
            identityId: i.id,
            ingestRunId: run.id,
            field: label === 'commit' ? 'commit_email' : 'email',
            value,
            valueNorm: value,
            verified: label !== 'unverified',
            observedAt: new Date(),
            redactedAt: label === 'redacted' ? new Date() : null,
          });
          if (label === 'duplicate')
            await tx.insert(schema.observations).values({
              identityId: i.id,
              ingestRunId: run.id,
              field: 'email',
              value: 'second@other.example',
              valueNorm: 'second@other.example',
              verified: true,
              observedAt: new Date(),
            });
        }
        for (const [filter, total] of [
          [{ field: 'contact.has_email', op: 'is', value: true }, 3004],
          [{ field: 'contact.has_email', op: 'is', value: false }, 3],
          [{ field: 'contact.email_domain', op: 'is', value: 'acme.example' }, 3003],
          [{ field: 'contact.email_domain', op: 'is_not', value: 'acme.example' }, 4],
          [{ field: 'contact.email_domain', op: 'is_not', value: 'other.example' }, 3006],
        ] satisfies [SegmentFilter, number][]) {
          expect((await listMembers(tx, { filter })).total).toBe(total);
        }
      });
    } finally {
      await t.close();
    }
  },
  60000,
);
