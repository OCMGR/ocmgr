/**
 * Survivorship: rebuild `member_profiles` for the given (or all active) members
 * from their identities' observations and active overrides, via core's
 * `buildProfile`. Idempotent; `version` increments on every rebuild.
 */
import { buildProfile, type Identity, type ProfileOverride } from '@ocmgr/core';
import {
  inSet,
  lockMembers,
  lockWorkspace,
  MembersBusyError,
  requireGraphFence,
  schema,
  type TenantTx,
  tryLockMembers,
} from '@ocmgr/db';
import type { MemberUpdateDeltas } from '@ocmgr/events';
import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { reresolveAttributionFor } from './attribution.js';
import { chunk } from './chunk.js';
import { loadCrmRetractions } from './crm-field-states.js';
import { requestEligibleEnrichment } from './enrichment-state.js';
import { erasedGuard } from './erasedGuard.js';
import { changedProfileFields } from './event-deltas.js';
import { recordMembersUpdated } from './events-hooks.js';
import { assertIngestMembersLocked, IdentityMembershipChanged } from './ingest-member-locks.js';
import { loadProfileIdentities } from './load.js';
import { rebuildOrganisations, refreshOrganisationsFor } from './organisations.js';
import { markDerivedDirty } from './profile-dirty.js';
import {
  evaluateCoworkers,
  evaluateSegmentsFor,
  recoverBrokenSegments,
} from './segment-membership.js';
import type { MergeFollowUps } from './segment-statuses.js';
import type { AccountCountChange } from './segment-transition-details.js';
import { teamMembershipChanged } from './team-membership-changed.js';

const { identities, memberProfiles, members, profileOverrides } = schema;

async function activeMembers(tx: TenantTx, scope: readonly string[] | 'all'): Promise<string[]> {
  if (scope === 'all') {
    const rows = await tx
      .select({ id: members.id })
      .from(members)
      .where(eq(members.status, 'active'));
    return rows.map((m) => m.id);
  }
  const out: string[] = [];
  for (const ids of chunk([...new Set(scope)])) {
    const rows = await tx
      .select({ id: members.id })
      .from(members)
      .where(and(inSet(members.id, ids, 'uuid'), eq(members.status, 'active')));
    out.push(...rows.map((m) => m.id));
  }
  return out;
}

/** What each member's record is when built from the accounts now, and what in it differs from the stored one. */
export async function buildProfiles(tx: TenantTx, slice: readonly string[]) {
  const identityRows = await tx
    .select({ id: identities.id })
    .from(identities)
    .where(inSet(identities.memberId, slice, 'uuid'));
  const loaded = await loadProfileIdentities(
    tx,
    identityRows.map((i) => i.id),
  );
  // Here, not in `loadIdentities`: the matcher reads that too and keeps its
  // evidence. A clear changes what is current, never what was observed.
  const retractions = await loadCrmRetractions(
    tx,
    identityRows.map((i) => i.id),
  );
  const byMember = new Map<string, Identity[]>();
  for (const i of loaded) {
    const key = i.memberId ?? '';
    const list = byMember.get(key);
    if (list === undefined) byMember.set(key, [i]);
    else list.push(i);
  }
  const overrideRows = await tx
    .select()
    .from(profileOverrides)
    .where(
      and(inSet(profileOverrides.memberId, slice, 'uuid'), isNull(profileOverrides.removedAt)),
    );
  const overrides: ProfileOverride[] = overrideRows.map((o) => ({
    memberId: o.memberId,
    field: o.field,
    value: o.value,
    actor: o.actorId === null ? { type: o.actorType } : { type: o.actorType, id: o.actorId },
    createdAt: o.createdAt.toISOString(),
  }));
  const versions = new Map(
    (
      await tx
        .select({
          memberId: memberProfiles.memberId,
          version: memberProfiles.version,
          attrs: memberProfiles.attrs,
        })
        .from(memberProfiles)
        .where(inSet(memberProfiles.memberId, slice, 'uuid'))
    ).map((r) => [r.memberId, r]),
  );
  return slice.map((memberId) => {
    const profile = buildProfile({
      memberId,
      identities: byMember.get(memberId) ?? [],
      overrides: overrides.filter((o) => o.memberId === memberId),
      version: (versions.get(memberId)?.version ?? 0) + 1,
      retractions,
    });
    const fields = changedProfileFields(versions.get(memberId)?.attrs ?? {}, profile.attrs);
    return { memberId, profile, fields };
  });
}

