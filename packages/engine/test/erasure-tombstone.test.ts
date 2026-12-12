import type { Connector } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  databaseUrl,
  freshDatabase,
  memberOf,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { tagActivity } from '../src/activity-tags.js';
import { runBackfill } from '../src/backfill.js';
import { queueEnrichment, recordEnrichmentCheck } from '../src/enrichment.js';
import { classifyError, MemberErasedError } from '../src/errors.js';
import { recordMembersUpdated, recordMembersUpdatedByKind } from '../src/events-hooks.js';
import { addIdentityFragment } from '../src/fragments.js';
import { pushSourceData } from '../src/inbound.js';
import { ingest } from '../src/ingest.js';
import { rebuildKeys, refreshKeyCounts } from '../src/keys.js';
import { createTag, setCustomField, tagMember, tagMembers, untagMember } from '../src/labels.js';
import { matchIdentities } from '../src/match.js';
import { mergeMembers } from '../src/merge-members.js';
import { addNote, setSegmentMemberStatus } from '../src/notes.js';
import { refreshOrganisationsFor } from '../src/organisations.js';
import { recomputeProfiles } from '../src/profiles.js';
import { redactMember } from '../src/redact.js';
import { resolveReviewItem } from '../src/review-decide.js';
import { recordClearingDepartures } from '../src/segment-clearing-events.js';
import { refreshSegment } from '../src/segment-membership.js';
import { addToSegment, createSegment } from '../src/segments.js';
import { observeGithubMembership } from './github-membership-fixture.js';

