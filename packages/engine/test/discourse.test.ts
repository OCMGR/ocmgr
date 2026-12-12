/**
 * The point of the Discourse connector, proved end to end against a real
 * Postgres: a forum member who used "Sign in with GitHub" links to their GitHub
 * account **with no email address and no human**.
 *
 * It is not obvious that this signal works, because it depends on two facts meeting:
 *
 * 1. Discourse stores an OAuth account's `provider_uid`, and for GitHub that is
 *    the numeric GitHub user id — so `external_ids` on `/admin/users/{id}.json`
 *    is `{"github": "9876543"}`, not a login.
 * 2. A GitHub user object confirms both the numeric ID and the account's
 *    profile URL. Core publishes its `github-id:<numeric id>` self-reference.
 *
 * So the connector emits the uid in the `github-id:` namespace and the pair links
 * through the deterministic `self_verified` rule. The forum needs no member addresses at
 * all for this, which matters: an "All Users" key is a bigger ask than a
 * read-only one, and plenty of forums have addresses nobody may read.
 *
 * The connector runs against recorded fixtures through `runBackfill`, so the
 * fragments under test are the ones it actually emits rather than ones this
 * file made up.
 */
import { createDiscourseConnector } from '@ocmgr/connector-discourse';
import { type Connector, type IdentityFragment, ssoReference } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BASE_URL, fakeDiscourse } from '../../connectors/discourse/test/fake-discourse.js';
import { userFragments } from '../../connectors/github/src/fragments.js';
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

const T0 = '2026-09-08T00:00:00.000Z';

