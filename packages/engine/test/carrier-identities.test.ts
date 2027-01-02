/**
 * A profile correction or a manual activity is held on a carrier
 * identity of its own (`member:<uuid>` on a provenance connection,
 * `manual:<uuid>` on the Manual connection). Those rows stay — they are how a
 * correction is kept apart from source evidence — but they are not linked
 * accounts: not counted, not listed, and not spending the matcher's
 * eight-account headroom.
 */
import { genericConnector } from '@ocmgr/connector-generic';
import { link, schema, type TenantTx } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { getConnectionStats } from '../src/connection-reads.js';
import { addIdentityFragment } from '../src/fragments.js';
import { processInbound, pushSourceData } from '../src/inbound.js';
import {
  createConnection,
  explainMember,
  exportMembers,
  getMember,
  getOrganisation,
  listLinks,
  loadMemberCard,
  matchIdentities,
  prepareConnectionUpdate,
  rebuildKeys,
  rebuildOrganisations,
  refreshKeyCounts,
  searchMembers,
  stats,
  updateConnection,
} from '../src/index.js';
import { listMembers } from '../src/members-list.js';
import { loadReviewQueue, renderReviewHtml } from '../src/review-export.js';
import { previewSegment } from '../src/segment-surface.js';
import { captureAccountCounts } from '../src/segment-transition-details.js';
import { renderSinkSubject } from '../src/sinks-render.js';
import { listConnections } from '../src/unmerge.js';

async function account(
  tx: TenantTx,
  connectionId: string,
  sourceKind: 'slack' | 'github',
  externalId: string,
  ingestRunId: string,
  email?: string,
): Promise<{ id: string; memberId: string }> {
  const [m] = await tx.insert(schema.members).values({}).returning({ id: schema.members.id });
  if (m === undefined) throw new Error('no member row');
  const [i] = await tx
    .insert(schema.identities)
    .values({ connectionId, sourceKind, externalId, memberId: m.id })
    .returning({ id: schema.identities.id });
  if (i === undefined) throw new Error('no identity row');
  if (email !== undefined)
    await tx.insert(schema.observations).values({
      identityId: i.id,
      field: 'email',
      value: email,
      valueNorm: email,
      verified: true,
      observedAt: new Date(),
      ingestRunId,
    });
  return { id: i.id, memberId: m.id };
}

