/**
 * An account id that is itself an address — a Common Room or CSV catalogue
 * mapping keyed on `primary_email:…`, a Discourse export with neither id nor
 * username (`email:…`) — is masked on every default read that names the
 * account, as the review queue's cards mask it. "Reads are
 * minimal by default" (AGENTS.md) is about the address, not about which field
 * it happens to arrive in. Only `get_member` with `fields: ["emails"]` returns
 * it whole, and the stored value is never touched.
 */
import type { IdentityFragment, ObservationField } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { listEvents, setEventsIncludePersonalData } from '@ocmgr/events';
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
import {
  accountLabel,
  explainMember,
  getMember,
  ingest,
  listActivity,
  listLinks,
  listMemberReviewItems,
  listMembers,
  loadReviewQueue,
  matchIdentities,
  rebuildKeys,
  redactMember,
  refreshKeyCounts,
  resolveReviewItem,
  shownExternalId,
  splitMemberIdentity,
  unmergeLink,
} from '../src/index.js';

const T0 = '2026-09-01T00:00:00.000Z';
const ADDRESS = 'carol.danvers@x.io';
const RAW = `primary_email:${ADDRESS}`;
const MASKED = 'primary_email:c***@x.io';
const by = { type: 'user' as const, id: 'tester' };

describe('shownExternalId / accountLabel', () => {
  it('masks an address inside an id and leaves an ordinary id alone', () => {
    expect(shownExternalId(RAW)).toBe(MASKED);
    expect(shownExternalId(RAW, false)).toBe(RAW);
    expect(shownExternalId('U0123ABC')).toBe('U0123ABC');
    expect(accountLabel('csv', RAW)).toBe(`csv:${MASKED}`);
    expect(accountLabel('csv', RAW, false)).toBe(`csv:${RAW}`);
    expect(accountLabel('github', 'octocat')).toBe('github:octocat');
  });
});

