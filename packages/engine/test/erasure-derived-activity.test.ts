import { randomBytes } from 'node:crypto';
import { schema, type TenantTx } from '@ocmgr/db';
import type { EnrichmentAdapter } from '@ocmgr/enrichment-core';
import { eq, type SQLWrapper, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspaceWithPersonalData,
  type TestDatabase,
} from '../../db/test/harness.js';
import { setCredentials } from '../src/connections.js';
import { enrichMember } from '../src/enrichment.js';
import { hasEnrichmentActivity, requestEligibleEnrichment } from '../src/enrichment-state.js';
import { tagMember } from '../src/labels.js';
import { mergeMembers } from '../src/merge-members.js';
import { getOrganisation } from '../src/organisations.js';
import { recomputeProfiles } from '../src/profiles.js';
import { redactMember } from '../src/redact.js';
import { organisationSinkSelects } from '../src/sinks/configuration.js';
import { renderOrganisationSubjects } from '../src/sinks-render.js';
import { setWorkspaceSettings } from '../src/team.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';

describe.skipIf(databaseUrl() === null)('erased activity in derived decisions', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `derived:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  async function scenario(extraActivity = 0) {
    const ws = await seedWorkspaceWithPersonalData(t.system);
    const seeded = await t.db.tenant(ws, async (tx) => {
      const first = await seedConnection(tx, 'github');
      const second = await seedConnection(tx, 'github');
      const slack = await seedConnection(tx, 'slack');
      const erased = await seedIdentity(tx, first, { externalId: 'X' });
      const twin = await seedIdentity(tx, second, { externalId: 'X', activity: 3 + extraActivity });
      const own = await seedIdentity(tx, slack, { externalId: 'U1', activity: 2 + extraActivity });
      const staff = await seedIdentity(tx, slack, { externalId: 'U2', activity: 7 });
      const run = await seedIngestRun(tx, slack);
      await tx.insert(schema.observations).values(
        [own, staff].map((identity, index) => ({
          identityId: identity.id,
          field: 'email' as const,
          value: `${index ? 'staff' : 'bea'}@survivor.example`,
          valueNorm: `${index ? 'staff' : 'bea'}@survivor.example`,
          verified: true,
          observedAt: new Date(),
          ingestRunId: run,
        })),
      );
      await tagMember(tx, {
        memberId: staff.memberId,
        tag: 'team',
        actor: { type: 'user', id: 'test' },
      });
      const merged = await mergeMembers(tx, {
        memberId: twin.memberId,
        otherMemberId: own.memberId,
        reason: 'fixture twin on live holder',
        actor: { type: 'user', id: 'test' },
      });
      await recomputeProfiles(tx, 'all');
      return { erased, twin, own, memberId: merged.memberId };
    });
    await redactMember(t.db, ws, { memberId: seeded.erased.memberId, reason: 'erasure' });
    return { ...seeded, ws, run: <T>(fn: (tx: TenantTx) => Promise<T>) => t.db.tenant(ws, fn) };
  }

  async function provider(tx: TenantTx) {
    const id = await seedConnection(tx, 'enrichment');
    await tx
      .update(schema.connections)
      .set({ config: { connector: 'enrichment', provider: 'pdl' } })
      .where(eq(schema.connections.id, id));
    await setCredentials(tx, id, { apiKey: 'test-key' });
    await setWorkspaceSettings(tx, { enrichmentCaps: { pdl: 10, apollo: 0 } });
  }

  it('omits erased twin activity from staffed organisation sink counts and filters', async () => {
    const f = await scenario();
    await f.run(async (tx) => {
      const organisation = await getOrganisation(tx, 'domain:survivor.example');
      const subjects = await renderOrganisationSubjects(tx, [organisation.id]);
      expect(subjects.get(organisation.id)).toMatchObject({ members: 1, activity_90d: 2 });
      expect(
        await organisationSinkSelects(
          tx,
          { filter: { field: 'organisation.activity_90d', op: 'gte', value: 3 } },
          organisation.id,
        ),
      ).toBe(false);
    });
  });

  it('requires three surviving activities before creating automatic enrichment intents', async () => {
    const f = await scenario();
    await f.run(async (tx) => {
      await provider(tx);
      await requestEligibleEnrichment(tx, [f.memberId]);
      expect(await tx.select().from(schema.enrichmentRequests)).toEqual([]);
      await tx.insert(schema.activityEvents).values({
        connectionId: f.own.connectionId,
        identityId: f.own.id,
        externalId: 'third-live-activity',
        type: 'message',
        occurredAt: new Date(),
      });
      expect(await hasEnrichmentActivity(tx, f.memberId, new Date())).toBe(true);
      await requestEligibleEnrichment(tx, [f.memberId]);
      expect(await tx.select().from(schema.enrichmentRequests)).toMatchObject([
        { memberId: f.memberId, pending: true },
      ]);
    });
  });

  it('preloads erasure exclusions rather than probing audit history for every recounted activity', async () => {
    const f = await scenario(3000);
    await f.run(async (tx) => {
      const organisation = await getOrganisation(tx, 'domain:survivor.example');
      let statement: SQLWrapper | undefined;
      const measured = new Proxy(tx, {
        get(target, property, receiver) {
          if (property === 'execute')
            return (query: string | SQLWrapper) => {
              if (
                typeof query !== 'string' &&
                new PgDialect()
                  .sqlToQuery(query.getSQL())
                  .sql.includes('with staffed as materialized')
              )
                statement = query;
              return target.execute(query);
            };
          return Reflect.get(target, property, receiver);
        },
      }) as TenantTx;
      expect(
        (await renderOrganisationSubjects(measured, [organisation.id])).get(organisation.id),
      ).toMatchObject({ activity_90d: 3002 });
      if (!statement) throw new Error('missing organisation recount');
      interface Plan {
        'Actual Rows': number;
        'Actual Loops': number;
        'Rows Removed by Filter'?: number;
        'Rows Removed by Join Filter'?: number;
        'Relation Name'?: string;
        Plans?: Plan[];
      }
      if (benchmark) {
        const explained = await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
          sql`explain(analyze,buffers,format json) ${statement.getSQL()}`,
        );
        const plan = explained.rows[0]?.['QUERY PLAN'][0]?.Plan;
        if (!plan) throw new Error('missing plan');
        const nodes = (p: Plan): Plan[] => [p, ...(p.Plans ?? []).flatMap(nodes)];
        const all = nodes(plan);
        expect(all.some((p) => p['Relation Name'] === 'audit_events')).toBe(false);
        const work = all.reduce(
          (sum, p) =>
            sum +
            (p['Actual Rows'] +
              (p['Rows Removed by Filter'] ?? 0) +
              (p['Rows Removed by Join Filter'] ?? 0)) *
              p['Actual Loops'],
          0,
        );
        expect(work).toBeLessThan(100_000);
      }
    });
  });

  it('does not spend provider calls for erased activity but preserves manual override', async () => {
    const f = await scenario();
    await f.run(provider);
    const lookup = vi.fn(async () => null);
    const adapter: EnrichmentAdapter = {
      id: 'pdl',
      costRank: 10,
      keyKinds: ['email'],
      rateLimit: 1000,
      fieldsReturned: ['title'],
      supports: (kind) => kind === 'email',
      lookup,
      verify: async () => true,
    };
    expect(await enrichMember(t.db, f.ws, f.memberId, { providers: [adapter] })).toMatchObject({
      status: 'ineligible',
    });
    expect(lookup).not.toHaveBeenCalled();
    await enrichMember(t.db, f.ws, f.memberId, { providers: [adapter], manual: true });
    expect(lookup).toHaveBeenCalledOnce();
  });
});
