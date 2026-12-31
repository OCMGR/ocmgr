/**
 * Where the pipeline tells the outside world what it just did (ADR 0017).
 *
 * Every function here is called from inside a write path's own transaction, so
 * the event and the change it describes commit or roll back together. That is
 * the property the whole design rests on and it is why these are helpers rather
 * than a listener: a listener fires after the fact, and "after the fact" is
 * where a merge that was announced but never happened comes from.
 *
 * Three conventions the call sites depend on:
 *
 * 1. **Nothing here throws into the caller's face for a reason the caller can
 *    do anything about.** A payload that fails its own schema *does* throw —
 *    that is a bug in a hook and rolling the change back is the right answer —
 *    but there is no network, no queue and no configuration read on this path,
 *    so there is nothing else to fail. An instance with no Outpost records the
 *    row exactly the same way; publishing is somebody else's problem, later.
 * 2. **The personal-data gate is read once per call site, not per member.** A
 *    `match --all` that merges ten thousand people must not make ten thousand
 *    reads of `workspace_settings`, so the callers that loop take the flag as
 *    an argument and read it once outside the loop.
 * 3. **Profiles are looked up in bulk or not at all.** `memberProfilesFor` is
 *    one indexed read over a page of ids; a hook that fetched a profile per
 *    member would turn every merge into an N+1.
 */
import { type MergedSegmentChange, type MergedTagChange, schema, type TenantTx } from '@ocmgr/db';
import {
  eventProfile,
  eventsIncludePersonalData,
  type MemberUpdateDeltas,
  recordEvent,
  recordEvents,
} from '@ocmgr/events';
import { inArray } from 'drizzle-orm';
import { chunk } from './chunk.js';
import { erasedGuard } from './erasedGuard.js';
import { addMemberDeltas } from './event-deltas.js';
import { skipOutcomeOutsiders } from './outcome-outsiders.js';
import { recordPendingMergeDepartures } from './segment-clearing-events.js';
import { recordMembershipDetails } from './segment-transition-details.js';

const { memberProfiles } = schema;

/**
 * The golden records of a set of members, already filtered for an event body.
 *
 * Returns a map rather than an array because every caller is joining it back to
 * ids it already holds, and `undefined` for a member with no profile row yet is
 * the honest answer — a member created a millisecond ago has not been through
 * `recomputeProfiles`, and an event that waited for one would be an event that
 * arrives after the thing it describes.
 */
export async function eventProfilesFor(
  tx: TenantTx,
  memberIds: readonly string[],
  includePersonalData: boolean,
): Promise<Map<string, Record<string, string | string[]> | undefined>> {
  const out = new Map<string, Record<string, string | string[]> | undefined>();
  const ids = [...new Set(memberIds)];
  if (ids.length === 0) return out;
  for (const slice of chunk(ids)) {
    const rows = await tx
      .select({ memberId: memberProfiles.memberId, attrs: memberProfiles.attrs })
      .from(memberProfiles)
      .where(inArray(memberProfiles.memberId, slice));
    for (const row of rows) out.set(row.memberId, eventProfile(row.attrs, includePersonalData));
  }
  return out;
}

/** The workspace's personal-data setting. Read once, passed down. */
export const includePersonalData = eventsIncludePersonalData;

// ---------------------------------------------------------------------------
// The hooks, one per topic that has a single obvious call site
// ---------------------------------------------------------------------------

/**
 * Merge-driven segment transitions (ADR 0025). The db writer returns only rows
 * that actually moved; promotion rows are intentionally absent. Preserve each
 * transition in a chain rather than folding it into a final survivor's arrival.
 * Historical migration does not call this hook (ADR 0029).
 */