describe.skipIf(databaseUrl() === null)('Discourse connector through the pipeline', () => {
  let t: TestDatabase;
  let ws: string;
  let di: string;
  let gh: string;
  let ghRun: string;

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      di = await seedConnection(tx, 'discourse');
      // The forum root is required config, and `runBackfill` parses the stored
      // row through the connector's own schema (ground rule 4).
      await tx
        .update(schema.connections)
        .set({ config: { baseUrl: BASE_URL, pacing: 0 } })
        .where(eq(schema.connections.id, di));
      gh = await seedConnection(tx, 'github');
      ghRun = await seedIngestRun(tx, gh);
    });

    const fake = fakeDiscourse();
    const connector = createDiscourseConnector({
      fetch: fake.fetch,
      sleep: async () => {},
    }) as unknown as Connector;
    const report = await runBackfill(
      t.db,
      ws,
      di.toUpperCase(),
      connector,
      { apiKey: 'k-test', apiUsername: 'system' },
      { now: () => new Date(T0) },
    );
    expect(report.connectionId).toBe(di);
    expect(report.done).toBe(true);
    expect(report.warnings).toEqual([]);

    // GitHub's side. Ada is the same person as forum user 12, and her GitHub
    // identity's external id is the numeric id Discourse recorded as her
    // `provider_uid`. She deliberately carries **no email at all**, so nothing
    // but the linked-login reference can bring the two together.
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
          // Her GitHub login is deliberately *not* the one in her forum
          // website slot, so `github:adalovelace` reaches nobody and the only
          // ref the two identities share is the numeric id from her linked
          // GitHub login. Without that, this test would pass on the website
          // slot and prove nothing about `external_ids`.
          g('9876543', 'handle', 'ada-l'),
          g('9876543', 'name', 'Ada Lovelace'),
          g('9876543', 'profile_url', 'https://github.com/ada-l'),
          // A stranger who happens to share nothing but a first initial: the
          // xref rule must not reach them.
          g('5550001', 'handle', 'someone-else'),
          g('5550001', 'name', 'A Stranger'),
          g('5550001', 'profile_url', 'https://github.com/someone-else'),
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

  it('ingests the forum as identities keyed on the numeric user id', async () => {
    const rows = await t.db.tenant(ws, (tx) =>
      tx
        .select({ externalId: schema.identities.externalId })
        .from(schema.identities)
        .where(eq(schema.identities.connectionId, di)),
    );
    // Five members. `discobot` is not a person (Discourse settles it with the
    // sign of the id) and the staged row is off by default.
    expect(rows.map((r) => r.externalId).sort()).toEqual(['1', '12', '13', '14', '16']);
  });

  it('links a GitHub login on the forum to the GitHub identity, with no address', async () => {
    const report = await t.db.tenant(ws, (tx) => matchIdentities(tx, 'all'));
    expect(report.links.byMethod['deterministic:self_verified']).toBeGreaterThanOrEqual(1);

    const [adaForum, adaGithub] = await Promise.all([
      identityId(di, '12'),
      identityId(gh, '9876543'),
    ]);
    expect(await linkMethod(adaForum, adaGithub)).toBe('deterministic:self_verified');
    await t.db.tenant(ws, async (tx) => {
      expect(await memberOf(tx, adaForum)).toBe(await memberOf(tx, adaGithub));
    });

    // And the reference is the linked login: `github:adalovelace` from her
    // website slot names an account nobody in this workspace has.
    const refs = await t.db.tenant(ws, (tx) =>
      tx
        .select({ value: schema.observations.value, verified: schema.observations.verified })
        .from(schema.observations)
        .where(
          and(eq(schema.observations.identityId, adaForum), eq(schema.observations.field, 'xref')),
        ),
    );
    expect(refs).toContainEqual({ value: 'github-id:9876543', verified: true });
  });

  it('does not sweep in an unrelated GitHub account', async () => {
    const [adaForum, stranger] = await Promise.all([
      identityId(di, '12'),
      identityId(gh, '5550001'),
    ]);
    expect(await linkMethod(adaForum, stranger)).toBeNull();
    await t.db.tenant(ws, async (tx) => {
      expect(await memberOf(tx, adaForum)).not.toBe(await memberOf(tx, stranger));
    });
  });

  it('records the forum addresses with the verdicts the connector decided', async () => {
    const emails = await t.db.tenant(ws, (tx) =>
      tx
        .select({ value: schema.observations.value, verified: schema.observations.verified })
        .from(schema.observations)
        .innerJoin(schema.identities, eq(schema.observations.identityId, schema.identities.id))
        .where(and(eq(schema.observations.field, 'email'), eq(schema.identities.connectionId, di))),
    );
    const byValue = new Map(emails.map((e) => [e.value, e.verified]));
    // Activated, not staged, not a role mailbox.
    expect(byValue.get('ada@example.com')).toBe(true);
    // A secondary address has no per-address status in the payload.
    expect(byValue.get('ada.lovelace@work.example')).toBe(false);
    // Never activated: the confirmation mail went out and nobody clicked it.
    expect(byValue.get('grace@example.com')).toBe(false);
    // Shared: a deterministic link on it would merge everyone who answers it.
    expect(byValue.get('support@example.com')).toBe(false);
  });

  it('recovers ambiguous GitHub refs on re-ingest without rewriting history', async () => {
    await t.db.tenant(ws, async (tx) => {
      const forum = await seedConnection(tx, 'discourse');
      const run = await seedIngestRun(tx, forum);
      const forumRef = (externalId: string, value: string, verified = false): IdentityFragment => ({
        source: 'discourse',
        connectionId: forum,
        ingestRunId: run,
        externalId,
        field: 'xref',
        value,
        verified,
        observedAt: T0,
      });
      const save = (fragments: IdentityFragment[]) =>
        ingest(tx, { connectionId: forum, ingestRunId: run, fragments, activities: [] });
      const older = ['bio', 'oauth'].map((id) => forumRef(id, 'github:12345'));
      const old = await save(older);
      const github = await ingest(tx, {
        connectionId: gh,
        ingestRunId: ghRun,
        activities: [],
        fragments: [
          { id: 12345, login: 'unrelated-login' },
          { id: 98765, login: '12345' },
        ].flatMap((user) =>
          userFragments({ connectionId: gh, ingestRunId: ghRun, now: () => T0 }, user),
        ),
      });
      const ids = [...old.touchedIdentityIds, ...github.touchedIdentityIds];
      await rebuildKeys(tx, ids);
      expect((await matchIdentities(tx, ids)).links.total).toBe(0);
      const corrected = [
        forumRef('bio', 'github-login:12345'),
        // The corrected OAuth UID records provider-proven ownership.
        forumRef('oauth', 'github-id:12345', true),
      ];
      expect((await save(corrected)).observations).toBe(2);
      expect((await save(corrected)).observationsSkipped).toBe(2);
      const history = await tx
        .select({ value: schema.observations.value })
        .from(schema.observations)
        .innerJoin(schema.identities, eq(schema.identities.id, schema.observations.identityId))
        .where(eq(schema.identities.connectionId, forum));
      expect(history.map((row) => row.value).sort()).toEqual([
        'github-id:12345',
        'github-login:12345',
        'github:12345',
        'github:12345',
      ]);
      await rebuildKeys(tx, ids);
      const report = await matchIdentities(tx, ids);
      expect(report.links.byMethod['deterministic:self_verified']).toBe(1);
      expect(report.review.created).toBe(1);
      const rows = await tx
        .select()
        .from(schema.identities)
        .where(inArray(schema.identities.id, ids));
      expect(rows).toHaveLength(4);
      const member = (id: string) => rows.find((row) => row.externalId === id)?.memberId;
      expect(member('bio')).not.toBe(member('98765'));
      expect(member('oauth')).toBe(member('12345'));
      expect(member('bio')).not.toBe(member('oauth'));
    });
  });

  it('retains exact SSO subjects on re-ingest and ignores old lossy observations', async () => {
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'discourse');
      const ingestRunId = await seedIngestRun(tx, connectionId);
      const fragment = (externalId: string, value: string): IdentityFragment => ({
        source: 'discourse',
        connectionId,
        ingestRunId,
        externalId,
        field: 'xref',
        value,
        verified: false,
        observedAt: T0,
      });
      const subjects = ['AbCd123', 'abcd123', 'AbCd123'];
      const old = subjects.map((_, n) => fragment(String(n), 'sso:openid_connect@acme:abcd123'));
      await ingest(tx, { connectionId, ingestRunId, fragments: old, activities: [] });
      const corrected = subjects.map((subject, n) =>
        fragment(String(n), ssoReference('openid_connect', subject, 'acme')),
      );
      const changed = await ingest(tx, {
        connectionId,
        ingestRunId,
        fragments: corrected,
        activities: [],
      });
      expect(changed.observationsSkipped).toBe(0);
      const replay = await ingest(tx, {
        connectionId,
        ingestRunId,
        fragments: corrected,
        activities: [],
      });
      expect(replay.observationsSkipped).toBe(3);
      const rows = await tx
        .select({ value: schema.observations.value, norm: schema.observations.valueNorm })
        .from(schema.observations)
        .innerJoin(schema.identities, eq(schema.identities.id, schema.observations.identityId))
        .where(eq(schema.identities.connectionId, connectionId));
      expect(rows).toHaveLength(6);
      for (const row of rows.filter((row) => row.value?.startsWith('sso-v2:')))
        expect(row.norm).toBe(row.value);
      await rebuildKeys(tx, changed.touchedIdentityIds);
      await refreshKeyCounts(tx);
      await matchIdentities(tx, changed.touchedIdentityIds);
      const accounts = await tx
        .select()
        .from(schema.identities)
        .where(eq(schema.identities.connectionId, connectionId));
      const member = (externalId: string) =>
        accounts.find((account) => account.externalId === externalId)?.memberId;
      expect(member('0')).toBe(member('2'));
      expect(member('0')).not.toBe(member('1'));
    });
  });
});
