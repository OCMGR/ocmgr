/**
 * The email-trust rule costs nothing in a workspace it does not touch, and no
 * correlated read per sighting in one it does.
 *
 * TypeScript decides which connections need their stored verifications
 * re-read. Correlated SQL subqueries for that decision would inflate the
 * planner's estimate past the JIT threshold and restrict parallelism even in
 * unaffected workspaces. An unaffected workspace keeps the trust-free query
 * shape, asserted against an independent baseline. An affected one compares
 * literal id arrays with the identity row each reader joins, running the
 * newest-sighting check only for the connections it applies to.
 *
 * Plan bounds and timings run only with DATABASE_PERFORMANCE_BENCHMARK=1;
 * the SQL shape and the answers are asserted always.
 */
import { schema, type TenantTx } from '@ocmgr/db';
import { type SQL, type SQLWrapper, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { PLAIN_EMAIL_TRUST, readEmailTrust, verifiedSightingSql } from '../src/email-trust.js';
import { emailDomainSql } from '../src/normalise.js';
import { segmentPredicate } from '../src/segment-filter.js';
import { setWorkspaceSettings } from '../src/team.js';
import { getWorkspaceSettings, isTeamMemberSetSql, isTeamMemberSql } from '../src/team-state.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const SIZE = Number(process.env.EMAIL_TRUST_PLAN_IDENTITIES ?? (benchmark ? 150_000 : 3_000));
const dialect = new PgDialect();
const render = (q: SQLWrapper) => dialect.sqlToQuery(q.getSQL());

interface Plan {
  'Node Type': string;
  'Subplan Name'?: string;
  'Parent Relationship'?: string;
  Plans?: Plan[];
}
const nodes = (p: Plan): Plan[] => [p, ...(p.Plans ?? []).flatMap(nodes)];
const correlated = (p: Plan) =>
  nodes(p).filter((n) => (n['Subplan Name'] ?? '').startsWith('SubPlan'));

/**
 * Independent trust-free baseline. Its domain list uses bounded array
 * transport; the trust-free query shape stays frozen.
 */
function mainTeamSetSql(domains: readonly string[], memberIdSql = sql`m.id`): SQL {
  const { identities, memberTags, observations, tags } = schema;
  const list = sql`${sql.param(domains.flatMap((domain) => [domain, `${domain}.`]))}::text[]`;
  const parts = [
    sql`${memberIdSql} in (
      select tmt.member_id from ${memberTags} tmt
      where tmt.tag_id = any(array(
        select ttg.id from ${tags} ttg where ttg.deleted_at is null and lower(ttg.name) = ${'team'}
      ))
    )`,
    sql`${memberIdSql} in (
      select ti.member_id from ${identities} ti
      where ti.id = any(array(
        select tob.identity_id from ${observations} tob
        where tob.verified and tob.redacted_at is null
          and tob.identity_id = any(array(select public.team_email_candidates(
            ${list})))
          and tob.field in ('email', 'commit_email')
          and translate(${emailDomainSql(sql`tob.value_norm`)}, '。．｡', '...') = any(${list})
      ))
    )`,
  ];
  return sql`coalesce((${sql.join(parts, sql` or `)}), false)`;
}

describe.skipIf(databaseUrl() === null)('email trust in SQL readers at size (M-A)', () => {
  let t: TestDatabase;
  let ws: string;
  /** Subplans in the unaffected team-set and segment plans, in that order. */
  const plainSubplans: number[] = [];

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const [c] = await tx
        .insert(schema.connections)
        .values({ kind: 'github', name: 'github', config: {} })
        .returning({ id: schema.connections.id });
      const [run] = await tx
        .insert(schema.ingestRuns)
        .values({ connectionId: c?.id as string, kind: 'backfill', status: 'succeeded' })
        .returning({ id: schema.ingestRuns.id });
      await tx.execute(
        sql`insert into members(id) select gen_random_uuid() from generate_series(1, ${SIZE})`,
      );
      await tx.execute(sql`insert into identities(connection_id, source_kind, external_id, member_id)
        select ${c?.id}::uuid, 'github', id::text, id from members`);
      // Two addresses each, one in twelve on the team domain.
      await tx.execute(sql`insert into observations(identity_id, field, value, value_norm, verified, observed_at, ingest_run_id)
        select i.id, 'email', e, e, true, now(), ${run?.id}::uuid
        from identities i, lateral (values
          (left(i.id::text, 8) || '@' || case when ('x' || left(i.id::text, 2))::bit(8)::int % 12 = 0 then 'acme.example' else 'other.example' end),
          (left(i.id::text, 8) || '@personal.example')) v(e)`);
      await setWorkspaceSettings(tx, { teamDomains: ['acme.example'] });
    });
    await t.superuser.query('analyze members; analyze identities; analyze observations');
  }, 600_000);

  afterAll(async () => {
    await t?.close();
  });

  const explain = async (tx: TenantTx, q: SQL) =>
    (
      await tx.execute<{ 'QUERY PLAN': { Plan: Plan; 'Execution Time': number }[] }>(
        sql`explain (analyze, format json) ${q}`,
      )
    ).rows[0]?.['QUERY PLAN'][0] as { Plan: Plan; 'Execution Time': number };

  const statements = async (tx: TenantTx) => {
    const settings = await getWorkspaceSettings(tx);
    const segment = await segmentPredicate(tx, {
      filter: { field: 'contact.email_domain', op: 'is', value: 'acme.example' },
    });
    return {
      settings,
      teamSet: sql`select count(*) from members m where not ${isTeamMemberSetSql(settings)}`,
      segment: sql`select count(*) from members m where ${segment ?? sql`true`}`,
    };
  };

  it('keeps the independent plain SQL baseline in a workspace no rule touches', async () => {
    await t.db.tenant(ws, async (tx) => {
      expect(await readEmailTrust(tx)).toEqual(PLAIN_EMAIL_TRUST);
      const plain = sql`o.verified`;
      expect(verifiedSightingSql(PLAIN_EMAIL_TRUST, sql`o`, sql`oi.connection_id`, plain)).toBe(
        plain,
      );
      const { settings, teamSet, segment } = await statements(tx);
      expect(render(isTeamMemberSetSql(settings))).toEqual(
        render(mainTeamSetSql(settings.teamDomains)),
      );
      expect(render(isTeamMemberSql(settings)).sql).toContain(
        'and tob.verified and tob.redacted_at is null',
      );
      for (const q of [teamSet, segment, isTeamMemberSql(settings)]) {
        expect(render(q).sql).not.toContain('connection_id <> all');
        expect(render(q).sql).not.toContain('eon');
      }
      if (benchmark)
        for (const q of [teamSet, segment]) {
          const plan = await explain(tx, q);
          plainSubplans.push(correlated(plan.Plan).length);
          if (benchmark) {
            console.log(`plain ${render(q).sql.slice(0, 40)}… ${plan['Execution Time']} ms`);
          }
        }
    });
  }, 300_000);

  it('reads only the identity row it joins when a connection is re-read', async () => {
    await t.db.tenant(ws, async (tx) => {
      // An untrusted Vanilla forum and a Slack export, each with one account
      // on the team domain: neither may make its member team.
      for (const [kind, config, verified] of [
        ['vanilla', {}, true],
        ['slack', { connector: 'slack-export' }, true],
      ] as const) {
        const [c] = await tx
          .insert(schema.connections)
          .values({ kind, name: kind, config })
          .returning({ id: schema.connections.id });
        const [run] = await tx
          .insert(schema.ingestRuns)
          .values({ connectionId: c?.id as string, kind: 'backfill', status: 'succeeded' })
          .returning({ id: schema.ingestRuns.id });
        const [m] = await tx.insert(schema.members).values({}).returning({ id: schema.members.id });
        const [i] = await tx
          .insert(schema.identities)
          .values({
            connectionId: c?.id as string,
            sourceKind: kind,
            externalId: `x-${kind}`,
            memberId: m?.id as string,
          })
          .returning({ id: schema.identities.id });
        await tx.insert(schema.observations).values([
          {
            identityId: i?.id as string,
            field: 'email',
            value: `${kind}@acme.example`,
            valueNorm: `${kind}@acme.example`,
            verified,
            observedAt: new Date('2026-01-01T00:00:00Z'),
            ingestRunId: run?.id as string,
          },
          ...(kind === 'slack'
            ? [
                {
                  identityId: i?.id as string,
                  field: 'email' as const,
                  value: `${kind}@acme.example`,
                  valueNorm: `${kind}@acme.example`,
                  verified: false,
                  observedAt: new Date('2026-02-01T00:00:00Z'),
                  ingestRunId: run?.id as string,
                },
              ]
            : []),
        ]);
      }
      const trust = await readEmailTrust(tx);
      expect(trust.withholding).toHaveLength(1);
      expect(trust.newestDecides).toHaveLength(1);
      const { teamSet, segment } = await statements(tx);
      const plainCount = (
        await tx.execute<{ n: number }>(
          sql`select count(*)::int as n from members m where not ${mainTeamSetSql(['acme.example'])}`,
        )
      ).rows[0]?.n;
      const count = (await tx.execute<{ count: string }>(teamSet)).rows[0]?.count;
      // The two new members are community because their addresses are untrusted.
      expect(Number(count)).toBe((plainCount ?? 0) + 2);
      for (const q of [teamSet, segment]) {
        const text = render(q).sql;
        expect(text).toContain('<> all(');
        expect(text).not.toContain('ecx');
        if (!benchmark) continue;
        const plan = await explain(tx, q);
        // The plain statement's own subplans (the team tag, the address
        // array), plus at most the newest-sighting check: no correlated read
        // per sighting to decide which connections the rule touches.
        expect(correlated(plan.Plan).length).toBeLessThanOrEqual((plainSubplans.shift() ?? 0) + 1);
        if (benchmark) {
          console.log(`affected ${text.slice(0, 40)}… ${plan['Execution Time']} ms`);
        }
      }
    });
  }, 300_000);
});
