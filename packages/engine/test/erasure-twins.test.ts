/**
 * An erased person's account can also sit on another live member (ADR 0016).
 *
 * A second connection of the same kind (or to the same forum) can read the
 * same external id without the matcher joining it to the erased member.
 * The tombstone drops later pages for that id, and erasure redacts the twin
 * where it sits — its observations, activity payloads and blocking keys.
 * The live member's labels and notes follow the write-time rule with that
 * account counted as one of the person's. The live member keeps its own
 * accounts, labels and id, and its golden record is rebuilt without the twin.
 */
import { randomBytes } from 'node:crypto';
import type { Connector, ObservationField, SegmentCondition } from '@ocmgr/core';
import { rebuildMemberCache, SKEW_MS, schema, type TenantTx } from '@ocmgr/db';
import { setEventsIncludePersonalData } from '@ocmgr/events';
import { createPieceConnector, pieceMapping } from '@ocmgr/pieces-host';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { runQuery } from '../src/analytics.js';
import { createConnection } from '../src/connections.js';
import { keyHash } from '../src/enrichment-state.js';
import { erasedGuard } from '../src/erasedGuard.js';
import { MemberErasedError } from '../src/errors.js';
import { addIdentityFragments } from '../src/fragments.js';
import { ingest } from '../src/ingest.js';
import { runShadowJudgments, type ShadowPair } from '../src/judgment.js';
import { rebuildKeys } from '../src/keys.js';
import { tagMember } from '../src/labels.js';
import { listMembers } from '../src/members-list.js';
import { mergeMembers } from '../src/merge-members.js';
import { addNote } from '../src/notes.js';
import { personalOrganisationReferences } from '../src/organisation-privacy.js';
import { sendableOrganisation } from '../src/organisation-send.js';
import {
  getOrganisation,
  listOrganisations,
  organisationsForMember,
  rebuildOrganisations,
} from '../src/organisations.js';
import { recomputeProfiles } from '../src/profiles.js';
import { communityPulse } from '../src/pulse.js';
import { listActivity, searchMemberIds, searchMembers } from '../src/query.js';
import { redactMember } from '../src/redact.js';
import { reviewMergePreview } from '../src/review-preview.js';
import {
  createRoutingRule,
  deliver,
  evaluateActivity,
  refreshDeliveriesForMember,
  routingCandidate,
  skipDelivery,
} from '../src/routing/index.js';
import { segmentPredicate } from '../src/segment-filter.js';
import { rewriteEventId } from '../src/sinks/member-copies.js';
import { createSink, sweepSinkEvents, updateSink } from '../src/sinks.js';
import {
  activityOrganisationIds,
  renderOrganisationSubjects,
  renderSinkSubject,
} from '../src/sinks-render.js';
import { exportMembers, membersToCsv, stats } from '../src/stats.js';
import { unmergeLink } from '../src/unmerge.js';
import { halfErased } from './helpers/erasure.js';

const by = { type: 'user' as const, id: 'tester' };
type Kind = (typeof schema.SOURCE_KINDS)[number];

async function configured(tx: TenantTx, kind: Kind, config: Record<string, unknown> = {}) {
  const id = await seedConnection(tx, kind);
  await tx
    .update(schema.connections)
    .set({ config: { connector: kind, ...config } })
    .where(eq(schema.connections.id, id));
  return id;
}

/** One page from `connectionId` about `externalId`; returns the ingest result. */
async function push(
  tx: TenantTx,
  connectionId: string,
  source: Kind,
  externalId: string,
  fields: Partial<Record<ObservationField, string>>,
  activities = 0,
) {
  const ingestRunId = await seedIngestRun(tx, connectionId);
  const observedAt = new Date().toISOString();
  return ingest(tx, {
    connectionId,
    ingestRunId,
    fragments: Object.entries(fields).map(([field, value]) => ({
      source: source as never,
      connectionId,
      ingestRunId,
      externalId,
      field: field as ObservationField,
      value: value as string,
      verified: field === 'email' || field === 'github_org',
      observedAt,
    })),
    activities: Array.from({ length: activities }, (_, i) => ({
      source: source as never,
      connectionId,
      ingestRunId,
      externalId: `${externalId}-act-${i}-${Math.random()}`,
      identityExternalId: externalId,
      type: 'comment',
      occurredAt: observedAt,
      payload: { title: `a title by ${fields.name ?? externalId}` },
    })),
  });
}

async function identityOn(tx: TenantTx, connectionId: string, externalId: string) {
  const [row] = await tx
    .select({ id: schema.identities.id, memberId: schema.identities.memberId })
    .from(schema.identities)
    .where(
      and(
        eq(schema.identities.connectionId, connectionId),
        eq(schema.identities.externalId, externalId),
      ),
    );
  if (!row) throw new Error(`no identity ${externalId} on ${connectionId}`);
  return row;
}

async function liveValues(tx: TenantTx, identityId: string) {
  return (
    await tx
      .select({ value: schema.observations.value })
      .from(schema.observations)
      .where(eq(schema.observations.identityId, identityId))
  )
    .map((r) => r.value)
    .filter((v) => v !== null);
}

async function keyCount(tx: TenantTx, identityId: string) {
  return (
    await tx
      .select({ id: schema.identityKeys.identityId })
      .from(schema.identityKeys)
      .where(eq(schema.identityKeys.identityId, identityId))
  ).length;
}

async function tagsOf(tx: TenantTx, memberId: string) {
  return (
    await tx
      .select({ name: schema.tags.name })
      .from(schema.memberTags)
      .innerJoin(schema.tags, eq(schema.tags.id, schema.memberTags.tagId))
      .where(eq(schema.memberTags.memberId, memberId))
  )
    .map((r) => r.name)
    .sort();
}

