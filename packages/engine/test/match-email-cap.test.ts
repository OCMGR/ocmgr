/**
 * The shared-mailbox cap must hold on scoped runs. `maxEmailPerSource`
 * counts accounts in a population across the workspace, not just the loaded
 * blocking neighbourhood. An over-cap email key is dropped from blocking,
 * so a scoped run cannot see all accounts that share it.
 *
 * An undercount would admit a deterministic `verified_email` link without
 * human review. Database counts over the workspace keep scoped and full
 * runs consistent; each runs here over its own copy of one community.
 */
import { blockingKeys, DEFAULT_SCORING } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { matchIdentities, rebuildKeys, refreshKeyCounts } from '../src/index.js';
import { loadIdentities } from '../src/load.js';

const SHARED = 'jane@acme.com';
/** Enough Slack accounts on one address to put its `email` key over the cap. */
const FILLERS = 12;

describe.skipIf(databaseUrl() === null)('the email cap on a scoped run', () => {
  let t: TestDatabase;
  /** Two identical workspaces: one matched by scope, one matched whole. */
  let scopedWs: string;
  let fullWs: string;
  let scopedGh: string;

  /** One GitHub account and thirteen Slack ones, all on the same address. */
  const seed = async (ws: string): Promise<string> =>
    t.db.tenant(ws, async (tx) => {
      const gh = await seedConnection(tx, 'github');
      const sl = await seedConnection(tx, 'slack');
      const ghRun = await seedIngestRun(tx, gh);
      const slRun = await seedIngestRun(tx, sl);
      const account = async (
        connectionId: string,
        sourceKind: 'github' | 'slack',
        externalId: string,
        ingestRunId: string,
        handle: string | null,
      ): Promise<string> => {
        const [m] = await tx.insert(schema.members).values({}).returning({ id: schema.members.id });
        if (m === undefined) throw new Error('no member row');
        const [i] = await tx
          .insert(schema.identities)
          .values({ connectionId, sourceKind, externalId, memberId: m.id })
          .returning({ id: schema.identities.id });
        if (i === undefined) throw new Error('no identity row');
        const observedAt = new Date();
        await tx.insert(schema.observations).values([
          {
            identityId: i.id,
            field: 'email' as const,
            value: SHARED,
            valueNorm: SHARED,
            verified: true,
            observedAt,
            ingestRunId,
          },
          ...(handle === null
            ? []
            : [
                {
                  identityId: i.id,
                  field: 'handle' as const,
                  value: handle,
                  valueNorm: handle,
                  verified: false,
                  observedAt,
                  ingestRunId,
                },
              ]),
        ]);
        return i.id;
      };
      // The pair. They share a handle as well as the address, which is what
      // keeps them candidates for each other once the `email` key is dropped.
      const ghIdentity = await account(gh, 'github', 'quartzfox', ghRun, 'quartzfox');
      await account(sl, 'slack', 'U1', slRun, 'quartzfox');
      // …and the rest of the Slack workspace on the same mailbox — a support
      // alias, or a shared login. They carry no handle, so nothing but the
      // over-cap `email` key can reach them.
      for (let n = 0; n < FILLERS; n += 1) {
        await account(sl, 'slack', `U${n + 2}`, slRun, null);
      }
      await rebuildKeys(tx, 'all');
      await refreshKeyCounts(tx);
      return ghIdentity;
    });

  beforeAll(async () => {
    t = await freshDatabase();
    scopedWs = await seedWorkspace(t.system);
    fullWs = await seedWorkspace(t.system);
    scopedGh = await seed(scopedWs);
    await seed(fullWs);
  });
  afterAll(async () => {
    await t?.close();
  });

  /**
   * The premise: the address really is past the blocking cap, so a scoped run's
   * neighbourhood cannot hold the accounts that share it.
   */
  it('has an email key over its blocking cap', async () => {
    const n = await t.db.tenant(scopedWs, async (tx) => {
      const identities = await loadIdentities(tx, 'all');
      return identities.flatMap((i) =>
        blockingKeys(i).filter((k) => k.kind === 'email' && k.value === SHARED),
      ).length;
    });
    expect(n).toBe(FILLERS + 2);
    expect(n).toBeGreaterThan(10);
  });

  it('refuses the deterministic link on a scoped run, exactly as the full run does', async () => {
    const scoped = await t.db.tenant(scopedWs, (tx) => matchIdentities(tx, [scopedGh]));
    // The neighbourhood is the pair, not the workspace: the over-cap `email`
    // key is dropped, so the twelve accounts sharing the mailbox are not here
    // and `emailSourceCounts(loaded)` would say the address is on one account.
    expect(scoped.identities).toBeLessThan(FILLERS + 2);
    expect(scoped.candidates).toBe(1);
    const full = await t.db.tenant(fullWs, (tx) => matchIdentities(tx, 'all'));
    expect(full.identities).toBe(FILLERS + 2);

    // `maxEmailPerSource` is 2 and fourteen accounts hold this address, so the
    // pair must not link deterministically on the address.
    expect(DEFAULT_SCORING.maxEmailPerSource).toBe(2);
    expect(Object.keys(scoped.links.byMethod)).not.toContain('deterministic:verified_email');
    expect(scoped.links.byMethod).toEqual(full.links.byMethod);
    expect(scoped.scored).toEqual(full.scored);
  });

  /** And the guard that did it is on the link, which is where `explain_link` reads it. */
  it('records the guard on the link it made instead', async () => {
    const guards = await t.db.tenant(scopedWs, async (tx) => {
      const rows = await tx
        .select({ evidence: schema.links.evidence })
        .from(schema.links)
        .where(eq(schema.links.method, 'probabilistic'));
      return rows.flatMap((r) => (r.evidence as { guards?: string[] } | null)?.guards ?? []);
    });
    expect(guards).toContain('verified_email: email_on_gt2_in_slack');
  });
});