describe.skipIf(databaseUrl() === null)('carrier identities are not linked accounts', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it('reports zero accounts for a member holding only provenance', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx, 'generic');
      await tx
        .update(schema.connections)
        .set({ config: { manual: true } })
        .where(eq(schema.connections.id, connection));
      const run = await seedIngestRun(tx, connection);
      const carrier = await account(tx, connection, 'github', 'manual:only', run);
      expect(await getMember(tx, carrier.memberId)).toMatchObject({
        identityCount: 0,
        identities: [],
        sources: [],
        linkCount: 0,
      });
      expect((await listMembers(tx)).members[0]).toMatchObject({
        identityCount: 0,
        sources: [],
        linkCount: 0,
      });
      const counts = await captureAccountCounts(tx, [carrier.memberId]);
      expect(counts.get(carrier.memberId)).toBe(0);
      expect((await renderSinkSubject(tx, carrier.memberId))?.sources).toEqual([]);

      // Without an account or a current event the join placeholder still has a date.
      const seen = new Date('2024-01-01Z');
      await tx
        .update(schema.identities)
        .set({ lastSeen: seen })
        .where(eq(schema.identities.id, carrier.id));
      const card = await loadMemberCard(tx, carrier.memberId);
      expect(card.noActivity).toBe(true);
      expect(card.member.firstSeen).toBe(seen.toISOString());
      expect(card.event).toEqual({ type: 'join', source: 'self', occurredAt: seen.toISOString() });
      expect(card.member.identities).toEqual([]);
      expect(card.member.moreIdentities).toBeUndefined();
    });
  });

  it('counts a facts-only member as zero accounts on either side of a review', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const [facts] = await tx
        .insert(schema.connections)
        .values({ kind: 'generic', name: 'api:clay' })
        .returning();
      if (!facts) throw new Error('missing provenance connection');
      const carrier = await seedIdentity(tx, facts.id, {
        id: '80000000-0000-4000-8000-000000000000',
      });
      // Review pairs are stored in identity id order.
      for (const id of [
        '10000000-0000-4000-8000-000000000000',
        'f0000000-0000-4000-8000-000000000000',
      ]) {
        await seedIdentity(tx, connection, { id });
        const [a, b] = [id, carrier.id].sort();
        await tx.insert(schema.reviewItems).values({
          aIdentityId: a as string,
          bIdentityId: b as string,
          score: 0.8,
          logit: 1,
          evidence: [],
          breakdown: {},
        });
      }
      const queue = await loadReviewQueue(tx);
      expect(queue.items).toHaveLength(2);
      for (const { a, b, actions } of queue.items) {
        expect((a.identityId === carrier.id ? a : b).memberSize).toBe(0);
        expect(actions.merge).toContain('(0 accounts)');
        expect(actions.merge).toContain('merge into one member of 1:');
      }
      expect(renderReviewHtml(queue)).toContain('· 0 accounts ·');
    });
  });

  it('counts manual activity as provenance without adding a second account', async () => {
    const ws = await seedWorkspace(t.system);
    const first = '2024-01-01T00:00:00.000Z';
    const { memberId } = await t.db.tenant(ws, async (tx) => {
      const person = await seedIdentity(tx, await seedConnection(tx));
      await tx
        .update(schema.identities)
        .set({ firstSeen: new Date('2025-06-01Z') })
        .where(eq(schema.identities.id, person.id));
      return person;
    });
    const receipt = await t.db.tenant(ws, (tx) =>
      pushSourceData(tx, {
        id: 'manual',
        payload: {
          member_id: memberId,
          id: 'talk',
          type: 'talk',
          title: 'Talk',
          occurred_at: first,
        },
      }),
    );
    await processInbound(t.db, ws, receipt.inbound_event_id);
    await t.db.tenant(ws, async (tx) => {
      const card = await loadMemberCard(tx, memberId);
      expect(card.event).toMatchObject({ type: 'talk', occurredAt: first });
      expect(card.member.firstSeen).toBe(first);
      expect((await getMember(tx, memberId)).firstSeen).toBe(card.member.firstSeen);
      expect(card.member.identities.map((chip) => chip.source)).toEqual(['github']);
      expect(card.member.moreIdentities).toBeUndefined();
      const counts = await stats(tx);
      expect(counts.members.multiIdentity).toBe(0);
      expect(counts.identities).toEqual({
        total: 2,
        accounts: 1,
        provenance: 1,
        bySource: { github: 1 },
      });
    });
  });

  it.each([
    ['enrichment', 'enrichment:pdl'],
    ['self', 'manual'],
  ] as const)(
    'still selects members by %s facts, a kind nobody has an account of',
    async (kind, source) => {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const connection = await seedConnection(tx);
        const { memberId } = await seedIdentity(tx, connection);
        const { memberId: other } = await seedIdentity(tx, connection);
        await addIdentityFragment(tx, { memberId, source, field: 'title', value: 'Contributor' });
        const selected = async (op: 'any_of' | 'none_of', value: string[]) =>
          (
            await previewSegment(tx, { filter: { field: 'contact.sources', op, value } })
          ).sample.map((member) => member.memberId);
        expect(await selected('any_of', [kind])).toEqual([memberId]);
        expect(await selected('none_of', [kind])).toEqual([other]);
        expect(await selected('any_of', [kind, 'generic'])).toEqual([memberId]);
        expect((await listMembers(tx, { source: kind })).members.map((m) => m.memberId)).toEqual([
          memberId,
        ]);
        expect((await renderSinkSubject(tx, memberId))?.sources).toEqual(['github']);
      });
    },
  );

  it('distinguishes a generic account from a generic profile fragment of the same source kind', async () => {
    const ws = await seedWorkspace(t.system);
    const { memberId } = await t.db.tenant(ws, async (tx) =>
      seedIdentity(tx, await seedConnection(tx)),
    );
    await t.db.tenant(ws, (tx) =>
      addIdentityFragment(tx, {
        memberId,
        source: 'api:example',
        field: 'title',
        value: 'Contributor',
      }),
    );
    await t.db.tenant(ws, async (tx) => {
      const selected = async (op: 'any_of' | 'none_of') =>
        (await previewSegment(tx, { filter: { field: 'contact.sources', op, value: ['generic'] } }))
          .count;
      // The list, search and a segment saved from either select the same people.
      expect((await searchMembers(tx, { source: 'generic' })).members).toHaveLength(0);
      expect((await listMembers(tx, { source: 'generic' })).total).toBe(0);
      expect((await stats(tx)).members.bySource).toEqual({ github: 1 });
      expect((await previewSegment(tx, { source: 'generic' })).count).toBe(0);
      expect(await selected('any_of')).toBe(0);
      expect(await selected('none_of')).toBe(1);
      expect((await renderSinkSubject(tx, memberId))?.sources).toEqual(['github']);
      await tx.insert(schema.identities).values({
        memberId,
        connectionId: await seedConnection(tx, 'generic'),
        sourceKind: 'generic',
        externalId: 'real-account',
      });
      expect(await selected('any_of')).toBe(1);
      expect(await selected('none_of')).toBe(0);
      expect((await previewSegment(tx, { source: 'generic' })).count).toBe(1);
      expect((await searchMembers(tx, { source: 'generic' })).members).toHaveLength(1);
      expect((await listMembers(tx, { source: 'generic' })).total).toBe(1);
      expect((await stats(tx)).members.bySource).toEqual({ generic: 1, github: 1 });
      expect((await renderSinkSubject(tx, memberId))?.sources).toEqual(['generic', 'github']);
      expect((await stats(tx)).members.multiIdentity).toBe(1);
    });
  });

  it.each([
    { source: 'api:clay', kind: 'generic', connector: 'generic' },
    { source: 'enrichment:pdl', kind: 'enrichment', connector: 'enrichment' },
  ] as const)('keeps a $source fact off a source with the same name', async (c) => {
    const ws = await seedWorkspace(t.system);
    const { configured, memberId } = await t.db.tenant(ws, async (tx) => {
      const slack = await seedConnection(tx, 'slack');
      const [row] = await tx
        .insert(schema.connections)
        .values({ kind: c.kind, name: c.source, config: { connector: c.connector } })
        .returning({ id: schema.connections.id });
      const run = await seedIngestRun(tx, slack);
      const { memberId } = await account(tx, slack, 'slack', 'U-ADA', run);
      return { configured: row?.id as string, memberId };
    });
    const add = (field: 'title' | 'company', value: string) =>
      t.db.tenant(ws, (tx) =>
        addIdentityFragment(tx, { memberId, source: c.source, field, value }),
      );
    const first = await add('title', 'Engineer');
    expect(first.connectionId).not.toBe(configured);
    expect((await add('title', 'Engineer')).observationsWritten).toBe(0);
    // The next fact finds the row that the first one made.
    expect(await add('company', 'Acme')).toMatchObject({
      connectionId: first.connectionId,
      identityId: first.identityId,
      linked: false,
    });
    await t.db.tenant(ws, async (tx) => {
      expect(await getMember(tx, memberId)).toMatchObject({
        identityCount: 1,
        sources: ['slack'],
      });
      expect((await listMembers(tx)).members[0]).toMatchObject({
        identityCount: 1,
        sources: ['slack'],
      });
    });
  });

  it('counts an account as linked only when its member has an account elsewhere', async () => {
    const ws = await seedWorkspace(t.system);
    const { slack, github, memberId } = await t.db.tenant(ws, async (tx) => {
      const slack = await seedConnection(tx, 'slack');
      const github = await seedConnection(tx, 'github');
      const run = await seedIngestRun(tx, slack);
      const { memberId } = await account(tx, slack, 'slack', 'U-ADA', run);
      return { slack, github, memberId };
    });
    const sourceStats = (id = slack) =>
      t.db.tenant(ws, (tx) => getConnectionStats(tx, { id }, () => ({ direction: 'source' })));
    const noAccounts = { accounts: 0, linked: { accounts: 0, share: null } };
    for (const source of ['manual', 'api:clay', 'enrichment:pdl']) {
      const { connectionId } = await t.db.tenant(ws, (tx) =>
        addIdentityFragment(tx, { memberId, source, field: 'title', value: 'Engineer' }),
      );
      expect(await sourceStats(connectionId)).toMatchObject(noAccounts);
    }
    const manual = await t.db.tenant(ws, async (tx) => {
      const manual = await seedConnection(tx, 'generic');
      await tx
        .update(schema.connections)
        .set({ config: { connector: 'generic', manual: true } })
        .where(eq(schema.connections.id, manual));
      await tx.insert(schema.identities).values({
        connectionId: manual,
        sourceKind: 'generic',
        externalId: `manual:${memberId}`,
        memberId,
      });
      return manual;
    });
    expect(await sourceStats(manual)).toMatchObject(noAccounts);
    // The source list and page header agree with those figures.
    const listed = await t.db.tenant(ws, (tx) => listConnections(tx));
    expect(listed.find((row) => row.id === manual)).toMatchObject({
      identityCount: 0,
      matching: { share: null },
    });
    expect(listed.find((row) => row.id === slack)?.identityCount).toBe(1);
    expect((await sourceStats()).linked).toEqual({ accounts: 0, share: 0 });
    await t.db.tenant(ws, async (tx) => {
      await tx.insert(schema.identities).values({
        connectionId: github,
        sourceKind: 'github',
        externalId: 'ada',
        memberId,
      });
    });
    expect((await sourceStats()).linked).toEqual({ accounts: 1, share: 1 });
  });

  it.each(['manual', 'api:clay', 'enrichment:pdl'])(
    'refuses settings on the connection that holds %s facts',
    async (source) => {
      const ws = await seedWorkspace(t.system);
      const { memberId, connectionId } = await t.db.tenant(ws, async (tx) => {
        const slack = await seedConnection(tx, 'slack');
        const run = await seedIngestRun(tx, slack);
        const { memberId } = await account(tx, slack, 'slack', 'U-ADA', run);
        return addIdentityFragment(tx, { memberId, source, field: 'title', value: 'Engineer' });
      });
      const input = {
        connectionId,
        config: {},
        replace: true,
        connectorFor: () => genericConnector,
      };
      // The CLI, REST and MCP prepare first.
      await expect(prepareConnectionUpdate((fn) => t.db.tenant(ws, fn), input)).rejects.toThrow(
        'holds facts added to members',
      );
      await t.db.tenant(ws, async (tx) => {
        await expect(updateConnection(tx, input)).rejects.toThrow('holds facts added to members');
        expect(await getMember(tx, memberId)).toMatchObject({
          identityCount: 1,
          sources: ['slack'],
        });
      });
    },
  );

  it('a correction and a manual activity leave counts, sources and the anchor alone', async () => {
    const ws = await seedWorkspace(t.system);
    const { memberId, manual } = await t.db.tenant(ws, async (tx) => {
      const slack = await seedConnection(tx, 'slack');
      const github = await seedConnection(tx, 'github');
      const run = await seedIngestRun(tx, slack);
      const a = await account(tx, slack, 'slack', 'U-ADA', run, 'ada@carrier.example');
      const b = await account(tx, github, 'github', 'ada', run);
      await link(tx, b.id, a.id, {
        confidence: 1,
        method: 'manual',
        createdBy: { type: 'user' },
        pinned: true,
      });
      const manual = await createConnection(
        tx,
        { kind: 'generic', name: 'Manual', config: { manual: true } },
        genericConnector,
      );
      // Whichever member survived the link (a tie on creation time is broken by id).
      const [survivor] = await tx
        .select({ memberId: schema.identities.memberId })
        .from(schema.identities)
        .where(eq(schema.identities.id, a.id));
      return { memberId: survivor?.memberId as string, manual: manual.id };
    });
    await t.db.tenant(ws, (tx) =>
      addIdentityFragment(tx, {
        memberId,
        source: 'manual',
        field: 'title',
        value: 'Principal Backend Engineer',
      }),
    );
    const receipt = await t.db.tenant(ws, (tx) =>
      pushSourceData(tx, {
        id: manual,
        payload: {
          member_id: memberId,
          id: 'talk-1',
          type: 'talk',
          title: 'Meetup talk',
          occurred_at: new Date().toISOString(),
        },
      }),
    );
    await processInbound(t.db, ws, receipt.inbound_event_id);

    await t.db.tenant(ws, async (tx) => {
      // Both carriers retain their storage links.
      const rows = await tx
        .select({ externalId: schema.identities.externalId })
        .from(schema.identities)
        .where(eq(schema.identities.memberId, memberId));
      expect(rows.map((r) => r.externalId.split(':')[0]).sort()).toEqual([
        'U-ADA',
        'ada',
        'manual',
        'member',
      ]);

      const member = await getMember(tx, memberId);
      expect(member.identityCount).toBe(2);
      expect(member.sources).toEqual(['github', 'slack']);
      expect(member.identities).toHaveLength(2);
      expect(member.linkCount).toBe(1);
      expect((await explainMember(tx, memberId)).links).toHaveLength(1);
      const card = (await loadMemberCard(tx, memberId)).member;
      expect(card.identities.map((chip) => chip.source)).toEqual(['github', 'slack']);
      expect(card.moreIdentities).toBeUndefined();
      const [exported] = await exportMembers(tx, { memberIds: [memberId] });
      expect(exported?.identities.map((row) => row.source).sort()).toEqual(['github', 'slack']);
      const totals = await stats(tx);
      // Manual is a source with activity of its own; the correction's row is not.
      expect(totals.connections).toBe(3);
      expect(totals.links.open).toBe(1);
      expect(totals.members.bySource).toEqual({ github: 1, slack: 1 });
      expect(totals.members.community).toBe(1);
      expect(totals.identities).toEqual({
        total: 4,
        bySource: { github: 1, slack: 1 },
        provenance: 2,
        accounts: 2,
      });
      expect(totals.members.multiIdentity).toBe(1);
      expect(await renderSinkSubject(tx, memberId)).toMatchObject({
        sources: ['github', 'slack'],
        activity_90d: 1,
      });
      const audit = await tx.select().from(schema.auditEvents);
      expect(audit.filter((row) => row.action === 'member.merged')).toHaveLength(1);
      expect(audit.filter((row) => row.action === 'link.added')).toHaveLength(1);
      expect(audit.find((row) => row.action === 'profile.corrected')).toMatchObject({
        subjects: { memberId, field: 'title' },
      });
      expect(
        await addIdentityFragment(tx, {
          memberId,
          source: 'manual',
          field: 'title',
          value: 'Staff Engineer',
        }),
      ).toMatchObject({ previousValue: 'Principal Backend Engineer' });

      expect((await listLinks(tx, { memberId })).total).toBe(1);
      expect(member.identities.slice(0, 2).every((i) => i.carrier === undefined)).toBe(true);

      const search = await searchMembers(tx, {});
      expect(search.members.find((m) => m.memberId === memberId)).toMatchObject({
        identityCount: 2,
        linkCount: 1,
        sources: ['github', 'slack'],
      });
      const list = await listMembers(tx, { include: ['accounts'] });
      expect(list.members.find((m) => m.memberId === memberId)?.accounts).toHaveLength(2);
      expect(list.members.find((m) => m.memberId === memberId)).toMatchObject({
        identityCount: 2,
        linkCount: 1,
        sources: ['github', 'slack'],
      });

      await rebuildOrganisations(tx);
      expect((await getOrganisation(tx, 'domain:carrier.example')).sources).toEqual({
        github: 1,
        slack: 1,
      });
      expect(
        (await getOrganisation(tx, 'domain:carrier.example', { team: false })).sources,
      ).toEqual({ github: 1, slack: 1 });
      const s = await stats(tx);
      expect(s.identities.total).toBe(4);
      expect(s.identities.accounts).toBe(2);
    });
  });

  it.each(['all', 'scoped'] as const)(
    'a carrier does not spend the account cap (%s match)',
    async (scope) => {
      const ws = await seedWorkspace(t.system);
      const { memberId, incoming, anchorId } = await t.db.tenant(ws, async (tx) => {
        const slack = await seedConnection(tx, 'slack');
        const github = await seedConnection(tx, 'github');
        const run = await seedIngestRun(tx, slack);
        // Seven accounts: one more makes eight, which the cap allows.
        const anchor = await account(tx, slack, 'slack', 'U-0', run, 'grace@acme.io');
        for (let n = 1; n < 7; n++) {
          const other = await account(tx, slack, 'slack', `U-${n}`, run);
          await link(tx, other.id, anchor.id, {
            confidence: 1,
            method: 'manual',
            createdBy: { type: 'user' },
            pinned: true,
          });
        }
        const incoming = await account(tx, github, 'github', 'grace', run, 'grace@acme.io');
        return { memberId: anchor.memberId, incoming: incoming.id, anchorId: anchor.id };
      });
      await t.db.tenant(ws, (tx) =>
        addIdentityFragment(tx, { memberId, source: 'manual', field: 'title', value: 'Staff' }),
      );
      await t.db.tenant(ws, async (tx) => {
        await rebuildKeys(tx, 'all');
        await refreshKeyCounts(tx);
      });
      const report = await t.db.tenant(ws, (tx) =>
        matchIdentities(tx, scope === 'all' ? 'all' : [incoming]),
      );
      expect(report.links.total).toBe(1);
      expect(report.links.forcedToReview).toBe(0);
      await t.db.tenant(ws, async (tx) => {
        const rows = await tx
          .select({ id: schema.identities.id, memberId: schema.identities.memberId })
          .from(schema.identities);
        const memberOf = (id: string) => rows.find((row) => row.id === id)?.memberId;
        // One person: the incoming account joined the seven (whichever member id survived).
        expect(memberOf(incoming)).toBe(memberOf(anchorId));
        // Provenance stays linked in storage but is hidden from the account list.
        expect(rows.filter((row) => row.memberId === memberOf(anchorId))).toHaveLength(9);
        const member = await getMember(tx, memberOf(anchorId) as string);
        expect(member.identityCount).toBe(8);
        expect(member.identities).toHaveLength(8);
      });
    },
  );
});