describe.skipIf(databaseUrl() === null)('erasure of an erased person’s twin account', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `twins:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  /**
   * Cross the attribution margin on BOTH clocks before the next phase. Tags
   * and notes use Postgres's clock; merges and erasures use the app's. A fixed
   * 150 ms sleep leaves only 50 ms beyond SKEW_MS, so even permitted clock skew
   * can put an "early" row inside the twin's window. Wait for both clocks to
   * clear the later reading plus the attribution margin.
   */
  async function tick() {
    const clocks = async () => {
      const { rows } = await t.pool.query<{ at: Date }>('select clock_timestamp() as at');
      const row = rows[0];
      if (!row) throw new Error('database clock returned no row');
      return [Date.now(), row.at.getTime()];
    };
    const boundary = Math.max(...(await clocks())) + SKEW_MS;
    await vi.waitFor(async () => expect(Math.min(...(await clocks()))).toBeGreaterThan(boundary), {
      interval: 25,
      timeout: 10_000,
    });
  }

  /**
   * Ada's GitHub account `X` read by two GitHub connections: on the first it
   * is member A; on the second it was ingested as T and merged into Bea's
   * member B, which also holds Bea's Slack account. A Discord account with
   * the same id `X` is another namespace and somebody else.
   */
  async function globalScenario(personal = false) {
    const ws = await seedWorkspace(t.system);
    const f = await t.db.tenant(ws, async (tx) => {
      if (personal) await setEventsIncludePersonalData(tx, true);
      const first = await configured(tx, 'github');
      const second = await configured(tx, 'github', { org: 'acme' });
      const slack = await configured(tx, 'slack');
      const discord = await configured(tx, 'discord');
      const ada = { name: 'Ada Lovelace', email: 'ada@example.com', handle: 'ada' };
      await push(tx, first, 'github', 'X', ada, 1);
      // The second connection read a second, verified address for the same account.
      await push(
        tx,
        second,
        'github',
        'X',
        { ...ada, email: 'ada@work.example', github_org: 'acme' },
        1,
      );
      await push(tx, slack, 'slack', 'U1', { name: 'Bea Bystander', email: 'bea@example.com' }, 3);
      await push(tx, discord, 'discord', 'X', { name: 'Dee Discord', email: 'dee@example.com' });
      const a = await identityOn(tx, first, 'X');
      const twin = await identityOn(tx, second, 'X');
      const bea = await identityOn(tx, slack, 'U1');
      const dee = await identityOn(tx, discord, 'X');
      await tagMember(tx, { memberId: bea.memberId, tag: 'early', actor: by });
      await addNote(
        tx,
        { targetType: 'member', targetId: bea.memberId, body: 'early note', requestId: 'n1' },
        by,
      );
      return { first, second, a, twin, bea, dee };
    });
    await tick();
    const merged = await t.db.tenant(ws, (tx) =>
      mergeMembers(tx, {
        memberId: f.twin.memberId,
        otherMemberId: f.bea.memberId,
        reason: 'the same person, says the matcher',
        actor: by,
      }),
    );
    expect(merged.memberId).toBe(f.bea.memberId);
    await tick();
    await t.db.tenant(ws, async (tx) => {
      await tagMember(tx, { memberId: f.bea.memberId, tag: 'late', actor: by });
      await addNote(
        tx,
        { targetType: 'member', targetId: f.bea.memberId, body: 'late note', requestId: 'n2' },
        by,
      );
      await rebuildKeys(tx, 'all');
      await recomputeProfiles(tx, 'all');
      await rebuildOrganisations(tx, 'all');
      expect((await organisationsForMember(tx, f.bea.memberId)).map((o) => o.key)).toContain(
        'github:acme',
      );
      expect(await keyCount(tx, f.twin.id)).toBeGreaterThan(0);
    });
    return { ws, ...f, b: f.bea.memberId };
  }

  it('excludes erased contributions on a live holder from search and export selection', async () => {
    const ws = await seedWorkspace(t.system);
    const f = await t.db.tenant(ws, async (tx) => {
      const first = await configured(tx, 'github');
      const second = await configured(tx, 'github');
      const erased = await seedIdentity(tx, first, { externalId: 'erased', activity: 2 });
      const twin = await seedIdentity(tx, second, { externalId: 'erased', activity: 2 });
      const own = await seedIdentity(tx, second, { externalId: 'holder' });
      await tx
        .update(schema.identities)
        .set({ memberId: own.memberId })
        .where(eq(schema.identities.id, twin.id));
      await recomputeProfiles(tx, 'all');
      return { erased, twin, own, second };
    });
    const since = '2020-01-01T00:00:00.000Z';
    await t.db.tenant(ws, async (tx) => {
      expect((await listMembers(tx, { contributedSince: since })).total).toBe(2);
    });
    await redactMember(t.db, ws, { memberId: f.erased.memberId, reason: 'review regression' });
    await t.db.tenant(ws, async (tx) => {
      expect((await listMembers(tx)).members.map((m) => m.memberId)).toContain(f.own.memberId);
      expect((await listActivity(tx, { initiatedByMember: true, since })).events).toEqual([]);
      expect.soft((await listMembers(tx, { contributedSince: since })).members).toEqual([]);
      expect.soft(await searchMemberIds(tx, { contributedSince: since })).toEqual([]);
      // The holder can still qualify through its own surviving contributions, once each.
      await tx.insert(schema.activityEvents).values(
        [1, 2].map((n) => ({
          connectionId: f.second,
          identityId: f.own.id,
          externalId: `surviving-${n}`,
          type: 'reply',
          occurredAt: sql`now()`,
        })),
      );
      expect(
        (await listMembers(tx, { contributedSince: since })).members.map((m) => m.memberId),
      ).toEqual([f.own.memberId]);
      expect(await searchMemberIds(tx, { contributedSince: since })).toEqual([f.own.memberId]);
    });
  });

  it('does not evaluate erased twin activity retained under a live holder for routing', async () => {
    const f = await globalScenario();
    const [activity] = await t.db.tenant(f.ws, (tx) =>
      tx
        .select({ id: schema.activityEvents.id })
        .from(schema.activityEvents)
        .where(eq(schema.activityEvents.identityId, f.twin.id)),
    );
    if (!activity) throw new Error('missing twin activity');
    expect(await t.db.tenant(f.ws, (tx) => routingCandidate(tx, activity.id))).toBeDefined();
    await redactMember(t.db, f.ws, { memberId: f.a.memberId, reason: 'erasure' });
    expect(await t.db.tenant(f.ws, (tx) => routingCandidate(tx, activity.id))).toBeUndefined();
    const firstOwnActivity = await t.db.tenant(f.ws, async (tx) => {
      await push(tx, f.second, 'github', 'BeaOwn', { name: 'Bea Bystander' }, 1);
      const own = await identityOn(tx, f.second, 'BeaOwn');
      await mergeMembers(tx, {
        memberId: own.memberId,
        otherMemberId: f.b,
        actor: by,
        reason: 'own account',
      });
      const [fresh] = await tx
        .select({ id: schema.activityEvents.id })
        .from(schema.activityEvents)
        .where(eq(schema.activityEvents.identityId, own.id));
      if (!fresh) throw new Error('missing own activity');
      return routingCandidate(tx, fresh.id);
    });
    expect(firstOwnActivity?.firstOnSource).toBe(true);
  });

  it.each(['deliver', 'skip', 'relabel'] as const)(
    'does not %s an erased twin activity as its surviving holder',
    async (action) => {
      const f = await globalScenario();
      const { deliveryId, destination } = await t.db.tenant(f.ws, async (tx) => {
        const destination = await seedConnection(tx, 'slack');
        await createRoutingRule(tx, {
          name: 'Twin activity',
          source: 'github',
          destinationConnectionId: destination,
          destinationChannelId: 'C0SUPPORT',
          now: new Date('2020-01-01T00:00:00Z'),
          checkDestination: async () => ({
            connector: 'slack',
            scopes: ['chat:write'],
            hasChatWrite: true,
            hasImWrite: false,
            joinChannels: false,
          }),
        });
        const [activity] = await tx
          .select({ id: schema.activityEvents.id })
          .from(schema.activityEvents)
          .where(eq(schema.activityEvents.identityId, f.twin.id));
        if (!activity) throw new Error('missing twin activity');
        const result = await evaluateActivity(tx, activity.id);
        const id = result.created[0]?.deliveryId;
        if (!id) throw new Error('missing twin delivery');
        return { deliveryId: id, destination };
      });
      const poster = {
        post: vi.fn(async () => ({ channelId: 'C0SUPPORT', ts: '1.0' })),
        update: vi.fn(async () => {}),
      };
      if (action === 'relabel') {
        expect(
          (await deliver(t.db, f.ws, deliveryId, { connectionId: destination, poster })).status,
        ).toBe('sent');
        poster.post.mockClear();
      }
      await redactMember(t.db, f.ws, { memberId: f.a.memberId, reason: 'erasure' });
      const announcements = () =>
        t.db.tenant(f.ws, (tx) =>
          tx
            .select({ id: schema.outboundEvents.id })
            .from(schema.outboundEvents)
            .where(eq(schema.outboundEvents.topic, 'routing.delivered')),
        );
      const before = await announcements();
      if (action === 'deliver')
        await deliver(t.db, f.ws, deliveryId, { connectionId: destination, poster });
      else if (action === 'skip')
        await t.db.tenant(f.ws, (tx) => skipDelivery(tx, deliveryId, 'no credentials'));
      else
        expect(
          await refreshDeliveriesForMember(t.db, f.ws, f.b, { connectionId: destination, poster }),
        ).toEqual({
          edited: 0,
          failed: 0,
        });
      expect(poster.post).not.toHaveBeenCalled();
      expect(poster.update).not.toHaveBeenCalled();
      expect(await announcements()).toEqual(before);
    },
  );

  it('exports only the surviving account and its profile after erasing an email-keyed twin', async () => {
    const ws = await seedWorkspace(t.system);
    const email = 'author@example.test';
    const externalId = `email:${email}`;
    const { original, holder } = await t.db.tenant(ws, async (tx) => {
      const original = await seedIdentity(tx, await configured(tx, 'github'), { externalId });
      const second = await configured(tx, 'github');
      await push(tx, second, 'github', externalId, { email, name: 'Erased author' });
      const twin = await identityOn(tx, second, externalId);
      const slack = await configured(tx, 'slack');
      await push(tx, slack, 'slack', 'U1', { name: 'Bea Bystander' });
      const live = await identityOn(tx, slack, 'U1');
      const holder = await mergeMembers(tx, {
        memberId: live.memberId,
        otherMemberId: twin.memberId,
        reason: 'The holder has a separate Slack account',
      });
      return { original, holder };
    });
    await redactMember(t.db, ws, { memberId: original.memberId, reason: 'Erase the author' });
    const members = await t.db.tenant(ws, (tx) =>
      exportMembers(tx, { memberIds: [holder.memberId] }),
    );
    expect(members).toMatchObject([
      { attrs: { name: 'Bea Bystander' }, identities: [{ source: 'slack', externalId: 'U1' }] },
    ]);
    expect(JSON.stringify(members)).not.toContain(email);
    const csv = membersToCsv(members);
    expect(csv).not.toContain(email);
    expect(csv).toContain(',1,slack:U1');
  });

  it('withholds the dissolved employer of a twin on a surviving holder', async () => {
    const f = await globalScenario(true);
    const organisation = await t.db.tenant(f.ws, (tx) =>
      getOrganisation(tx, 'domain:work.example'),
    );
    const unaffected = await seedWorkspace(t.system);
    const erasure = { memberId: f.a.memberId, reason: 'erasure' };
    await expect(redactMember(halfErased(t.db), f.ws, erasure)).rejects.toThrow('stopped');
    // The surviving holder still has unrelated accounts, but the only
    // observation for this employer was the erased twin's address.
    await t.db.tenant(f.ws, async (tx) => {
      expect((await renderOrganisationSubjects(tx, [organisation.id])).size).toBe(0);
      expect(await activityOrganisationIds(tx, f.b)).toEqual([]);
      expect(await activityOrganisationIds(tx, f.b, 10)).toEqual([]);
      expect(await renderSinkSubject(tx, f.b)).not.toHaveProperty('organisation_name');
      expect((await reviewMergePreview(tx, f.b, [])).member).not.toHaveProperty('organisation');
      await expect(getOrganisation(tx, organisation.id)).rejects.toThrow(
        `no organisation ${organisation.id} in this workspace`,
      );
      const hasEmployer = await segmentPredicate(tx, {
        filter: { field: 'contact.has_organisation', op: 'is', value: true },
      });
      expect(
        (await tx.execute(sql`select m.id from members m where m.id = ${f.b} and ${hasEmployer}`))
          .rows,
      ).toEqual([]);
      await expect(sendableOrganisation(tx, organisation.id)).rejects.toThrow();
      expect(await personalOrganisationReferences(tx, [organisation.id])).toContain(
        organisation.id,
      );
      const page = await listOrganisations(tx, { team: true });
      expect(page.organisations.map((row) => row.id)).not.toContain(organisation.id);
      expect(
        (
          await tx.execute(
            sql`select organisation_id from analytics_private.organisations_pending_erasure`,
          )
        ).rows,
      ).toContainEqual({ organisation_id: organisation.id });
    });
    const analyst = await runQuery(
      t.db,
      f.ws,
      {
        sql: 'select organisation_id, name from analytics.organisations where organisation_id = $1',
        params: { '1': organisation.id },
      },
      { agentPseudonymous: true },
    );
    expect(analyst.rows).toEqual([]);
    await t.db.tenant(unaffected, async (tx) => {
      expect(
        (
          await tx.execute(
            sql`select organisation_id from analytics_private.organisations_pending_erasure`,
          )
        ).rows,
      ).toEqual([]);
    });
    await redactMember(t.db, f.ws, erasure);
    expect(
      await t.db.tenant(
        f.ws,
        async (tx) =>
          (
            await tx.execute(
              sql`select organisation_id from analytics_private.organisations_pending_erasure`,
            )
          ).rows,
      ),
    ).toEqual([]);
    const events = await t.db.tenant(f.ws, (tx) =>
      tx.execute<{ topic: string; payload: Record<string, unknown> }>(sql`
      select topic, payload from outbound_events where payload->>'organisation_id' = ${organisation.id}
    `),
    );
    expect(events.rows.some((row) => row.topic === 'organisation.dissolved')).toBe(true);
    for (const row of events.rows) {
      for (const key of ['domain', 'key', 'name', 'github_login'])
        expect(row.payload).not.toHaveProperty(key);
    }
  });

  it('excludes erased twin activity from stored and community organisation counts', async () => {
    const f = await globalScenario();
    await t.db.tenant(f.ws, async (tx) => {
      const [own] = await tx
        .select()
        .from(schema.identities)
        .where(eq(schema.identities.id, f.bea.id));
      if (!own) throw new Error('missing surviving account');
      await push(tx, own.connectionId, 'slack', 'U1', { email: 'bea@survivor.example' });
      await recomputeProfiles(tx, [f.b]);
    });
    await redactMember(t.db, f.ws, { memberId: f.a.memberId, reason: 'erasure' });
    await t.db.tenant(f.ws, async (tx) => {
      expect((await getOrganisation(tx, 'domain:survivor.example')).activity90d).toBe(3);
      await rebuildOrganisations(tx, 'all');
      const stored = await getOrganisation(tx, 'domain:survivor.example');
      expect(stored.activity90d).toBe(3);
      const community = await getOrganisation(tx, 'domain:survivor.example', { team: false });
      expect(community.activity90d).toBe(3);
      const filtered = await listOrganisations(tx, { team: false, query: 'survivor.example' });
      expect(filtered.organisations).toHaveLength(1);
      expect(filtered.organisations[0]?.activity90d).toBe(3);
    });
  });

  it('excludes erased twin activity from segment counts and first/last activity dates', async () => {
    const f = await globalScenario();
    await redactMember(t.db, f.ws, { memberId: f.a.memberId, reason: 'erasure' });
    await t.db.tenant(f.ws, async (tx) => {
      const filters: SegmentCondition[] = [
        { field: 'activity.count', op: 'gte', value: 1, where: { source: 'github' } },
        { field: 'activity.count', op: 'gte', value: 4, where: { types: ['comment'] } },
        { field: 'activity.first_at', op: 'is_not_empty', where: { source: 'github' } },
        { field: 'activity.last_at', op: 'is_not_empty', where: { source: 'github' } },
      ];
      for (const filter of filters) {
        const predicate = await segmentPredicate(tx, { filter });
        const result = await tx.execute(
          sql`select m.id from members m where m.id = ${f.b} and ${predicate}`,
        );
        expect(result.rows, filter.field).toEqual([]);
      }
      const live = await segmentPredicate(tx, {
        filter: {
          field: 'activity.count',
          op: 'gte',
          value: 3,
          where: { source: 'slack' },
        },
      });
      expect(
        (await tx.execute(sql`select m.id from members m where m.id = ${f.b} and ${live}`)).rows,
      ).toHaveLength(1);
    });
  });

  it('redacts the twin on the live member, keeps that member and its own account, and drops the twin’s later page', async () => {
    const f = await globalScenario();
    // A provider's cached answers, looked up by the twin's address and by Bea's.
    const cached = (value: string) => ({
      provider: 'pdl',
      keyKind: 'email',
      keyHash: keyHash({ kind: 'email', value }),
      result: { fragments: [] },
      fetchedAt: new Date(),
    });
    await t.db.tenant(f.ws, (tx) =>
      tx
        .insert(schema.enrichmentCache)
        .values([cached('ada@work.example'), cached('bea@example.com')]),
    );
    const result = await redactMember(t.db, f.ws, { memberId: f.a.memberId, reason: 'erasure' });
    expect(result.identities).toBe(1);
    expect(result.twins).toEqual([{ identityId: f.twin.id, memberId: f.b }]);
    await t.db.tenant(f.ws, async (tx) => {
      // The cached answer about the twin's address goes; Bea's stays.
      expect(
        (
          await tx.select({ keyHash: schema.enrichmentCache.keyHash }).from(schema.enrichmentCache)
        ).map((r) => r.keyHash),
      ).toEqual([keyHash({ kind: 'email', value: 'bea@example.com' })]);
      // The twin: no value, no payload, no blocking key, and still on B.
      expect(await liveValues(tx, f.twin.id)).toEqual([]);
      const payloads = await tx
        .select({ payload: schema.activityEvents.payload })
        .from(schema.activityEvents)
        .where(eq(schema.activityEvents.identityId, f.twin.id));
      expect(payloads.length).toBe(1);
      expect(payloads.every((p) => p.payload === null)).toBe(true);
      expect(await keyCount(tx, f.twin.id)).toBe(0);
      const [twinNow] = await tx
        .select({ memberId: schema.identities.memberId })
        .from(schema.identities)
        .where(eq(schema.identities.id, f.twin.id));
      expect(twinNow?.memberId).toBe(f.b);
      // B lives on, with its own account's values and keys.
      expect((await liveValues(tx, f.bea.id)).sort()).toEqual(
        ['Bea Bystander', 'bea@example.com'].sort(),
      );
      expect(await keyCount(tx, f.bea.id)).toBeGreaterThan(0);
      const [member] = await tx
        .select({ status: schema.members.status })
        .from(schema.members)
        .where(eq(schema.members.id, f.b));
      expect(member?.status).toBe('active');
      await tagMember(tx, { memberId: f.b, tag: 'after', actor: by });
      // Its golden record is rebuilt without the twin.
      const [profile] = await tx
        .select({ attrs: schema.memberProfiles.attrs })
        .from(schema.memberProfiles)
        .where(eq(schema.memberProfiles.memberId, f.b));
      const attrs = JSON.stringify(profile?.attrs ?? {});
      expect(attrs).toContain('Bea Bystander');
      expect(attrs).not.toContain('Lovelace');
      expect(attrs).not.toContain('ada@example.com');
      // Labels and notes by the write-time rule: written before B held the
      // twin they are Bea's; written while it did, they are a copy of Ada.
      expect(await tagsOf(tx, f.b)).toEqual(['after', 'early']);
      const notes = await tx
        .select({ body: schema.notes.body, redactedAt: schema.notes.redactedAt })
        .from(schema.notes)
        .where(eq(schema.notes.memberId, f.b));
      expect(notes.map((n) => n.body).sort()).toEqual(['early note', null]);
      // The GitHub org membership the twin restated goes with it.
      expect((await organisationsForMember(tx, f.b)).map((o) => o.key)).not.toContain(
        'github:acme',
      );
      // Another namespace's `X` is somebody else.
      expect((await liveValues(tx, f.dee.id)).sort()).toEqual(
        ['Dee Discord', 'dee@example.com'].sort(),
      );
      expect(await keyCount(tx, f.dee.id)).toBeGreaterThan(0);

      // The audit row names the twin by id, and carries no value.
      const [audit] = await tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'member.redacted'));
      expect(audit?.subjects).toEqual({
        memberId: f.a.memberId,
        identityIds: [f.a.id],
        twinIdentityIds: [f.twin.id],
        twinMemberIds: [f.b],
      });
      expect((audit?.after as { twins?: unknown } | undefined)?.twins).toEqual([
        { identityId: f.twin.id, memberId: f.b },
      ]);
      const row = JSON.stringify(audit);
      for (const value of ['Ada', 'Lovelace', 'ada@', 'Bea', 'early', 'late'])
        expect(row).not.toContain(value);
      // The event names every account whose values went, by id.
      const [event] = await tx
        .select({ payload: schema.outboundEvents.payload })
        .from(schema.outboundEvents)
        .where(eq(schema.outboundEvents.topic, 'member.redacted'));
      expect(event?.payload).toMatchObject({
        member_id: f.a.memberId,
        identity_ids: [f.a.id, f.twin.id],
      });

      // The twin's next page is dropped, exactly as the erased member's own.
      expect(
        await push(tx, f.second, 'github', 'X', { name: 'Ada again', email: 'ada@example.com' }),
      ).toMatchObject({ erasedDropped: 2, identitiesCreated: 0, observations: 0 });
      expect(await liveValues(tx, f.twin.id)).toEqual([]);
    });
  });

  it('is idempotent: erasing again redacts nothing new, and an account already erased with its own member is no twin', async () => {
    const f = await globalScenario();
    await redactMember(t.db, f.ws, { memberId: f.a.memberId, reason: 'erasure' });
    const again = await redactMember(t.db, f.ws, { memberId: f.a.memberId, reason: 'again' });
    expect(again.twins).toEqual([{ identityId: f.twin.id, memberId: f.b }]);
    expect(again).toMatchObject({ observations: 0, activityEvents: 0, blockingKeys: 0 });
    await t.db.tenant(f.ws, async (tx) => {
      expect(await liveValues(tx, f.bea.id)).toHaveLength(2);
      expect(await tagsOf(tx, f.b)).toEqual(['early']);
    });

    // B erased first: its copy of `X` went with it, and erasing A finds no twin.
    const g = await globalScenario();
    const first = await redactMember(t.db, g.ws, { memberId: g.b, reason: 'B first' });
    expect(first.twins).toEqual([{ identityId: g.a.id, memberId: g.a.memberId }]);
    const later = await redactMember(t.db, g.ws, { memberId: g.a.memberId, reason: 'A later' });
    expect(later.twins).toEqual([]);
    expect(later.observations).toBe(0);
  });

  /**
   * The window a twin opens on its holder closes at the erasure that erased it.
   * The valueless twin stays on the holder (erasure moves no account), so a
   * re-run that windowed the holder again would erase every label a person put
   * on it since — about the live member, not about the erased person.
   */
  it('closes the twin’s window on its holder at the first erasure: a re-run keeps later labels', async () => {
    const f = await globalScenario();
    // A third GitHub connection read the same account onto a member of its
    // own, which holds Cy's Slack account as well (so it is not tombstoned).
    const third = await t.db.tenant(f.ws, async (tx) => {
      const connection = await configured(tx, 'github', { org: 'other' });
      const slack = await configured(tx, 'slack');
      await push(tx, connection, 'github', 'X', { name: 'Ada Lovelace', handle: 'ada' });
      await push(tx, slack, 'slack', 'U3', { name: 'Cy Bystander' }, 2);
      const twin = await identityOn(tx, connection, 'X');
      const cy = await identityOn(tx, slack, 'U3');
      const merged = await mergeMembers(tx, {
        memberId: twin.memberId,
        otherMemberId: cy.memberId,
        reason: 'the same person, says the matcher',
        actor: by,
      });
      return { ...twin, memberId: merged.memberId };
    });
    const first = await redactMember(t.db, f.ws, { memberId: f.a.memberId, reason: 'erasure' });
    expect(first.twins.map((tw) => tw.memberId).sort()).toEqual([f.b, third.memberId].sort());
    await tick();
    await t.db.tenant(f.ws, async (tx) => {
      await tagMember(tx, { memberId: f.b, tag: 'since', actor: by });
      await addNote(
        tx,
        { targetType: 'member', targetId: f.b, body: 'since note', requestId: 'n3' },
        by,
      );
      await tagMember(tx, { memberId: third.memberId, tag: 'since', actor: by });
    });
    const again = await redactMember(t.db, f.ws, { memberId: f.a.memberId, reason: 'again' });
    expect(again).toMatchObject({ observations: 0, activityEvents: 0, blockingKeys: 0, tags: 0 });
    await t.db.tenant(f.ws, async (tx) => {
      expect(await tagsOf(tx, f.b)).toEqual(['early', 'since']);
      expect(await tagsOf(tx, third.memberId)).toEqual(['since']);
      const notes = await tx
        .select({ body: schema.notes.body })
        .from(schema.notes)
        .where(eq(schema.notes.memberId, f.b));
      expect(notes.map((n) => n.body).sort()).toEqual(['early note', 'since note', null].sort());
    });
  });

  /**
   * A provider's answer stored on the holder while it held the twin may have
   * been looked up by the twin's address: the enrichment waterfall asks with
   * the member's first strong key, and the twin's verified email was one. That
   * answer is a provider's copy of the erased person, so it is attributed by
   * the same write-time rule as the holder's labels: written while the holder
   * held the twin it goes, written before it stays.
   */
  it('redacts enrichment the holder received while it held the twin, and keeps earlier enrichment', async () => {
    const ws = await seedWorkspace(t.system);
    const f = await t.db.tenant(ws, async (tx) => {
      const first = await configured(tx, 'github');
      const second = await configured(tx, 'github');
      const slack = await configured(tx, 'slack');
      await push(tx, first, 'github', 'X', { name: 'Ada Lovelace', email: 'ada@example.com' }, 1);
      await push(tx, second, 'github', 'X', { name: 'Ada Lovelace', email: 'ada@work.example' });
      await push(tx, slack, 'slack', 'U1', { name: 'Bea Bystander', email: 'bea@example.com' }, 3);
      const a = await identityOn(tx, first, 'X');
      const twin = await identityOn(tx, second, 'X');
      const bea = await identityOn(tx, slack, 'U1');
      await addIdentityFragments(tx, [
        { memberId: bea.memberId, source: 'enrichment:pdl', field: 'title', value: 'Bea title' },
      ]);
      return { a, twin, b: bea.memberId };
    });
    await tick();
    await t.db.tenant(ws, (tx) =>
      mergeMembers(tx, {
        memberId: f.twin.memberId,
        otherMemberId: f.b,
        reason: 'the same person, says the matcher',
        actor: by,
      }),
    );
    await tick();
    await t.db.tenant(ws, (tx) =>
      addIdentityFragments(tx, [
        { memberId: f.b, source: 'enrichment:pdl', field: 'company', value: 'Analytical Engines' },
        { memberId: f.b, source: 'enrichment:pdl', field: 'location_city', value: 'Marylebone' },
      ]),
    );
    await redactMember(t.db, ws, { memberId: f.a.memberId, reason: 'erasure' });
    await t.db.tenant(ws, async (tx) => {
      const enriched = await tx
        .select({ value: schema.observations.value, field: schema.observations.field })
        .from(schema.observations)
        .innerJoin(schema.identities, eq(schema.identities.id, schema.observations.identityId))
        .where(
          and(eq(schema.identities.memberId, f.b), eq(schema.identities.sourceKind, 'enrichment')),
        );
      expect(enriched.filter((r) => r.value !== null).map((r) => r.value)).toEqual(['Bea title']);
      const [profile] = await tx
        .select({ attrs: schema.memberProfiles.attrs })
        .from(schema.memberProfiles)
        .where(eq(schema.memberProfiles.memberId, f.b));
      const attrs = JSON.stringify(profile?.attrs ?? {});
      expect(attrs).not.toContain('Analytical Engines');
      expect(attrs).not.toContain('Marylebone');
      // The holder is still a member, and its enrichment identity is not one of the person's accounts.
      const [audit] = await tx
        .select({ subjects: schema.auditEvents.subjects })
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'member.redacted'));
      expect(audit?.subjects).toMatchObject({ twinIdentityIds: [f.twin.id] });
    });
  });

  it('finds a twin on a second connection to the same forum and leaves another forum’s user alone', async () => {
    const ws = await seedWorkspace(t.system);
    const f = await t.db.tenant(ws, async (tx) => {
      const forum = await configured(tx, 'discourse', { baseUrl: 'https://forum.example' });
      const again = await configured(tx, 'discourse', { baseUrl: 'http://www.forum.example/' });
      const subPath = await configured(tx, 'discourse', {
        baseUrl: 'https://forum.example/Other',
      });
      const other = await configured(tx, 'discourse', { baseUrl: 'https://other.example' });
      const csv = await configured(tx, 'csv');
      for (const c of [forum, again, subPath, other, csv])
        await push(tx, c, 'discourse', '42', { name: `User 42 of ${c}`, handle: 'u42' });
      await rebuildKeys(tx, 'all');
      return {
        erased: await identityOn(tx, forum, '42'),
        twin: await identityOn(tx, again, '42'),
        near: [
          await identityOn(tx, subPath, '42'),
          await identityOn(tx, other, '42'),
          await identityOn(tx, csv, '42'),
        ],
      };
    });
    const result = await redactMember(t.db, ws, { memberId: f.erased.memberId, reason: 'forum' });
    expect(result.twins).toEqual([{ identityId: f.twin.id, memberId: f.twin.memberId }]);
    await t.db.tenant(ws, async (tx) => {
      expect(await liveValues(tx, f.twin.id)).toEqual([]);
      expect(await keyCount(tx, f.twin.id)).toBe(0);
      for (const near of f.near) {
        expect(await liveValues(tx, near.id)).toHaveLength(2);
        expect(await keyCount(tx, near.id)).toBeGreaterThan(0);
      }
    });
  });

  /**
   * A HubSpot sink per entry of `enabled`, each of which has sent the twin's
   * holder a record carrying Ada's name; the twin's holder holds Bea's Slack
   * account as well when `withBea`.
   */
  async function crmScenario(enabled: boolean[], withBea: boolean) {
    const ws = await seedWorkspace(t.system);
    const hubspot = pieceMapping('hubspot');
    const crm = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'piece:hubspot',
          config: { connector: 'piece:hubspot' },
          credentials: { access_token: 'ht-test' },
        },
        createPieceConnector(hubspot, {}) as unknown as Connector,
      ),
    );
    const sinks = await t.db.tenant(ws, async (tx) => {
      const out = [];
      for (const i of enabled.keys()) {
        const created = await createSink(tx, {
          name: `Everyone → HubSpot ${i}`,
          mapping: 'hubspot',
          connectionId: crm.id,
        });
        await tx
          .update(schema.sinks)
          .set({ verifiedAt: new Date() })
          .where(eq(schema.sinks.id, created.id));
        await updateSink(tx, created.id, { enabled: true });
        out.push(created);
      }
      return out;
    });
    const f = await t.db.tenant(ws, async (tx) => {
      const first = await configured(tx, 'github');
      const second = await configured(tx, 'github');
      const slack = await configured(tx, 'slack');
      await push(tx, first, 'github', 'X', { name: 'Ada Lovelace' });
      await push(tx, second, 'github', 'X', { name: 'Ada Lovelace' });
      if (withBea) await push(tx, slack, 'slack', 'U1', { name: 'Bea Bystander' }, 3);
      return {
        a: await identityOn(tx, first, 'X'),
        twin: await identityOn(tx, second, 'X'),
        bea: withBea ? await identityOn(tx, slack, 'U1') : undefined,
      };
    });
    let holder = f.twin.memberId;
    if (f.bea !== undefined) {
      await tick();
      const bea = f.bea;
      holder = (
        await t.db.tenant(ws, (tx) =>
          mergeMembers(tx, {
            memberId: f.twin.memberId,
            otherMemberId: bea.memberId,
            reason: 'the same person, says the matcher',
            actor: by,
          }),
        )
      ).memberId;
      await tick();
    }
    await t.db.tenant(ws, async (tx) => {
      for (const sink of sinks)
        await tx.insert(schema.sinkDeliveries).values({
          sinkId: sink.id,
          eventId: crypto.randomUUID(),
          memberId: holder,
          status: 'sent',
          sentAt: new Date(),
          farId: `far-${sink.id}`,
          sentFields: { ocmgr_name: 'Ada Lovelace' },
        });
      await sweepSinkEvents(tx);
      // Switched off afterwards: it still holds the copy it sent.
      for (const [i, sink] of sinks.entries())
        if (!enabled[i]) await updateSink(tx, sink.id, { enabled: false });
    });
    await tick();
    return { ws, sinks, holder, ...f };
  }

  /** The deliveries `sink` holds for `memberId`, in sequence order. */
  const deliveriesFor = (ws: string, sinkId: string, memberId: string) =>
    t.db.tenant(ws, async (tx) =>
      (
        await tx
          .select({
            action: schema.sinkDeliveries.action,
            eventId: schema.sinkDeliveries.eventId,
            sequence: schema.sinkDeliveries.sequence,
            sentFields: schema.sinkDeliveries.sentFields,
          })
          .from(schema.sinkDeliveries)
          .where(
            and(
              eq(schema.sinkDeliveries.sinkId, sinkId),
              eq(schema.sinkDeliveries.memberId, memberId),
            ),
          )
      ).sort((x, y) => Number(x.sequence) - Number(y.sequence)),
    );

  it('rewrites the live member’s CRM record after redacting it, rather than leaving it blank', async () => {
    const f = await crmScenario([true], true);
    const result = await redactMember(t.db, f.ws, { memberId: f.a.memberId, reason: 'erasure' });
    // It holds Bea's account too, so it is not tombstoned.
    expect(result.tombstoned).toEqual([]);
    await t.db.tenant(f.ws, (tx) => sweepSinkEvents(tx));
    const [sink] = f.sinks;
    const rows = await deliveriesFor(f.ws, sink?.id as string, f.holder);
    await t.db.tenant(f.ws, async (tx) => {
      const [event] = await tx
        .select({ id: schema.outboundEvents.id })
        .from(schema.outboundEvents)
        .where(eq(schema.outboundEvents.topic, 'member.redacted'));
      const redact = rows.find((r) => r.action === 'redact');
      const rewrite = rows.filter(
        (r) => r.eventId === rewriteEventId(event?.id as string, f.holder),
      );
      expect(redact).toBeDefined();
      expect(rewrite).toHaveLength(1);
      expect(rewrite[0]?.action).toBe('upsert');
      expect(Number(rewrite[0]?.sequence)).toBeGreaterThan(Number(redact?.sequence));
      const [member] = await tx
        .select({ status: schema.members.status })
        .from(schema.members)
        .where(eq(schema.members.id, f.holder));
      expect(member?.status).toBe('active');
      const [profile] = await tx
        .select({ attrs: schema.memberProfiles.attrs })
        .from(schema.memberProfiles)
        .where(eq(schema.memberProfiles.memberId, f.holder));
      expect(JSON.stringify(profile?.attrs ?? {})).not.toContain('Lovelace');
      expect(JSON.stringify(profile?.attrs ?? {})).toContain('Bea Bystander');
      // The far record's retained copy of Ada's name is gone.
      expect(JSON.stringify(rows.map((r) => r.sentFields))).not.toContain('Lovelace');
    });
  });

  /**
   * A holder whose only account is the twin is a duplicate of Ada with
   * nothing of her left, so it is tombstoned with her. Every identity it
   * carries is erased; writes are refused; it is not listed, counted or
   * exported. Its erasure is announced so every sink that sent it hears
   * a redact.
   */
  async function twinOnly() {
    const ws = await seedWorkspace(t.system);
    const f = await t.db.tenant(ws, async (tx) => {
      const first = await configured(tx, 'github');
      const second = await configured(tx, 'github');
      const slack = await configured(tx, 'slack');
      await push(tx, first, 'github', 'X', { name: 'Ada Lovelace', email: 'ada@example.com' }, 1);
      await push(tx, second, 'github', 'X', { name: 'Ada Lovelace', email: 'ada@work.example' }, 1);
      await push(tx, slack, 'slack', 'U1', { name: 'Bea Bystander', email: 'bea@example.com' });
      const a = await identityOn(tx, first, 'X');
      const twin = await identityOn(tx, second, 'X');
      const bea = await identityOn(tx, slack, 'U1');
      await addIdentityFragments(tx, [
        { memberId: twin.memberId, source: 'enrichment:pdl', field: 'company', value: 'Engines' },
        { memberId: twin.memberId, source: 'manual', field: 'title', value: 'Countess' },
      ]);
      await tagMember(tx, { memberId: twin.memberId, tag: 'mathematician', actor: by });
      await addNote(
        tx,
        {
          targetType: 'member',
          targetId: twin.memberId,
          body: 'met at the Engine',
          requestId: 't1',
        },
        by,
      );
      await rebuildKeys(tx, 'all');
      await recomputeProfiles(tx, 'all');
      return { a, twin, bea, h: twin.memberId };
    });
    return { ws, ...f };
  }

  it('tombstones a holder whose only account was the twin: erased, refused, unlisted, uncounted', async () => {
    const f = await twinOnly();
    const before = await t.db.tenant(f.ws, (tx) => stats(tx));
    const pulseBefore = await t.db.tenant(f.ws, (tx) => communityPulse(tx));
    expect(pulseBefore.activeMembers).toBe(2);
    const result = await redactMember(t.db, f.ws, { memberId: f.a.memberId, reason: 'erasure' });
    expect(result.twins).toEqual([{ identityId: f.twin.id, memberId: f.h }]);
    expect(result.tombstoned).toEqual([f.h]);
    await t.db.tenant(f.ws, async (tx) => {
      // Erased as Ada is: every identity it carries, the twin and the facts.
      const carried = await tx
        .select({ id: schema.identities.id })
        .from(schema.identities)
        .where(eq(schema.identities.memberId, f.h));
      expect(carried.length).toBe(3);
      for (const identity of carried) {
        expect(await liveValues(tx, identity.id)).toEqual([]);
        expect(await keyCount(tx, identity.id)).toBe(0);
      }
      expect(await tagsOf(tx, f.h)).toEqual([]);
      const notes = await tx
        .select({ body: schema.notes.body })
        .from(schema.notes)
        .where(eq(schema.notes.memberId, f.h));
      expect(notes.map((n) => n.body)).toEqual([null]);
      const [profile] = await tx
        .select({ attrs: schema.memberProfiles.attrs })
        .from(schema.memberProfiles)
        .where(eq(schema.memberProfiles.memberId, f.h));
      expect(profile?.attrs ?? {}).toEqual({});

      // Marked as erased by a row of its own, naming the erasure it came with.
      const rows = await tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'member.redacted'));
      const primary = rows.find((r) => r.id === result.auditId);
      const own = rows.find((r) => (r.subjects as { memberId?: string }).memberId === f.h);
      expect(rows).toHaveLength(2);
      expect(primary?.subjects).toMatchObject({ tombstonedMemberIds: [f.h] });
      expect((primary?.after as { tombstoned?: unknown } | undefined)?.tombstoned).toEqual([
        { memberId: f.h, identityIds: carried.map((c) => c.id).sort() },
      ]);
      expect(own?.subjects).toEqual({
        memberId: f.h,
        identityIds: carried.map((c) => c.id).sort(),
        tombstoneOf: f.a.memberId,
      });
      expect(own?.after).toEqual({ tombstoned: true, erasure: result.auditId });
      for (const value of ['Ada', 'Lovelace', 'Countess', 'Engine', 'mathematician'])
        expect(JSON.stringify(rows)).not.toContain(value);
      expect((await erasedGuard(tx, [f.h], 'drop')).has(f.h)).toBe(true);

      // Neither the holder nor Ada's own record is listed, searched, exported
      // or counted; Bea's is.
      const listed = (await listMembers(tx, { limit: 100 })).members.map((m) => m.memberId);
      expect(listed).not.toContain(f.h);
      expect(listed).not.toContain(f.a.memberId);
      expect(listed).toContain(f.bea.memberId);
      expect((await searchMembers(tx, {})).members.map((m) => m.memberId)).not.toContain(f.h);
      expect((await exportMembers(tx)).map((m) => m.memberId)).not.toContain(f.h);
      const after = await stats(tx);
      expect(after.members.community).toBe(before.members.community - 2);
      // `active` is the same people count (no team here), not a status tally
      // that still holds the erased member or the tombstoned holder; nor is
      // either in the pulse.
      expect(before.members.active).toBe(before.members.community);
      expect(after.members.active).toBe(after.members.community);
      expect((await communityPulse(tx)).activeMembers).toBe(pulseBefore.activeMembers - 2);

      // Announced with the identities it carried, as Ada's erasure is with hers.
      const events = await tx
        .select({ payload: schema.outboundEvents.payload })
        .from(schema.outboundEvents)
        .where(eq(schema.outboundEvents.topic, 'member.redacted'));
      expect(events.map((e) => e.payload)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ member_id: f.a.memberId, identity_ids: [f.a.id, f.twin.id] }),
          expect.objectContaining({
            member_id: f.h,
            identity_ids: carried.map((c) => c.id).sort(),
          }),
        ]),
      );
    });
    // Refused writes, as Ada's record is.
    await expect(
      t.db.tenant(f.ws, (tx) => tagMember(tx, { memberId: f.h, tag: 'later', actor: by })),
    ).rejects.toBeInstanceOf(MemberErasedError);
    await t.db.tenant(f.ws, async (tx) => {
      // The twin's id arriving again is dropped, as the erased member's own is.
      const second = (
        await tx
          .select({ connectionId: schema.identities.connectionId })
          .from(schema.identities)
          .where(eq(schema.identities.id, f.twin.id))
      )[0]?.connectionId as string;
      expect(
        await push(tx, second, 'github', 'X', { name: 'Ada again', email: 'ada@work.example' }, 1),
      ).toMatchObject({ identitiesCreated: 0, observations: 0, activityEvents: 0 });
      expect(await liveValues(tx, f.twin.id)).toEqual([]);
      // A cache rebuild finds nothing to repoint, so nothing revives it.
      const rebuilt = await rebuildMemberCache(tx, f.ws, { apply: true });
      expect(rebuilt.diffs).toEqual([]);
      expect((await listMembers(tx, { limit: 100 })).members.map((m) => m.memberId)).not.toContain(
        f.h,
      );
    });
    // Bea, who never held Ada's account, is untouched.
    await t.db.tenant(f.ws, async (tx) => {
      expect((await liveValues(tx, f.bea.id)).sort()).toEqual(
        ['Bea Bystander', 'bea@example.com'].sort(),
      );
    });
  });

  it('tombstoning is idempotent: a re-run finds no twin and marks nothing again', async () => {
    const f = await twinOnly();
    const first = await redactMember(t.db, f.ws, { memberId: f.a.memberId, reason: 'erasure' });
    expect(first.tombstoned).toEqual([f.h]);
    const again = await redactMember(t.db, f.ws, { memberId: f.a.memberId, reason: 'again' });
    // The holder is erased now, so its copy of `X` is no longer a twin.
    expect(again.twins).toEqual([]);
    expect(again.tombstoned).toEqual([]);
    expect(again).toMatchObject({ observations: 0, activityEvents: 0, blockingKeys: 0, tags: 0 });
    await t.db.tenant(f.ws, async (tx) => {
      const marks = await tx.execute<{ n: number }>(sql`
        select count(*)::int as n from audit_events
        where action = 'member.redacted' and subjects ? 'tombstoneOf'
      `);
      expect(marks.rows[0]?.n).toBe(1);
      expect((await listMembers(tx, { limit: 100 })).members.map((m) => m.memberId)).not.toContain(
        f.h,
      );
    });
  });

  it('the tombstoned holder’s CRM copies hear a redact at every sink that sent it, and are not rewritten', async () => {
    const f = await crmScenario([true, false], false);
    const result = await redactMember(t.db, f.ws, { memberId: f.a.memberId, reason: 'erasure' });
    expect(result.tombstoned).toEqual([f.holder]);
    await t.db.tenant(f.ws, (tx) => sweepSinkEvents(tx));
    for (const sink of f.sinks) {
      const rows = await deliveriesFor(f.ws, sink.id, f.holder);
      const redact = rows.findIndex((r) => r.action === 'redact');
      expect(redact).toBeGreaterThanOrEqual(0);
      // Nothing is written back over the redact: the holder is not a live member.
      expect(rows.slice(redact).filter((r) => r.action === 'upsert')).toEqual([]);
      expect(JSON.stringify(rows.map((r) => r.sentFields))).not.toContain('Lovelace');
    }
  });

  it('discards a judgment about the twin that was in flight when the erasure committed', async () => {
    const ws = await seedWorkspace(t.system);
    const { a, pairs, liveIds } = await t.db.tenant(ws, async (tx) => {
      const first = await seedConnection(tx);
      const second = await seedConnection(tx);
      const a = await seedIdentity(tx, first, { externalId: 'X' });
      const twin = await seedIdentity(tx, second, { externalId: 'X' });
      const other = await seedIdentity(tx, first);
      const liveA = await seedIdentity(tx, first);
      const liveB = await seedIdentity(tx, second);
      const pairs: ShadowPair[] = [
        { a: twin.id, b: other.id, breakdown: { signals: [] } },
        { a: liveA.id, b: liveB.id, breakdown: { signals: [] } },
      ];
      return { a, pairs, liveIds: [liveA.id, liveB.id].sort() };
    });
    let entered!: () => void;
    const asking = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const answer = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pending = runShadowJudgments(t.db, ws, pairs, {
      provider: {
        id: 'jev',
        capCalls: 10,
        provider: {
          id: 'jev',
          model: 'jev-1.13.0',
          verify: async () => true,
          ask: async (_state, questions) => {
            entered();
            await answer;
            return {
              model: 'jev-1.13.0',
              answers: Object.fromEntries(
                questions.map((question) => [
                  question.id,
                  { type: 'noul' as const, probability: 0.7, confidence: null },
                ]),
              ),
            };
          },
        },
      },
    });
    try {
      await Promise.race([
        asking,
        pending.then(() => {
          throw new Error('shadow pass ended without asking the provider');
        }),
      ]);
      const erased = await redactMember(t.db, ws, { memberId: a.memberId, reason: 'in flight' });
      expect(erased.twins).toHaveLength(1);
    } finally {
      release();
    }
    const report = await pending;
    expect(report).toMatchObject({ pairs: 2, judged: 1 });
    await t.db.tenant(ws, async (tx) => {
      const rows = await tx.select().from(schema.judgments);
      expect(rows).toHaveLength(1);
      expect([rows[0]?.aIdentityId, rows[0]?.bIdentityId]).toEqual(liveIds);
    });
  });
  /**
   * An account an earlier erasure redacted as a twin is valueless and
   * nobody's: a holder left with only such accounts and this person's twin
   * holds nobody else's, and is tombstoned. The earlier erasure's windows
   * stay closed: its twin is not one of this person's accounts, so a member
   * that died holding it is no copy of them.
   */
  it('tombstones a holder of two erased people’s twins at the second erasure', async () => {
    const ws = await seedWorkspace(t.system);
    const f = await t.db.tenant(ws, async (tx) => {
      const first = await configured(tx, 'github');
      const second = await configured(tx, 'github');
      await push(tx, first, 'github', 'P', { name: 'Pat Person', email: 'pat@example.com' }, 1);
      await push(tx, second, 'github', 'P', { name: 'Pat Person', email: 'pat@w.example' }, 1);
      await push(tx, first, 'github', 'Q', { name: 'Quin Person', email: 'quin@example.com' }, 1);
      await push(tx, second, 'github', 'Q', { name: 'Quin Person', email: 'quin@w.example' }, 3);
      return {
        p: await identityOn(tx, first, 'P'),
        pTwin: await identityOn(tx, second, 'P'),
        q: await identityOn(tx, first, 'Q'),
        qTwin: await identityOn(tx, second, 'Q'),
      };
    });
    // The second connection's two accounts were wrongly merged into one member.
    const merged = await t.db.tenant(ws, (tx) =>
      mergeMembers(tx, {
        memberId: f.pTwin.memberId,
        otherMemberId: f.qTwin.memberId,
        reason: 'looked the same',
        actor: by,
      }),
    );
    const h = merged.memberId;
    expect(h).toBe(f.qTwin.memberId);
    const dead = f.pTwin.memberId;
    await tick();
    const atP = await redactMember(t.db, ws, { memberId: f.p.memberId, reason: 'Pat' });
    expect(atP.twins).toEqual([{ identityId: f.pTwin.id, memberId: h }]);
    // Quin's account on it is real, so it lives on.
    expect(atP.tombstoned).toEqual([]);
    await tick();
    const atQ = await redactMember(t.db, ws, { memberId: f.q.memberId, reason: 'Quin' });
    expect(atQ.twins).toEqual([{ identityId: f.qTwin.id, memberId: h }]);
    expect(atQ.tombstoned).toEqual([h]);
    // Pat's twin is not one of Quin's accounts: the member that died holding
    // it is no copy of Quin.
    expect(atQ.attribution.copies).not.toContain(dead);
    expect(atQ.attribution.whole).not.toContain(dead);
    await t.db.tenant(ws, async (tx) => {
      expect((await erasedGuard(tx, [h], 'drop')).has(h)).toBe(true);
      expect((await listMembers(tx, { limit: 100 })).members.map((m) => m.memberId)).not.toContain(
        h,
      );
      for (const id of [f.pTwin.id, f.qTwin.id]) expect(await liveValues(tx, id)).toEqual([]);
    });
  });

  it('tombstones, at the same person’s next erasure, a holder an earlier one left holding only the twin', async () => {
    const ws = await seedWorkspace(t.system);
    const f = await t.db.tenant(ws, async (tx) => {
      const first = await configured(tx, 'github');
      const second = await configured(tx, 'github');
      const slack = await configured(tx, 'slack');
      await push(tx, first, 'github', 'X', { name: 'Ada Lovelace', email: 'ada@example.com' }, 1);
      await push(tx, second, 'github', 'X', { name: 'Ada Lovelace', email: 'ada@w.example' }, 1);
      await push(tx, slack, 'slack', 'U9', { name: 'Cy Bystander', email: 'cy@example.com' }, 5);
      return {
        second,
        a: await identityOn(tx, first, 'X'),
        twin: await identityOn(tx, second, 'X'),
        cy: await identityOn(tx, slack, 'U9'),
      };
    });
    const merged = await t.db.tenant(ws, (tx) =>
      mergeMembers(tx, {
        memberId: f.twin.memberId,
        otherMemberId: f.cy.memberId,
        reason: 'looked the same',
        actor: by,
      }),
    );
    expect(merged.memberId).toBe(f.cy.memberId);
    await tick();
    const first = await redactMember(t.db, ws, { memberId: f.a.memberId, reason: 'erasure' });
    expect(first.tombstoned).toEqual([]);
    await tick();
    // Cy's account is split off, and the twin is left alone on a member.
    await t.db.tenant(ws, (tx) =>
      unmergeLink(tx, merged.linkId as string, { by, reason: 'two people', allowPinned: true }),
    );
    const shell = await t.db.tenant(ws, (tx) => identityOn(tx, f.second, 'X'));
    expect(shell.memberId).not.toBe(f.cy.memberId);
    await tick();
    const again = await redactMember(t.db, ws, { memberId: f.a.memberId, reason: 'again' });
    expect(again.twins).toEqual([{ identityId: f.twin.id, memberId: shell.memberId }]);
    expect(again.tombstoned).toEqual([shell.memberId]);
    await t.db.tenant(ws, async (tx) => {
      expect((await erasedGuard(tx, [shell.memberId], 'drop')).has(shell.memberId)).toBe(true);
      const listed = (await listMembers(tx, { limit: 100 })).members.map((m) => m.memberId);
      expect(listed).not.toContain(shell.memberId);
      expect(listed).toContain(f.cy.memberId);
      // Cy, who held the twin for a while, keeps everything.
      expect((await liveValues(tx, f.cy.id)).sort()).toEqual(
        ['Cy Bystander', 'cy@example.com'].sort(),
      );
    });
  });

  /**
   * A holder with a valueless twin and somebody else's real account stays
   * live after the first erasure. Tags and notes written afterwards belong
   * to that somebody. If their account is split off, leaving the twin
   * alone, the next erasure tombstones the holder but restores those rows
   * to the member holding the account they were written about. The twin's
   * window closed at the first erasure, and its valueless account does not
   * make the restoration ambiguous.
   */
  it('gives back what was written on a twin-only holder after the first erasure', async () => {
    const ws = await seedWorkspace(t.system);
    const f = await t.db.tenant(ws, async (tx) => {
      const first = await configured(tx, 'github');
      const second = await configured(tx, 'github');
      const slack = await configured(tx, 'slack');
      await push(tx, first, 'github', 'X', { name: 'Ada Lovelace', email: 'ada@example.com' }, 1);
      // The twin is the busier side, so it keeps the id when the merge is undone.
      await push(tx, second, 'github', 'X', { name: 'Ada Lovelace', email: 'ada@w.example' }, 6);
      await push(tx, slack, 'slack', 'U9', { name: 'Cy Bystander', email: 'cy@example.com' }, 1);
      return {
        second,
        slack,
        a: await identityOn(tx, first, 'X'),
        twin: await identityOn(tx, second, 'X'),
        cy: await identityOn(tx, slack, 'U9'),
      };
    });
    const merged = await t.db.tenant(ws, (tx) =>
      mergeMembers(tx, {
        memberId: f.twin.memberId,
        otherMemberId: f.cy.memberId,
        reason: 'looked the same',
        actor: by,
      }),
    );
    const h = merged.memberId;
    await tick();
    const first = await redactMember(t.db, ws, { memberId: f.a.memberId, reason: 'erasure' });
    expect(first.tombstoned).toEqual([]);
    await tick();
    // Written about Cy, the only person left on the record.
    await t.db.tenant(ws, async (tx) => {
      await tagMember(tx, { memberId: h, tag: 'speaker', actor: by });
      await addNote(
        tx,
        { targetType: 'member', targetId: h, body: 'gave the keynote', requestId: 'cy-note' },
        by,
      );
    });
    await tick();
    await t.db.tenant(ws, (tx) =>
      unmergeLink(tx, merged.linkId as string, { by, reason: 'two people', allowPinned: true }),
    );
    const cyNow = (await t.db.tenant(ws, (tx) => identityOn(tx, f.slack, 'U9'))).memberId;
    const shell = (await t.db.tenant(ws, (tx) => identityOn(tx, f.second, 'X'))).memberId;
    expect(shell).toBe(h);
    expect(cyNow).not.toBe(h);
    await tick();
    const again = await redactMember(t.db, ws, { memberId: f.a.memberId, reason: 'again' });
    expect(again.tombstoned).toEqual([h]);
    await t.db.tenant(ws, async (tx) => {
      expect(await tagsOf(tx, cyNow)).toContain('speaker');
      const notes = await tx
        .select({ memberId: schema.notes.memberId, body: schema.notes.body })
        .from(schema.notes)
        .where(eq(schema.notes.requestId, sql`encode(sha256('cy-note'::bytea), 'hex')`));
      expect(notes).toEqual([{ memberId: cyNow, body: 'gave the keynote' }]);
    });
  });
});