export async function recordMergedSegmentChanges(
  tx: TenantTx,
  changes: readonly MergedSegmentChange[] = [],
  by: 'merged' | 'unmerged' = 'merged',
): Promise<void> {
  if (changes.length === 0) return;
  await recordPendingMergeDepartures(tx, changes);
  for (const segmentId of new Set(changes.map((c) => c.segmentId))) {
    await recordMembershipDetails(
      tx,
      segmentId,
      changes
        .filter((c) => c.segmentId === segmentId)
        .map((c) => ({ id: c.membershipId, member_id: c.memberId, direction: c.direction })),
      by,
      'merge',
    );
  }
  const names = new Map<string, string>();
  for (const ids of chunk([...new Set(changes.map((c) => c.segmentId))])) {
    const rows = await tx
      .select({ id: schema.segments.id, name: schema.segments.name })
      .from(schema.segments)
      .where(inArray(schema.segments.id, ids));
    for (const row of rows) names.set(row.id, row.name);
  }
  await skipOutcomeOutsiders(
    tx,
    changes.filter((c) => c.direction === 'entered'),
  );
  await recordEvents(
    tx,
    changes.map((change) => ({
      topic: change.direction === 'entered' ? 'segment.member_entered' : 'segment.member_left',
      occurredAt: change.at,
      data: {
        segment_id: change.segmentId,
        segment_name: names.get(change.segmentId) ?? '',
        member_id: change.memberId,
        kind: change.kind === 'both' ? 'explicit' : change.kind,
      },
    })),
  );
  const deltas = new Map<string, MemberUpdateDeltas>();
  for (const c of changes)
    addMemberDeltas(deltas, c.memberId, {
      [c.direction === 'entered' ? 'segments_entered' : 'segments_left']: [
        { segment_id: c.segmentId, segment_name: names.get(c.segmentId) ?? '' },
      ],
    });
  await recordMembersUpdated(
    tx,
    changes.map((c) => c.memberId),
    ['segments'],
    changes.at(-1)?.at,
    deltas,
  );
}

export interface MergeEventInput {
  /** The member that survived. */
  memberId: string;
  /** The members folded into it. Empty means nothing to announce. */
  mergedMemberIds: readonly string[];
  method: string;
  linkId?: string;
  now?: Date;
}

/**
 * One `member.merged`, after a merge has been applied.
 *
 * A merge of three members into one is *one* event with three ids in
 * `merged_member_ids`, not three events. A subscriber updating its own copy
 * wants to know the end state once; three events would have it repoint the same
 * rows three times and, in between, hold a state the graph was never in.
 */
export async function recordMemberMerged(tx: TenantTx, input: MergeEventInput): Promise<void> {
  if (input.mergedMemberIds.length === 0) return;
  const profiles = await eventProfilesFor(
    tx,
    [input.memberId],
    await eventsIncludePersonalData(tx),
  );
  const profile = profiles.get(input.memberId);
  await recordEvent(tx, {
    topic: 'member.merged',
    ...(input.now !== undefined ? { occurredAt: input.now } : {}),
    data: {
      member_id: input.memberId,
      merged_member_ids: [...new Set(input.mergedMemberIds)],
      method: input.method,
      ...(input.linkId !== undefined ? { link_id: input.linkId } : {}),
      ...(profile !== undefined ? { profile } : {}),
    },
  });
}

/**
 * Many merges at once: one profile read, one insert.
 *
 * `match --all` on a real community applies thousands of links in a single
 * transaction. `recordMemberMerged` per link would be two round trips each; this
 * is two for the lot. Entries naming the same survivor are folded together, so
 * a chain of merges that collapsed five members into one is one event with four
 * ids rather than four events describing four intermediate states the graph was
 * never really in.
 */
export async function recordMembersMerged(
  tx: TenantTx,
  entries: readonly { survivor: string; loser: string; method: string; linkId?: string }[],
  now?: Date,
): Promise<void> {
  if (entries.length === 0) return;
  const bySurvivor = new Map<string, { losers: Set<string>; method: string; linkId?: string }>();
  for (const entry of entries) {
    // A member that survived one merge and lost the next is not a survivor:
    // fold its losers into whoever ended up holding them, so the event names
    // the member that exists now.
    const existing = bySurvivor.get(entry.survivor);
    if (existing === undefined) {
      bySurvivor.set(entry.survivor, {
        losers: new Set([entry.loser]),
        method: entry.method,
        ...(entry.linkId !== undefined ? { linkId: entry.linkId } : {}),
      });
    } else {
      existing.losers.add(entry.loser);
    }
  }
  for (const [survivor, group] of [...bySurvivor]) {
    const folded = bySurvivor.get(survivor);
    if (folded === undefined) continue;
    for (const [other, otherGroup] of bySurvivor) {
      if (other !== survivor && otherGroup.losers.has(survivor)) {
        for (const loser of group.losers) otherGroup.losers.add(loser);
        bySurvivor.delete(survivor);
        break;
      }
    }
  }
  const survivors = [...bySurvivor.keys()];
  const profiles = await eventProfilesFor(tx, survivors, await eventsIncludePersonalData(tx));
  await recordEvents(
    tx,
    survivors.map((survivor) => {
      const group = bySurvivor.get(survivor) as {
        losers: Set<string>;
        method: string;
        linkId?: string;
      };
      const profile = profiles.get(survivor);
      return {
        topic: 'member.merged',
        ...(now !== undefined ? { occurredAt: now } : {}),
        data: {
          member_id: survivor,
          merged_member_ids: [...group.losers],
          method: group.method,
          ...(group.linkId !== undefined ? { link_id: group.linkId } : {}),
          ...(profile !== undefined ? { profile } : {}),
        },
      };
    }),
  );
}

