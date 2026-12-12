/**
 * The point of the Slack Web API connector, proved end to end against a real
 * Postgres: a workspace address read through `users:read.email` links a Slack
 * member to a GitHub account with no human in the loop.
 *
 * A Slack *export* cannot do this — it carries no addresses at all — so this is
 * the test that says whether an install has a deterministic tier or not. It
 * runs the real connector (against recorded fixtures, no network) through
 * `runBackfill`, so the fragments under test are the ones the connector
 * actually emits rather than ones this file made up.
 */
import { createSlackApiConnector } from '@ocmgr/connector-slack';
import type { Connector, IdentityFragment } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { and, eq, isNull } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fakeSlack } from '../../connectors/slack/test/fake-slack.js';
import {
  databaseUrl,
  freshDatabase,
  memberOf,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  ingest,
  matchIdentities,
  rebuildKeys,
  refreshKeyCounts,
  runBackfill,
} from '../src/index.js';

const T0 = '2026-09-07T00:00:00.000Z';

describe.skipIf(databaseUrl() === null)('slack API connector through the pipeline', () => {
  let t: TestDatabase;
  let ws: string;
  let sl: string;
  let gh: string;
  let ghRun: string;

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      sl = await seedConnection(tx, 'slack');
      gh = await seedConnection(tx, 'github');
      ghRun = await seedIngestRun(tx, gh);
    });

    const fake = fakeSlack();
    const connector = createSlackApiConnector({
      fetch: fake.fetch,
      sleep: async () => {},
    }) as unknown as Connector;
    const report = await runBackfill(
      t.db,
      ws,
      sl,
      connector,
      { token: 'xoxb-test' },
      { now: () => new Date(T0) },
    );
    expect(report.done).toBe(true);
    expect(report.warnings).toEqual([]);

    // GitHub's side: the same person, and a second account on the shared
    // mailbox that must *not* be swept up with them.
    const g = (
      externalId: string,
      field: IdentityFragment['field'],
      value: string,
      verified = false,
    ): IdentityFragment => ({
      source: 'github',
      connectionId: gh,
      externalId,
      field,
      value,
      verified,
      observedAt: T0,
      ingestRunId: ghRun,
    });
    await t.db.tenant(ws, (tx) =>
      ingest(tx, {
        connectionId: gh,
        ingestRunId: ghRun,
        fragments: [
          g('2001', 'handle', 'alice-e'),
          g('2001', 'name', 'Alice Example'),
          g('2001', 'email', 'alice@acme.io', true),
          g('2002', 'handle', 'acme-support'),
          g('2002', 'name', 'Acme Support'),
          g('2002', 'email', 'info@acme.io', true),
          g('2003', 'handle', 'dana'),
          g('2003', 'name', 'Dana Unconfirmed'),
          g('2003', 'email', 'dana@acme.io', true),
        ],
        activities: [],
      }),
    );
    await t.db.tenant(ws, async (tx) => {
      await rebuildKeys(tx, 'all');
      await refreshKeyCounts(tx);
    });
  });

  afterAll(async () => {
    await t?.close();
  });

  const identityId = async (connectionId: string, externalId: string): Promise<string> =>
    t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .select({ id: schema.identities.id })
        .from(schema.identities)
        .where(
          and(
            eq(schema.identities.connectionId, connectionId),
            eq(schema.identities.externalId, externalId),
          ),
        );
      if (row === undefined) throw new Error(`no identity ${externalId}`);
      return row.id;
    });

  it('ingests the workspace as identities with their addresses', async () => {
    const rows = await t.db.tenant(ws, (tx) =>
      tx
        .select({ externalId: schema.identities.externalId })
        .from(schema.identities)
        .where(eq(schema.identities.connectionId, sl)),
    );
    // Six people; the bot and Slackbot are not people.
    expect(rows.map((r) => r.externalId).sort()).toEqual([
      'U1ALICE',
      'U2BOB',
      'U3CHRIS',
      'U4INFO',
      'U5DANA',
      'U6EVE',
    ]);
    // Five of the six carry an address, three of them verified — the whole
    // reason to reach for the API instead of an export.
    const emails = await t.db.tenant(ws, (tx) =>
      tx
        .select({ value: schema.observations.value, verified: schema.observations.verified })
        .from(schema.observations)
        .innerJoin(schema.identities, eq(schema.observations.identityId, schema.identities.id))
        .where(and(eq(schema.observations.field, 'email'), eq(schema.identities.connectionId, sl))),
    );
    expect(emails).toHaveLength(5);
    expect(emails.filter((e) => e.verified)).toHaveLength(3);
  });

  it('links Slack to GitHub on the verified email, with no review item', async () => {
    const report = await t.db.tenant(ws, (tx) => matchIdentities(tx, 'all'));
    expect(report.links.byMethod['deterministic:verified_email']).toBe(1);

    const [aliceSlack, aliceGithub] = await Promise.all([
      identityId(sl, 'U1ALICE'),
      identityId(gh, '2001'),
    ]);
    await t.db.tenant(ws, async (tx) => {
      expect(await memberOf(tx, aliceSlack)).toBe(await memberOf(tx, aliceGithub));
    });
  });

  /** The `method` of the open link between two identities, or `null`. */
  const linkMethod = async (a: string, b: string): Promise<string | null> =>
    t.db.tenant(ws, async (tx) => {
      const [lo, hi] = a < b ? [a, b] : [b, a];
      const [row] = await tx
        .select({ method: schema.links.method })
        .from(schema.links)
        .where(
          and(
            eq(schema.links.aIdentityId, lo),
            eq(schema.links.bIdentityId, hi),
            isNull(schema.links.removedAt),
          ),
        );
      return row?.method ?? null;
    });

  it('never links a shared mailbox, whoever calls it verified', async () => {
    const [infoSlack, infoGithub] = await Promise.all([
      identityId(sl, 'U4INFO'),
      identityId(gh, '2002'),
    ]);
    // `info@acme.io` is on both sides and both sides call it verified; the
    // role-mailbox guard is what keeps everyone who answers it apart, which is
    // why the connector does not claim verification for one either.
    expect(await linkMethod(infoSlack, infoGithub)).toBeNull();
    await t.db.tenant(ws, async (tx) => {
      expect(await memberOf(tx, infoSlack)).not.toBe(await memberOf(tx, infoGithub));
    });
  });

  it('denies the deterministic tier to an address Slack says is unconfirmed', async () => {
    const [danaSlack, danaGithub] = await Promise.all([
      identityId(sl, 'U5DANA'),
      identityId(gh, '2003'),
    ]);
    // Dana's name and handle agree across the two sources as well, so the pair
    // still clears the probabilistic gate — and that is the point: the same
    // pair with a *confirmed* address would have been `deterministic:
    // verified_email` at 0.99 with no scoring involved at all.
    expect(await linkMethod(danaSlack, danaGithub)).toBe('probabilistic');
  });
});