/**
 * Connections pinned to one `teamId` share a population. `emailCountsFromDb`
 * renders `populationOf` as a SQL `CASE` over the uuid `connection_id`, but
 * population names such as `slack:T0123` require text. Without a text cast,
 * Postgres would try to coerce that name to a uuid.
 *
 * An account read by two connections of one population counts once. Counting
 * four identity rows instead of two accounts would exceed `maxEmailPerSource`
 * and refuse a link that the full run allows.
 */
describe.skipIf(databaseUrl() === null)('the email cap in a pinned workspace', () => {
  let t: TestDatabase;
  let scopedWs: string;
  let fullWs: string;
  let scopedGh: string;

  const TEAM = 'T0123';

  /**
   * One GitHub account, and one Slack workspace read twice: the Web API
   * connection and the ZIP export of the same team, both pinned, each holding
   * its own row for Slack users `U1` and `U2` — four identity rows, two
   * accounts, all four on the shared address.
   */
  const seedPinned = async (ws: string): Promise<string> =>
    t.db.tenant(ws, async (tx) => {
      const gh = await seedConnection(tx, 'github');
      const pinned = async (): Promise<string> => {
        const id = await seedConnection(tx, 'slack');
        await tx
          .update(schema.connections)
          .set({ config: { connector: 'slack', teamId: TEAM } })
          .where(eq(schema.connections.id, id));
        return id;
      };
      const api = await pinned();
      const zip = await pinned();
      const runs = new Map<string, string>();
      for (const c of [gh, api, zip]) runs.set(c, await seedIngestRun(tx, c));
      const account = async (
        connectionId: string,
        sourceKind: 'github' | 'slack',
        externalId: string,
        handle: string | null,
      ): Promise<string> => {
        const [m] = await tx.insert(schema.members).values({}).returning({ id: schema.members.id });
        if (m === undefined) throw new Error('no member row');
        const [i] = await tx
          .insert(schema.identities)
          .values({ connectionId, sourceKind, externalId, memberId: m.id })
          .returning({ id: schema.identities.id });
        if (i === undefined) throw new Error('no identity row');
        const ingestRunId = runs.get(connectionId);
        if (ingestRunId === undefined) throw new Error('no ingest run');
        const observedAt = new Date();
        await tx.insert(schema.observations).values([
          {
            identityId: i.id,
            field: 'email' as const,
            value: SHARED,
            valueNorm: SHARED,
            verified: true,
            observedAt,
            ingestRunId,
          },
          ...(handle === null
            ? []
            : [
                {
                  identityId: i.id,
                  field: 'handle' as const,
                  value: handle,
                  valueNorm: handle,
                  verified: false,
                  observedAt,
                  ingestRunId,
                },
              ]),
        ]);
        return i.id;
      };
      const ghIdentity = await account(gh, 'github', 'quartzfox', 'quartzfox');
      // One account, read twice — and a second one beside it, also read twice.
      await account(api, 'slack', 'U1', 'quartzfox');
      await account(zip, 'slack', 'U1', null);
      await account(api, 'slack', 'U2', null);
      await account(zip, 'slack', 'U2', null);
      await rebuildKeys(tx, 'all');
      await refreshKeyCounts(tx);
      return ghIdentity;
    });

  beforeAll(async () => {
    t = await freshDatabase();
    scopedWs = await seedWorkspace(t.system);
    fullWs = await seedWorkspace(t.system);
    scopedGh = await seedPinned(scopedWs);
    await seedPinned(fullWs);
  });
  afterAll(async () => {
    await t?.close();
  });

  it('runs a scoped match at all, and agrees with the full run', async () => {
    // Population names must remain text rather than being coerced to uuid.
    const scoped = await t.db.tenant(scopedWs, (tx) => matchIdentities(tx, [scopedGh]));
    const full = await t.db.tenant(fullWs, (tx) => matchIdentities(tx, 'all'));
    expect(scoped.links.byMethod).toEqual(full.links.byMethod);

    // Two accounts, not four rows: at `maxEmailPerSource` rather than over it,
    // so the address may still carry the deterministic link.
    expect(DEFAULT_SCORING.maxEmailPerSource).toBe(2);
    expect(Object.keys(scoped.links.byMethod)).toContain('deterministic:verified_email');
  });

  /** And the pin really is what the population is: `slack:T…`, not a uuid. */
  it('counts the two connections as one population', async () => {
    const populations = await t.db.tenant(scopedWs, async (tx) => {
      const rows = await loadIdentities(tx, 'all');
      return new Set(rows.filter((r) => r.sourceKind === 'slack').map((r) => r.populationKey));
    });
    expect([...populations]).toEqual([`slack:${TEAM}`]);
  });
});