describe.skipIf(databaseUrl() === null)('account ids on default reads', () => {
  let t: TestDatabase;
  let ws: string;
  let slackIdentity: string;
  let githubMember: string;
  let slackMember: string;

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const gh = await seedConnection(tx, 'github');
      const sl = await seedConnection(tx, 'slack');
      const ghRun = await seedIngestRun(tx, gh);
      const slRun = await seedIngestRun(tx, sl);
      const frag = (
        source: 'github' | 'slack',
        connectionId: string,
        externalId: string,
        field: ObservationField,
        value: string,
        ingestRunId: string,
        verified = false,
      ): IdentityFragment => ({
        source,
        connectionId,
        externalId,
        field,
        value,
        verified,
        observedAt: T0,
        ingestRunId,
      });
      await ingest(tx, {
        connectionId: gh,
        ingestRunId: ghRun,
        fragments: [
          frag('github', gh, '1003', 'handle', 'caroldanvers', ghRun),
          frag('github', gh, '1003', 'name', 'Carol Danvers', ghRun),
          frag('github', gh, '1003', 'location_city', 'Leeds', ghRun),
        ],
        activities: [],
      });
      await ingest(tx, {
        connectionId: sl,
        ingestRunId: slRun,
        fragments: [
          frag('slack', sl, RAW, 'name', 'Carol Danvers', slRun),
          frag('slack', sl, RAW, 'email', ADDRESS, slRun, true),
          frag('slack', sl, RAW, 'location_city', 'Leeds', slRun),
        ],
        activities: [
          {
            source: 'slack',
            connectionId: sl,
            externalId: 'msg:1',
            identityExternalId: RAW,
            type: 'message',
            occurredAt: new Date().toISOString(),
            payload: {},
            ingestRunId: slRun,
          },
        ],
      });
      await rebuildKeys(tx, 'all');
      await refreshKeyCounts(tx);
      const report = await matchIdentities(tx, 'all');
      expect(report.review.created).toBe(1);
      const [row] = await tx
        .select({ id: schema.identities.id, memberId: schema.identities.memberId })
        .from(schema.identities)
        .where(eq(schema.identities.externalId, RAW));
      slackIdentity = row?.id as string;
      slackMember = row?.memberId as string;
      const [other] = await tx
        .select({ memberId: schema.identities.memberId })
        .from(schema.identities)
        .where(eq(schema.identities.externalId, '1003'));
      githubMember = other?.memberId as string;
    });
  });
  afterAll(async () => {
    await t?.close();
  });

  /**
   * `identity.created` must mask address-shaped ids with personal data off:
   * read-scoped `list_events` and Outpost destinations expose this payload.
   */
  it('identity.created masks the id unless the workspace shares personal data', async () => {
    const created = await t.db.tenant(ws, (tx) => listEvents(tx, { topic: 'identity.created' }));
    expect(created.events.map((e) => e.payload.external_id).sort()).toEqual(['1003', MASKED]);
    expect(JSON.stringify(created)).not.toContain(ADDRESS);

    const sharing = await seedWorkspace(t.system);
    await t.db.tenant(sharing, async (tx) => {
      await setEventsIncludePersonalData(tx, true);
      const csv = await seedConnection(tx, 'csv');
      const run = await seedIngestRun(tx, csv);
      await ingest(tx, {
        connectionId: csv,
        ingestRunId: run,
        fragments: [
          {
            source: 'csv',
            connectionId: csv,
            externalId: RAW,
            field: 'name',
            value: 'Carol Danvers',
            verified: false,
            observedAt: T0,
            ingestRunId: run,
          },
        ],
        activities: [],
      });
    });
    // Read once the ingest has committed: that is when it joins the log.
    const listed = await t.db.tenant(sharing, (tx) =>
      listEvents(tx, { topic: 'identity.created' }),
    );
    expect(listed.events.map((e) => e.payload.external_id)).toEqual([RAW]);
  });

  it('get_member masks the id unless addresses were asked for', async () => {
    const compact = await t.db.tenant(ws, (tx) => getMember(tx, slackMember));
    expect(compact.identities[0]?.externalId).toBe(MASKED);
    expect(compact.identities[0]?.label).toBe(`slack:${MASKED}`);
    expect(JSON.stringify(compact)).not.toContain(ADDRESS);

    const urls = await t.db.tenant(ws, (tx) => getMember(tx, slackMember, { fields: ['urls'] }));
    expect(JSON.stringify(urls)).not.toContain(ADDRESS);

    const asked = await t.db.tenant(ws, (tx) => getMember(tx, slackMember, { fields: ['emails'] }));
    expect(asked.identities[0]?.externalId).toBe(RAW);
    expect(asked.identities[0]?.label).toBe(`slack:${RAW}`);
  });

  it('the members list, the activity feed and the member review list mask it', async () => {
    const list = await t.db.tenant(ws, (tx) => listMembers(tx, { include: ['accounts'] }));
    const accounts = list.members.flatMap((m) => m.accounts ?? []);
    expect(accounts.map((a) => a.externalId).sort()).toEqual(['1003', MASKED]);
    expect(JSON.stringify(list)).not.toContain(ADDRESS);

    const feed = await t.db.tenant(ws, (tx) => listActivity(tx, { include: ['actor'] }));
    expect(feed.events.map((e) => e.actor)).toEqual([`slack:${MASKED}`]);
    expect(JSON.stringify(feed)).not.toContain(ADDRESS);

    const review = await t.db.tenant(ws, (tx) => listMemberReviewItems(tx, githubMember));
    expect(review.items.map((i) => i.candidateLabel)).toEqual([`slack:${MASKED}`]);
  });

  it('explain_link, list_links, split and undo results mask it once the pair is merged', async () => {
    const [item] = await t.db.tenant(ws, (tx) =>
      tx.select({ id: schema.reviewItems.id }).from(schema.reviewItems),
    );
    const merged = await t.db.tenant(ws, (tx) =>
      resolveReviewItem(tx, { reviewItemId: item?.id as string, decision: 'merge' }),
    );

    const explained = await t.db.tenant(ws, (tx) => explainMember(tx, merged.memberId as string));
    expect(explained.identities.map((i) => i.label).sort()).toEqual([
      'github:1003',
      `slack:${MASKED}`,
    ]);
    expect(explained.links.flatMap((l) => [l.aLabel, l.bLabel]).sort()).toEqual([
      'github:1003',
      `slack:${MASKED}`,
    ]);
    expect(JSON.stringify(explained)).not.toContain(ADDRESS);

    const listed = await t.db.tenant(ws, (tx) =>
      listLinks(tx, { memberId: merged.memberId as string }),
    );
    expect(listed.links.flatMap((l) => [l.aLabel, l.bLabel]).sort()).toEqual([
      'github:1003',
      `slack:${MASKED}`,
    ]);
    expect(JSON.stringify(listed)).not.toContain(ADDRESS);

    const split = await t.db.tenant(ws, (tx) =>
      splitMemberIdentity(tx, slackIdentity, { by, reason: 'not them', allowPinned: true }),
    );
    expect(split.label).toBe(`slack:${MASKED}`);
    // The split removed the link, so this is the no-op undo: it still names both sides.
    const undone = await t.db.tenant(ws, (tx) =>
      unmergeLink(tx, merged.linkId as string, { by, reason: 'two people', allowPinned: true }),
    );
    expect(undone.removed).toBe(false);
    expect([undone.a, undone.b].sort()).toEqual(['github:1003', `slack:${MASKED}`]);

    // The stored id is untouched: the masking is on the way out.
    const [stored] = await t.db.tenant(ws, (tx) =>
      tx
        .select({ externalId: schema.identities.externalId })
        .from(schema.identities)
        .where(eq(schema.identities.id, slackIdentity)),
    );
    expect(stored?.externalId).toBe(RAW);
  });

  /**
   * Erasure retains an email-keyed id in `identities.external_id` by design.
   * Even `get_member` with `fields: ["emails"]` and the review queue with
   * `unmask: "emails"` must withhold that address.
   */
  it("never shows an erased account's address-shaped id, whatever was asked for", async () => {
    const [holder] = await t.db.tenant(ws, (tx) =>
      tx
        .select({ memberId: schema.identities.memberId })
        .from(schema.identities)
        .where(eq(schema.identities.id, slackIdentity)),
    );
    await redactMember(t.db, ws, {
      memberId: holder?.memberId as string,
      reason: 'erasure request',
    });
    const asked = await t.db.tenant(ws, (tx) =>
      getMember(tx, holder?.memberId as string, { fields: ['emails'] }),
    );
    expect(asked.identities.map((i) => i.externalId)).toEqual([MASKED]);
    expect(JSON.stringify(asked)).not.toContain(ADDRESS);

    const [item] = await t.db.tenant(ws, (tx) =>
      tx.select({ status: schema.reviewItems.status }).from(schema.reviewItems),
    );
    const queue = await t.db.tenant(ws, (tx) =>
      loadReviewQueue(tx, { status: item?.status ?? 'accepted', masking: false }),
    );
    expect(queue.items).toHaveLength(1);
    expect(queue.items.flatMap((i) => [i.a.label, i.b.label]).sort()).toEqual([
      'github:1003',
      `slack:${MASKED}`,
    ]);
    expect(JSON.stringify(queue)).not.toContain(ADDRESS);
  });
});