export interface SplitEventInput {
  memberId: string;
  newMemberIds: readonly string[];
  identityIds: readonly string[];
  assertedNotSame: boolean;
  now?: Date;
}

export async function recordMemberSplit(tx: TenantTx, input: SplitEventInput): Promise<void> {
  if (input.newMemberIds.length === 0) return;
  await recordEvent(tx, {
    topic: 'member.split',
    ...(input.now !== undefined ? { occurredAt: input.now } : {}),
    data: {
      member_id: input.memberId,
      new_member_ids: [...new Set(input.newMemberIds)],
      identity_ids: [...new Set(input.identityIds)],
      asserted_not_same: input.assertedNotSame,
    },
  });
}

/**
 * `member.updated` for a set of members whose labels or attributes changed.
 *
 * `changed` keeps the kind of change. Optional deltas name community-owned
 * labels and changed attribute/custom-field keys, never personal values.
 * Callers supply details from their write results or existing snapshots.
 */
export async function recordMembersUpdated(
  tx: TenantTx,
  memberIds: readonly string[],
  changed: readonly string[],
  now?: Date,
  deltas: MemberUpdateDeltas | ReadonlyMap<string, MemberUpdateDeltas> = {},
): Promise<void> {
  const erased = await erasedGuard(tx, memberIds, 'drop');
  const ids = [...new Set(memberIds)].filter((id) => !erased.has(id));
  if (ids.length === 0 || changed.length === 0) return;
  const profiles = await eventProfilesFor(tx, ids, await eventsIncludePersonalData(tx));
  await recordEvents(
    tx,
    ids.map((memberId) => {
      const profile = profiles.get(memberId);
      return {
        topic: 'member.updated',
        ...(now !== undefined ? { occurredAt: now } : {}),
        data: {
          member_id: memberId,
          changed: [...changed],
          ...(deltas instanceof Map ? deltas.get(memberId) : deltas),
          ...(profile !== undefined ? { profile } : {}),
        },
      };
    }),
  );
}

/**
 * The bulk form: many members, each with its own list of what changed.
 *
 * `applyLabelAssertions` is why. An import that puts one tag and one custom
 * field on each of a thousand people would, with `recordMembersUpdated` called
 * per assertion, add two round trips per row to a loop whose whole point is
 * that it does not have any — and `packages/engine/test/bulk-round-trips.test.ts`
 * counts the statements, so that regression fails a test rather than showing up
 * as an import that got slower. This is one profile read and one insert for the
 * whole page, and each member gets one event naming everything that moved.
 */
export async function recordMembersUpdatedByKind(
  tx: TenantTx,
  changedByMember: ReadonlyMap<string, ReadonlySet<string>>,
  now?: Date,
  deltas: ReadonlyMap<string, MemberUpdateDeltas> = new Map(),
): Promise<void> {
  if (changedByMember.size === 0) return;
  const erased = await erasedGuard(tx, changedByMember.keys(), 'drop');
  const ids = [...changedByMember.keys()].filter((id) => !erased.has(id));
  if (!ids.length) return;
  const profiles = await eventProfilesFor(tx, ids, await eventsIncludePersonalData(tx));
  await recordEvents(
    tx,
    ids.map((memberId) => {
      const profile = profiles.get(memberId);
      return {
        topic: 'member.updated',
        ...(now !== undefined ? { occurredAt: now } : {}),
        data: {
          member_id: memberId,
          changed: [...(changedByMember.get(memberId) ?? [])].sort(),
          ...deltas.get(memberId),
          ...(profile !== undefined ? { profile } : {}),
        },
      };
    }),
  );
}