export async function recomputeProfiles(
  tx: TenantTx,
  scope: readonly string[] | 'all',
  options: {
    historical?: boolean;
    /** Ingest only: persist organisation/coworker/enrichment work for profile.derived. */
    deferDerived?: boolean;
    /** Deferred path only: throw MembersBusyError, having written nothing, instead of waiting. */
    tryMemberLocks?: boolean;
    /** Ingest already acquired the complete set before connection/checkpoint rows. */
    lockedMembers?: ReadonlySet<string>;
    accountChange?: AccountCountChange;
    mergeFollowUps?: MergeFollowUps;
    groupId?: string;
    /** When the merge or the undo that asks for this happened: the members that
     * it changes enter and leave segments at that time. */
    now?: Date;
    /** Accounts moved between members in this transaction, so attribution may have moved too. */
    membershipChanged?: boolean;
    /** Members with a kind of source they did not have, even when nothing else changed. */
    gainedSource?: ReadonlySet<string>;
  } = {},
): Promise<{ members: number }> {
  const deferred =
    options.deferDerived === true &&
    scope !== 'all' &&
    !options.historical &&
    !options.membershipChanged;
  if (deferred) await requireGraphFence(tx, 'profile.recompute');
  else await lockWorkspace(tx, 'exclusive', 'profile.recompute');
  const active = await activeMembers(tx, scope);
  const erased = await erasedGuard(tx, active, 'drop');
  const memberIds = active.filter((id) => !erased.has(id));
  if (deferred) {
    if (options.lockedMembers) assertIngestMembersLocked(options.lockedMembers, memberIds);
    else if (options.tryMemberLocks !== true) await lockMembers(tx, memberIds);
    else if (!(await tryLockMembers(tx, memberIds))) throw new MembersBusyError();
    const current = await activeMembers(tx, memberIds);
    if (current.length !== memberIds.length) throw new IdentityMembershipChanged();
  }
  /** Members of every employer this pass moved, outside the pass itself. */
  const coworkers = new Set<string>();
  const renamedCoworkers = new Set<string>();
  let written = 0;
  for (const slice of chunk(memberIds, 100)) {
    const built = await buildProfiles(tx, slice);
    const changed: string[] = [];
    const deltas = new Map<string, MemberUpdateDeltas>();
    const profileRows: (typeof memberProfiles.$inferInsert)[] = [];
    for (const { memberId, profile, fields } of built) {
      if (fields.length) {
        changed.push(memberId);
        deltas.set(memberId, { profile_fields: fields });
      } else if (options.gainedSource?.has(memberId)) changed.push(memberId);
      profileRows.push({
        memberId,
        attrs: profile.attrs,
        why: profile.why,
        version: profile.version,
      });
      written += 1;
    }
    if (profileRows.length)
      await tx
        .insert(memberProfiles)
        .values(profileRows)
        .onConflictDoUpdate({
          target: [memberProfiles.workspaceId, memberProfiles.memberId],
          set: {
            attrs: sql`excluded.attrs`,
            why: sql`excluded.why`,
            version: sql`excluded.version`,
            // When the record was written, after the lock (`writeStamp`).
            updatedAt: sql`clock_timestamp()`,
          },
          // An unchanged record was not written. `updated_at` says when this
          // content was built, which is what erasure attributes it by.
          setWhere: sql`${memberProfiles.attrs} is distinct from excluded.attrs
            or ${memberProfiles.why} is distinct from excluded.why`,
        });
    // A follow-up job refreshes organisations within seconds after shared ingest.
    // The durable dirty set closes enqueue/dedupe gaps; this is not a nightly
    // rebuild. Exclusive admin and cluster writers retain inline refresh.
    // Dated when it is written: after the merge or undo that changed the record.
    if (!options.historical)
      await recordMembersUpdated(tx, changed, ['profile'], undefined, deltas);
    if (scope !== 'all' && !options.historical && !deferred)
      await refreshOrganisationsFor(tx, slice, {
        evaluateSegments: false,
        coworkers,
        renamedCoworkers,
        historical: false,
      });
  }
  // Derive memberships and aggregate once after all profile batches. Taking the
  // organisation snapshots here preserves one before/after diff for the rebuild.
  if (scope === 'all') {
    await rebuildOrganisations(tx, 'all', {
      evaluateSegments: false,
      historical: options.historical === true,
    });
  } else if (options.historical) {
    // Historical imports announce no intermediate organisation snapshots and
    // evaluate neither segments nor enrichment. Refresh after the profile
    // slices, once per accepted migration page, instead of recounting a shared
    // employer every hundred members. Keep arbitrary caller scopes bounded;
    // the derivation and snapshot statements expand member/key parameters.
    // Live scoped recomputes retain their per-slice lifecycle event ordering.
    for (const slice of chunk(memberIds, 1000))
      await refreshOrganisationsFor(tx, slice, { evaluateSegments: false, historical: true });
  }
  /*
   * Segment membership is derived from the same golden records this pass just
   * rebuilt, so it moves here too — one call for everything the pass touched,
   * rather than one per hundred-member slice, because the cost of
   * an evaluation is one statement per *segment* and a slice loop would
   * multiply that by the number of slices for no gain.
   *
   * `recomputeProfiles(tx, 'all')` on a real community lands well past
   * `INLINE_MEMBER_LIMIT`, and there the call marks every filter segment stale
   * and returns instead: a nightly rebuild must not also be a full membership
   * re-materialisation inside one transaction. `segment.refresh` picks those up.
   */
  if (!options.historical) {
    // The recomputed members against every segment, always inline (unless the
    // pass itself is past the bound); their coworkers only against segments
    // that read an `organisation.*` field or search a renamed employer.
    if (memberIds.length)
      await evaluateSegmentsFor(tx, memberIds, {
        by: 'profile.recompute',
        rebuilt: deferred ? 'profileOnly' : true,
        ...(options.now ? { now: options.now } : {}),
        ...(options.mergeFollowUps ? { mergeFollowUps: options.mergeFollowUps } : {}),
        ...(options.accountChange ? { accountChange: options.accountChange } : {}),
        ...(options.groupId === undefined ? {} : { groupId: options.groupId }),
      });
    if (!deferred) {
      for (const id of memberIds) {
        coworkers.delete(id);
        renamedCoworkers.delete(id);
      }
      await evaluateCoworkers(tx, coworkers, renamedCoworkers, {
        by: 'profile.recompute',
        ...(options.now ? { now: options.now } : {}),
        ...(options.groupId === undefined ? {} : { groupId: options.groupId }),
      });
      await requestEligibleEnrichment(tx, memberIds);
    }
  }
  /*
   * Conversion attribution's `member_time` basis reads who the graph says a
   * person is (ADR 0046): a merge can make a personal newsletter click and a
   * Luma registration one member, and a split can undo it. A path that changed
   * membership asks for those members to be re-resolved here, in the transaction
   * that changed them, like the organisations and segments above. Every other
   * caller (an inbound delivery, a backfill page, a push, a fragment) changed
   * attributes only and has nothing to re-resolve; its new conversions belong to
   * `attribution.sweep`.
   */
  if (options.membershipChanged === true && scope !== 'all')
    await reresolveAttributionFor(tx, memberIds);
  if (deferred) await markDerivedDirty(tx, memberIds);
  else if (scope === 'all' && !options.historical) {
    // A scoped or historical recompute doesn't do all the work represented by
    // this marker. Only acknowledge rows whose deferred effects actually ran.
    const dirty = await tx
      .select({ id: members.id })
      .from(members)
      .where(and(eq(members.status, 'active'), isNotNull(members.derivedDirtyAt)));
    const covered = dirty.map((row) => row.id).filter((id) => !erased.has(id));
    if (covered.length) await recoverBrokenSegments(tx);
    for (const ids of chunk(covered)) {
      await teamMembershipChanged(tx, ids);
      await tx
        .update(members)
        .set({ derivedDirtyAt: null })
        .where(inSet(members.id, ids, 'uuid'));
    }
  }
  // Full-rebuild callers refresh analytics after this graph transaction commits.
  return { members: written };
}