describe.skipIf(databaseUrl() === null)('permanent erasure tombstone', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());
  async function fixture() {
    const ws = await seedWorkspace(t.system);
    const f = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'github');
      await tx
        .update(schema.connections)
        .set({ config: { org: 'private-employer' } })
        .where(eq(schema.connections.id, connectionId));
      const member = await seedIdentity(tx, connectionId, { externalId: 'old', activity: 1 });
      const ingestRunId = await seedIngestRun(tx, connectionId);
      await ingest(tx, {
        connectionId,
        ingestRunId,
        activities: [],
        fragments: [
          {
            source: 'github',
            connectionId,
            ingestRunId,
            externalId: 'old',
            field: 'email',
            value: 'returning@private.test',
            verified: true,
            observedAt: new Date().toISOString(),
          },
        ],
      });
      await observeGithubMembership(tx, connectionId, [member.id]);
      const other = await seedIdentity(tx, connectionId, { externalId: 'live' });
      const segment = await createSegment(tx, {
        name: 'All',
        definition: { filter: { field: 'contact.name', op: 'is_empty' } },
      });
      const [a, b] = [member.id, other.id].sort();
      const [review] = await tx
        .insert(schema.reviewItems)
        .values({
          aIdentityId: a as string,
          bIdentityId: b as string,
          score: 0.8,
          logit: 1,
          evidence: [],
          breakdown: {},
        })
        .returning();
      const [event] = await tx
        .select()
        .from(schema.activityEvents)
        .where(eq(schema.activityEvents.identityId, member.id));
      if (!review || !event) throw new Error('fixture rows missing');
      await recomputeProfiles(tx, [member.memberId]);
      return {
        connectionId,
        memberId: member.memberId,
        identityId: member.id,
        otherMemberId: other.memberId,
        segment: segment.id,
        review: review.id,
        event: event.id,
      };
    });
    const erased = await redactMember(t.db, ws, {
      memberId: f.memberId,
      reason: 'permanent tombstone',
    });
    return { ws, ...f, erasedAt: erased.redactedAt };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  const writes: [string, (tx: TenantTx, f: Fixture) => Promise<unknown>][] = [
    [
      'fragment / profile correction',
      (tx, f) =>
        addIdentityFragment(tx, {
          memberId: f.memberId,
          source: 'manual',
          field: 'name',
          value: 'Resurrected',
        }),
    ],
    ['tag_member', (tx, f) => tagMember(tx, { memberId: f.memberId, tag: 'new' })],
    [
      'tag_members (atomic mixed batch)',
      (tx, f) => tagMembers(tx, { memberIds: [f.otherMemberId, f.memberId], tag: 'new' }),
    ],
    [
      'note',
      (tx, f) =>
        addNote(tx, { targetType: 'member', targetId: f.memberId, body: 'new', requestId: 'new' }),
    ],
    [
      'custom field',
      (tx, f) => setCustomField(tx, { memberId: f.memberId, field: 'new', value: 'new' }),
    ],
    [
      'segment add (atomic mixed batch)',
      (tx, f) => addToSegment(tx, { segment: f.segment, memberIds: [f.otherMemberId, f.memberId] }),
    ],
    [
      'segment status',
      (tx, f) =>
        setSegmentMemberStatus(tx, {
          segment: f.segment,
          memberIds: [f.otherMemberId, f.memberId],
          status: 'new',
        }),
    ],
    [
      'merge',
      (tx, f) =>
        mergeMembers(tx, {
          memberId: f.otherMemberId,
          otherMemberId: f.memberId,
          reason: 'returning',
        }),
    ],
    ...(['merge', 'not_same', 'skip'] as const).map(
      (decision): [string, (tx: TenantTx, f: Fixture) => Promise<unknown>] => [
        `review ${decision}`,
        (tx, f) => resolveReviewItem(tx, { reviewItemId: f.review, decision }),
      ],
    ),
    [
      'manual activity push',
      (tx, f) =>
        pushSourceData(tx, {
          id: 'manual',
          payload: {
            member_id: f.memberId,
            id: 'new-talk',
            type: 'talk',
            title: 'new',
            occurred_at: new Date().toISOString(),
          },
        }),
    ],
    ['enrichment request', (tx, f) => queueEnrichment(tx, f.memberId)],
    ['activity tag', (tx, f) => tagActivity(tx, { eventId: f.event, tag: 'new' })],
  ];
  // Whole tenant snapshot proves failure cannot create a hidden side row or audit.
  async function snapshot(ws: string) {
    return t.db.tenant(ws, async (tx) => {
      const tables = [
        'observations',
        'identities',
        'members',
        'links',
        'tags',
        'member_tags',
        'custom_fields',
        'member_custom_values',
        'notes',
        'segment_members',
        'segment_memberships',
        'review_items',
        'match_decisions',
        'profile_overrides',
        'member_profiles',
        'inbound_events',
        'activity_events',
        'activity_tags',
        'enrichment_requests',
        'outbound_events',
        'audit_events',
        'connections',
        'ingest_runs',
      ];
      const result: Record<string, unknown> = {};
      for (const table of tables)
        result[table] = (
          await tx.execute(
            sql.raw(
              `select coalesce(jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text), '[]'::jsonb) as rows from ${table} t`,
            ),
          )
        ).rows[0];
      return result;
    });
  }
  it.each(writes)(
    '%s refuses with a dated typed conflict and leaves no row',
    async (_name, write) => {
      const f = await fixture();
      const before = await snapshot(f.ws);
      const error = await t.db.tenant(f.ws, (tx) => write(tx, f)).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(MemberErasedError);
      expect(classifyError(error)).toMatchObject({
        code: 'CONFLICT',
        message: expect.stringContaining(`member ${f.memberId} was erased on`),
      });
      expect((error as MemberErasedError).erasedAt).toBe(f.erasedAt);
      expect(await snapshot(f.ws)).toEqual(before);
    },
  );

  it('commits a mixed page, counts dropped facts, leaves profiles and events empty, and accepts a genuinely new external ID', async () => {
    const f = await fixture();
    const result = await t.db.tenant(f.ws, async (tx) => {
      const ingestRunId = await seedIngestRun(tx, f.connectionId);
      return ingest(tx, {
        connectionId: f.connectionId,
        ingestRunId,
        fragments: ['old', 'new'].map((externalId) => ({
          source: 'github',
          connectionId: f.connectionId,
          ingestRunId,
          externalId,
          field: 'email',
          value: 'returning@private.test',
          verified: true,
          observedAt: new Date().toISOString(),
        })),
        activities: [
          {
            source: 'github',
            connectionId: f.connectionId,
            externalId: 'new-post',
            identityExternalId: 'old',
            type: 'post',
            occurredAt: new Date().toISOString(),
            payload: { title: 'new' },
          },
        ],
        labels: [{ externalId: 'old', kind: 'tag', key: 'revived' }],
      });
    });
    expect(result).toMatchObject({
      observations: 1,
      erasedDropped: 3,
      identitiesCreated: 1,
      activityEvents: 0,
    });
    expect(result.touchedIdentityIds).not.toContain(f.identityId);
    await t.db.tenant(f.ws, async (tx) => {
      await rebuildKeys(tx, result.touchedIdentityIds);
      await refreshKeyCounts(tx);
      await matchIdentities(tx, 'all');
      await recomputeProfiles(tx, 'all');
      await refreshOrganisationsFor(tx, [f.memberId]);
      await recordEnrichmentCheck(tx, f.memberId, 'erased');
      expect(
        await tx
          .select()
          .from(schema.enrichmentRequests)
          .where(eq(schema.enrichmentRequests.memberId, f.memberId)),
      ).toEqual([]);
      await refreshSegment(tx, f.segment);
      await recordMembersUpdated(tx, [f.memberId], ['profile']);
      expect(
        await recordClearingDepartures(
          tx,
          { id: f.segment, name: 'All' },
          [{ id: f.review, memberId: f.memberId }],
          new Date(),
        ),
      ).toBe(0);
      await recordMembersUpdatedByKind(tx, new Map([[f.memberId, new Set(['tags'])]]));
      expect(await memberOf(tx, result.createdIdentityIds[0] as string)).not.toBe(f.memberId);
      const [profile] = await tx
        .select()
        .from(schema.memberProfiles)
        .where(eq(schema.memberProfiles.memberId, f.memberId));
      expect(profile?.attrs).toEqual({});
      expect(profile?.why).toEqual({});
      expect(
        (
          await tx.execute(
            sql`select 1 from organisation_members where member_id=${f.memberId}::uuid`,
          )
        ).rows,
      ).toEqual([]);
      expect(
        (
          await tx.execute(
            sql`select 1 from review_items where status='open' and (a_identity_id=${f.identityId}::uuid or b_identity_id=${f.identityId}::uuid)`,
          )
        ).rows,
      ).toEqual([]);
      expect(
        (
          await tx.execute(
            sql`select 1 from segment_memberships where member_id=${f.memberId}::uuid and left_at is null`,
          )
        ).rows,
      ).toEqual([]);
      expect(
        (
          await tx.execute(
            sql`select 1 from outbound_events where (topic='member.updated' or topic like 'identity.%') and payload->>'member_id'=${f.memberId} and redacted_at is null`,
          )
        ).rows,
      ).toEqual([]);
      expect(
        await tx
          .select()
          .from(schema.observations)
          .where(eq(schema.observations.identityId, f.identityId)),
      ).toEqual([
        expect.objectContaining({ value: null, redactedAt: expect.any(Date) }),
        expect.objectContaining({ value: null, redactedAt: expect.any(Date) }),
      ]);
    });
  });

  it('answers removals on an erased member as unchanged no-ops', async () => {
    const f = await fixture();
    await t.db.tenant(f.ws, (tx) => createTag(tx, { name: 'old' }));
    const labels = async () =>
      t.db.tenant(f.ws, async (tx) => ({
        members: await tx.select().from(schema.memberTags),
        activity: await tx.select().from(schema.activityTags),
      }));
    const before = await labels();
    await t.db.tenant(f.ws, async (tx) => {
      // Erasure already cleared the labels, and a removal cannot revive a
      // fact: nothing to refuse.
      expect(await untagMember(tx, { memberId: f.memberId, tag: 'old' })).toMatchObject({
        memberId: f.memberId,
        removed: false,
      });
      expect(
        await tagMembers(tx, { memberIds: [f.memberId], tag: 'old', remove: true }),
      ).toMatchObject({ action: 'removed', changed: 0, unchanged: 1 });
      expect(await tagActivity(tx, { eventId: f.event, tag: 'old', remove: true })).toMatchObject({
        changed: false,
      });
    });
    expect(await labels()).toEqual(before);
    // …while an addition is still the typed conflict.
    await expect(
      t.db.tenant(f.ws, (tx) => tagActivity(tx, { eventId: f.event, tag: 'old' })),
    ).rejects.toBeInstanceOf(MemberErasedError);
  });

  it('drops a merged-away account once its survivor is erased (identities move with the merge)', async () => {
    const f = await fixture();
    // A second member whose account is merged into the one that is then
    // erased: its identity must carry the survivor's id, or ingest's guard
    // (which reads identities.member_id without walking merged_into) would let
    // the loser's account keep accepting facts.
    const loser = await t.db.tenant(f.ws, (tx) =>
      seedIdentity(tx, f.connectionId, { externalId: 'merged-away' }),
    );
    const survivor = await t.db.tenant(f.ws, (tx) =>
      seedIdentity(tx, f.connectionId, { externalId: 'survivor' }),
    );
    const merged = await t.db.tenant(f.ws, (tx) =>
      mergeMembers(tx, {
        memberId: survivor.memberId,
        otherMemberId: loser.memberId,
        reason: 'same person',
      }),
    );
    await redactMember(t.db, f.ws, { memberId: merged.memberId, reason: 'merged then erased' });
    const result = await t.db.tenant(f.ws, async (tx) => {
      expect(await memberOf(tx, loser.id)).toBe(merged.memberId);
      const ingestRunId = await seedIngestRun(tx, f.connectionId);
      return ingest(tx, {
        connectionId: f.connectionId,
        ingestRunId,
        fragments: ['merged-away', 'survivor'].map((externalId) => ({
          source: 'github',
          connectionId: f.connectionId,
          ingestRunId,
          externalId,
          field: 'name',
          value: 'Back again',
          verified: false,
          observedAt: new Date().toISOString(),
        })),
        activities: [],
      });
    });
    expect(result).toMatchObject({ observations: 0, erasedDropped: 2, identitiesCreated: 0 });
  });

  it('a connector page naming the tombstone commits, counts the drop and advances the cursor', async () => {
    const f = await fixture();
    const now = new Date().toISOString();
    const connector: Connector = {
      name: 'github',
      source: 'github',
      setup: { inputs: [], humanSteps: [], verify: { description: 'fixture' } },
      configSchema: z.looseObject({}),
      cursorSchema: z.unknown(),
      verify: async () => ({ ok: true, message: 'fixture', details: {} }),
      discover: async () => ({}),
      backfill: async (ctx) => ({
        fragments: ['old', 'fresh-account'].map((externalId) => ({
          source: 'github' as const,
          connectionId: ctx.connectionId,
          ingestRunId: ctx.ingestRunId,
          externalId,
          field: 'name' as const,
          value: 'Returning Person',
          verified: false,
          observedAt: now,
        })),
        activities: [
          {
            source: 'github' as const,
            connectionId: ctx.connectionId,
            ingestRunId: ctx.ingestRunId,
            externalId: 'post-after-erasure',
            identityExternalId: 'old',
            type: 'post',
            occurredAt: now,
            payload: { title: 'after erasure' },
          },
        ],
        nextCursor: { page: 2 },
        stats: {},
      }),
    };
    const report = await runBackfill(t.db, f.ws, f.connectionId, connector, {}, { pages: 1 });
    expect(report).toMatchObject({ erasedDropped: 2, identitiesCreated: 1, activityEvents: 0 });
    await t.db.tenant(f.ws, async (tx) => {
      const [connection] = await tx
        .select()
        .from(schema.connections)
        .where(eq(schema.connections.id, f.connectionId));
      expect(connection?.backfillCursor).toEqual({ page: 2 });
      const [run] = await tx
        .select()
        .from(schema.ingestRuns)
        .where(eq(schema.ingestRuns.id, report.ingestRunId as string));
      expect(run?.counts).toMatchObject({ erasedDropped: 2 });
      expect(
        await tx
          .select()
          .from(schema.observations)
          .where(eq(schema.observations.identityId, f.identityId)),
      ).toEqual([
        expect.objectContaining({ value: null }),
        expect.objectContaining({ value: null }),
      ]);
    });
  });
});