/**
 * `member.redacted`: ids, and nothing whatsoever else (ADR 0016).
 *
 * The event exists so a subscriber can delete their copy, which means it has to
 * name what to delete and must not be a last copy of it. There is no profile
 * lookup here on purpose — by the time this runs the attributes are already
 * nulled, and reading them a moment earlier so the event could carry a name
 * would defeat the request that triggered it.
 */
export async function recordMemberRedacted(
  tx: TenantTx,
  memberId: string,
  identityIds: readonly string[],
  now?: Date,
): Promise<void> {
  await recordEvent(tx, {
    topic: 'member.redacted',
    ...(now !== undefined ? { occurredAt: now } : {}),
    data: { member_id: memberId, identity_ids: [...new Set(identityIds)] },
  });
}

export interface ReviewDecidedEventInput {
  reviewItemId: string;
  decision: 'merge' | 'not_same' | 'skip';
  aIdentityId: string;
  bIdentityId: string;
  actorType: string;
  memberId?: string;
  now?: Date;
}

export async function recordReviewDecided(
  tx: TenantTx,
  input: ReviewDecidedEventInput,
): Promise<void> {
  await recordEvent(tx, {
    topic: 'review.item_decided',
    ...(input.now !== undefined ? { occurredAt: input.now } : {}),
    data: {
      review_item_id: input.reviewItemId,
      decision: input.decision,
      a_identity_id: input.aIdentityId,
      b_identity_id: input.bIdentityId,
      actor_type: input.actorType,
      ...(input.memberId !== undefined ? { member_id: input.memberId } : {}),
    },
  });
}

export interface ReviewCreatedEventInput {
  reviewItemId: string;
  aIdentityId: string;
  bIdentityId: string;
  score: number;
}

/** One event per new review item, in one insert. A `match --all` makes hundreds. */
export async function recordReviewItemsCreated(
  tx: TenantTx,
  items: readonly ReviewCreatedEventInput[],
  now?: Date,
): Promise<void> {
  if (items.length === 0) return;
  await recordEvents(
    tx,
    items.map((item) => ({
      topic: 'review.item_created',
      ...(now !== undefined ? { occurredAt: now } : {}),
      data: {
        review_item_id: item.reviewItemId,
        a_identity_id: item.aIdentityId,
        b_identity_id: item.bIdentityId,
        score: item.score,
      },
    })),
  );
}

export interface ImportCompletedEventInput {
  connectionId: string;
  source: string;
  ingestRunId?: string;
  identities: number;
  activities: number;
  status: string;
  now?: Date;
}

export async function recordImportCompleted(
  tx: TenantTx,
  input: ImportCompletedEventInput,
): Promise<void> {
  await recordEvent(tx, {
    topic: 'import.completed',
    ...(input.now !== undefined ? { occurredAt: input.now } : {}),
    data: {
      connection_id: input.connectionId,
      source: input.source,
      ...(input.ingestRunId !== undefined ? { ingest_run_id: input.ingestRunId } : {}),
      identities: input.identities,
      activities: input.activities,
      status: input.status,
    },
  });
}

/**
 * A connection stopped working.
 *
 * Only on the *transition* — the caller passes the status the row held before —
 * because a connection that has been broken for a fortnight would otherwise
 * emit one of these every fifteen minutes, and a webhook that fires four
 * thousand times about one revoked token is a webhook somebody disables.
 */
export async function recordConnectionUnhealthy(
  tx: TenantTx,
  input: {
    connectionId: string;
    source: string;
    reason: string;
    previousStatus: string;
    status: string;
    now?: Date;
  },
): Promise<void> {
  if (input.status === input.previousStatus) return;
  await recordEvent(tx, {
    topic: 'connection.unhealthy',
    ...(input.now !== undefined ? { occurredAt: input.now } : {}),
    data: {
      connection_id: input.connectionId,
      source: input.source,
      reason: input.reason,
    },
  });
}

export async function recordMergedTagChanges(
  tx: TenantTx,
  changes: readonly MergedTagChange[] = [],
  topic: 'member.tagged' | 'member.untagged' = 'member.tagged',
) {
  await recordEvents(
    tx,
    changes.map((change) => ({
      topic,
      occurredAt: change.at,
      data: { member_id: change.memberId, tag_id: change.tagId, tag_name: change.tagName },
    })),
  );
}
