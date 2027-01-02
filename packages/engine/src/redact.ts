/**
 * `redactMember()` — the only destructive path in ocmgr (ADR 0016), behind
 * `POST /v1/members/{id}/erase`, compatibility email erasure and operator calls.
 *
 * It nulls **values** and keeps **structure**. After it runs, the member still
 * exists, its identities still exist, every link between them is still there
 * with its evidence and its actor, every audit row still says what happened and
 * who did it, and every activity event still says that *something*
 * happened on that source at that time. What is gone is the personal data: the
 * observation values (name, handle, email, bio, company, avatar URL, …), the
 * golden record built from them, and the activity payloads, source-chosen
 * types and refs. Those types and non-channel refs retain only keyed equality
 * surrogates; ocmgr's own type vocabulary stays.
 *
 * That split is the point. Erasure that deleted rows would take the audit trail
 * with it — you could no longer answer "was this merge correct?" or "who
 * decided that?" — and it would break the append-only invariant every other
 * part of the system leans on. Erasure that kept values would not be erasure.
 * Nulling the values keeps both promises at once, which is exactly what the
 * GDPR asks for and what the column-scoped grants in migration 0005 enforce:
 * `ocmgr_redactor` may write `observations.value`, `value_norm` and
 * `redacted_at`, `member_profiles.attrs`/`why`, `activity_events.payload`/`ref`/`type`, the
 * `payload`/`raw_payload` of an attributable `inbound_events` row (migration
 * 0075; its trigger also clears transport metadata) and the `before`/`after`/`reason` of audit rows, and nothing else in
 * the database. It cannot insert anything but an audit row, cannot delete anything
 * from history, and cannot move an observation to another identity. Narrow
 * DELETE grants cover derived data and matching ephemeral references.
 *
 * Two things follow, and both are deliberate:
 *
 * - **It is final.** Migration 0011 adds a trigger refusing to write a value
 *   back over a redacted observation. If the person returns, they are ingested
 *   with a genuinely new source external ID; the old ID stays a tombstone.
 * - **It does not unmake the graph.** The blocking keys derived from the
 *   redacted values go too — they are a copy of the data by another name — so
 *   the member stops being matchable, but the links already made stay. A
 *   redaction is not a split.
 *
 * The derived data — blocking keys, the member's tags, segment memberships and
 * custom-field values (ADR 0023), and the evidence on any review item naming
 * them, open or decided — goes as `ocmgr_app`, at the end of the same
 * transaction. The key drop is `rebuildKeys`, the same call every ingest
 * makes. The redactor's limited DELETE allowlist is asserted by
 * `migrations.test.ts`.
 *
 * One transaction (`db.erasure`), so an erasure has happened or it has not. A
 * restart or a timeout anywhere in it leaves the member as they were, for
 * whoever asked to ask again, and nothing can be written between what it
 * decides and what it removes.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Actor } from '@ocmgr/core';
import {
  type AttributedLabels,
  adoptMemberLabels,
  attributedLabels,
  type CarriedMove,
  clearMemberLabels,
  clockNow,
  closeScopeAt,
  closeWindowsAt,
  type ErasureScope,
  type ErasureWindow,
  earlierHolders,
  emptiedFactWindows,
  erasureSubjects,
  type LabelRestoration,
  labelRestorations,
  lockWorkspace as lockGraph,
  readFactWindows,
  type StoredFactWindow,
  schema,
  scopeCovers,
  scopeOverlaps,
  scopeOverlapsWhere,
  scopeWhere,
  statusHistory,
  storedFactWindows,
  type TenantDb,
  type TenantTx,
  type UnattributableHistory,
  WRITE_STAMP,
  widenScope,
  withoutRestored,
} from '@ocmgr/db';
import type { MemberUpdateDeltas } from '@ocmgr/events';
import { redactOutboundEvents } from '@ocmgr/events';
import { lockWorkspace } from '@ocmgr/vault';
import { and, eq, inArray, isNotNull, isNull, notInArray, or, type SQL, sql } from 'drizzle-orm';
import { eraseActivityAttributions, eraseLinkIdentities } from './activity-attributions.js';
import { eraseActivityContexts } from './activity-contexts.js';
import { VOCABULARY_ACTIVITY_TYPES } from './activity-types.js';
import { reresolveActivities } from './attribution.js';
import { chunk } from './chunk.js';
import { eraseEnrichment, eraseEnrichmentKeysOf } from './enrichment-state.js';
import {
  erasedGuard,
  erasedTwinIdentities,
  type SourceTwin,
  scopeConnectionIds,
  sourceTwins,
} from './erasedGuard.js';
import {
  eraseWindowedProvenance,
  type SaidFact,
  twinOnlyHolders,
  windowedProvenanceObservations,
} from './erasure-provenance.js';
import { pgError, RequestRefusedError } from './errors.js';
import { addMemberDeltas, tagDeltas } from './event-deltas.js';
import {
  recordMemberRedacted,
  recordMembersUpdatedByKind,
  recordMergedSegmentChanges,
} from './events-hooks.js';
import { eraseEphemeralReferences } from './gateway-ephemeral.js';
import {
  eraseInbound,
  findUnattributedInbound,
  inboundAccountsOf,
  rawInboundAccountKeys,
  rawInboundErasureScope,
  unattributedInboundScope,
} from './inbound.js';
import { accountRunIds, JOURNEY_KIND } from './journey-progress.js';
import { eraseJudgments } from './judgment.js';
import { rebuildKeys } from './keys.js';
import { resolveMemberId } from './member-resolution.js';
import { eraseMigrationData } from './migration/state.js';
import { logoEligibleOrganisationSql } from './organisation-community.js';
import { refreshOrganisationsFor } from './organisations.js';
import { recomputeProfiles } from './profiles.js';
import { evaluateCoworkers, evaluateSegmentsFor } from './segment-membership.js';
import { eraseSlackActorCaches } from './slack-actor-cache.js';
import { getWorkspaceSettings } from './team-state.js';
import { redactThreadFacts } from './thread-facts.js';

const VOCABULARY_TYPES = [...VOCABULARY_ACTIVITY_TYPES];

const {
  activityEvents,
  auditEvents,
  identities,
  identityKeys,
  memberCustomValues,
  memberProfiles,
  memberTags,
  observations,
  profileOverrides,
  reviewItems,
  segmentMembers,
} = schema;

/**
 * Open or skipped review items naming any of these identities. Their `evidence`
 * quotes the values verbatim — "verified email ada@example.com on slack:U1 and
 * github:ada" — and an open item is a live surface: `review list`, `review
 * export-html`, the MCP tool. An erased address would go on being displayed
 * there. They are closed (`stale`) as well as cleared.
 */
const openReviewOf = (identityIds: readonly string[]) =>
  and(
    inArray(reviewItems.status, ['open', 'skipped']),
    or(
      inArray(reviewItems.aIdentityId, [...identityIds]),
      inArray(reviewItems.bIdentityId, [...identityIds]),
    ),
  );

/**
 * Every other review item naming them — accepted, rejected, linked, stale —
 * is a live surface as well: `review list --status accepted`, the static
 * export and `explain_link`'s gate fallback read it, unmasked on request. Its
 * status is the decision and stays; the text quoting the person goes, as it
 * does on an open item.
 */
const decidedReviewOf = (identityIds: readonly string[]) =>
  and(
    notInArray(reviewItems.status, ['open', 'skipped']),
    or(
      inArray(reviewItems.aIdentityId, [...identityIds]),
      inArray(reviewItems.bIdentityId, [...identityIds]),
    ),
  );

/**
 * A review item's breakdown without its free text. The scorer's evidence
 * lines, each signal's evidence and the `gate` lines quote values (an
 * address, a name restated as a handle); the tier, rule, scores, signal
 * names, outcomes and weights, and the `forcedReview` and `guards` codes, do
 * not — and they are what keeps the row drawable: the review surfaces read
 * `tier` and `signals` off every item. Anything that is not a breakdown at
 * all is emptied.
 */
const SCRUBBED_BREAKDOWN = sql`case when jsonb_typeof(${reviewItems.breakdown} -> 'signals') = 'array'
  then (${reviewItems.breakdown} - 'evidence' - 'gate') || jsonb_build_object(
    'evidence', '[]'::jsonb, 'gate', '[]'::jsonb,
    'signals', (select coalesce(jsonb_agg(
        case when jsonb_typeof(s) = 'object' then s || '{"evidence":[]}'::jsonb else s end
        order by n), '[]'::jsonb)
      from jsonb_array_elements(${reviewItems.breakdown} -> 'signals') with ordinality e(s, n)))
  else '{}'::jsonb end`;

/**
 * A link's evidence or a decision's breakdown without its free text:
 * the `evidence` and `gate` lines and each signal's `evidence`
 * are emptied where they exist; every other key stays — tier, rule, scores,
 * anchors, signal names, outcomes and weights, the `forcedReview` and
 * `guards` codes, and the ids a review or manual link records — so a link
 * still says how it was made and a decision what was weighed. Unlike a review
 * item's, nothing else is reshaped: these are history, read by `explain_link`
 * and the weight-tuning log, and they keep whatever keys they were written
 * with. Migration 0159 is the grant, and lets the redactor write these two
 * columns and nothing else of either table.
 */
const scrubbedEvidence = (column: SQL) => sql`case when jsonb_typeof(${column}) = 'object'
  then (${column} - 'evidence' - 'gate')
    || case when ${column} ? 'evidence' then '{"evidence":[]}'::jsonb else '{}'::jsonb end
    || case when ${column} ? 'gate' then '{"gate":[]}'::jsonb else '{}'::jsonb end
    -- The operator's own words, copied in by a review or manual merge.
    || case when ${column} ? 'reason' then '{"reason":null}'::jsonb else '{}'::jsonb end
    || case when jsonb_typeof(${column} -> 'signals') = 'array' then jsonb_build_object('signals',
        (select coalesce(jsonb_agg(
            case when jsonb_typeof(s) = 'object' and s ? 'evidence'
              then s || '{"evidence":[]}'::jsonb else s end
            order by n), '[]'::jsonb)
          from jsonb_array_elements(${column} -> 'signals') with ordinality e(s, n)))
      else '{}'::jsonb end
  else ${column} end`;

export interface RedactMemberInput {
  memberId: string;
  /** Why, for the audit row: "GDPR erasure request, ticket 4412". */
  reason: string;
  actor?: Actor;
  now?: Date;
  /** Public erasure requests must match the previewed identity and history scope. */
  expectedScopeVersion?: string;
}

/** Derived-data counts are observed in the destructive phase, before concurrent cleanup. */
export interface RedactMemberResult {
  memberId: string;
  /** The id asked for, when a merge had moved it. */
  requestedMemberId?: string;
  identities: number;
  /**
   * The person's accounts that sat on *another* live member, redacted where
   * they sit: the same external id under the same id scope,
   * read by a second connection and never joined to this member. Ids only;
   * the same list is on the `member.redacted` audit row. Every count below
   * includes them.
   */
  twins: SourceTwin[];
  /**
   * Members tombstoned with the person: twin holders whose only account was a
   * twin, erased with every identity they carry, refused writes
   * like this member and left out of lists, headline counts and exports. Ids
   * only; the audit row names them in `subjects.tombstonedMemberIds`, and each
   * has a `member.redacted` row of its own naming this member as `tombstoneOf`.
   */
  tombstoned: string[];
  /** Observations whose value was nulled; already-redacted ones are not recounted. */
  observations: number;
  /** Activity events whose payload was nulled. Time, source and vocabulary types stay. */
  activityEvents: number;
  /**
   * Thread facts whose title and URL were nulled because the person wrote the
   * thread's root. The fact's origin, times and answered state stay; nothing
   * writes it again.
   */
  threadFacts: number;
  /**
   * Retained inbound deliveries whose payload was nulled: the raw bytes a
   * source sent about this person, kept 14 days for replay (ADR 0021). The
   * receipt — when it arrived, which connection, what happened to it — stays.
   */
  inboundEvents: number;
  /** Blocking keys observed at erasure, before the derived cleanup drops them. */
  blockingKeys: number;
  /**
   * Profile overrides emptied and archived. A human-typed name or email that
   * would otherwise be written back into the golden record on the next rebuild.
   */
  profileOverrides: number;
  /**
   * Open review items observed at erasure, before cleanup closes them and
   * clears their evidence strings. The evidence quotes the values verbatim
   * ("verified email ada@example.com on slack:U1 and github:ada").
   */
  reviewItems: number;
  /**
   * Unredacted shadow judgments observed at erasure, before cleanup clears
   * their evidence hash and stamps `redacted_at` (ADR 0035). The probability
   * stays, as a review item's score does: what a model said on a day is
   * history, and the description it said it about is not ours to keep.
   */
  judgments: number;
  /** Tag assignments observed at erasure; a concurrent cleanup may remove them first. */
  tags: number;
  /** Explicit segment memberships observed at erasure, before derived cleanup. */
  segments: number;
  /** Custom-field values observed at erasure, before derived cleanup. */
  customValues: number;
  profileCleared: boolean;
  /**
   * Which member ids besides the erased one held a copy, and where the audit
   * log could not say. Ids and audit row ids only; the same object is on the
   * `member.redacted` audit row's `after`.
   */
  attribution: RedactionAttribution;
  auditId: string;
  redactedAt: string;
}

/**
 * How an erasure attributed rows keyed on member ids (`erasureSubjects`).
 * `unattributable` and `unattributableLabels` are the cases without enough audit
 * evidence to attribute moves: erase every row on the erased member, leaving
 * labels where they are. `derivedSplits` are split rows whose payloads provide
 * enough evidence to derive the move.
 */
export interface RedactionAttribution {
  /** Member ids other than the erased one with at least one row attributed to the person. */
  copies: string[];
  /** Of those, the ones every row of which was attributed (tombstones that died holding the person's accounts). */
  whole: string[];
  derivedSplits: string[];
  unattributable: UnattributableHistory[];
  unattributableLabels: AttributedLabels['unattributable'];
  /**
   * The member each of the person's accounts reached back through a cache
   * repair was created on: read from the account's `identity.created` event,
   * which this erasure redacts, so recorded here
   * for the sink sweep that reads the same history afterwards. Ids only.
   */
  creationMembers: ErasureScope['legacy']['creations'];
}

/** A scope checksum is a concurrency guard, not an authorization credential. */
function erasureScopeVersion(
  memberId: string,
  ownIds: readonly string[],
  twins: readonly SourceTwin[],
  tombstoned: Awaited<ReturnType<typeof twinOnlyHolders>>,
  scope: ErasureScope,
  alreadyErased: boolean,
): string {
  const canonical = (value: unknown): unknown => {
    if (value instanceof Date) return value.toISOString();
    if (Array.isArray(value))
      return value
        .map(canonical)
        .sort((a, b) => String(JSON.stringify(a)).localeCompare(String(JSON.stringify(b))));
    if (value !== null && typeof value === 'object')
      return Object.fromEntries(
        Object.entries(value)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, item]) => [key, canonical(item)]),
      );
    return value;
  };
  return createHash('sha256')
    .update(
      JSON.stringify(
        canonical({
          memberId,
          ownIds,
          twins,
          tombstoned,
          scope,
          // A version previewed before the erasure does not confirm a re-run.
          ...(alreadyErased ? { alreadyErased } : {}),
        }),
      ),
    )
    .digest('hex');
}

export interface MemberErasurePreview {
  memberId: string;
  /**
   * The member's erasure is already recorded. Confirming runs it again, which
   * tells downstream again, finishes one that an older version left half done
   * (`UnfinishedErasure`), and changes nothing else.
   */
  alreadyErased: boolean;
  ownIdentities: number;
  twinIdentities: number;
  tombstonedMembers: number;
  historicalMembers: number;
  scopeVersion: string;
}

/**
 * An erasure that an older version left half done. It used two transactions,
 * and a timeout or a restart could stop it between them: the redactor's
 * committed, the second one did not. The second was the only writer of the
 * `member.redacted` notice, dated with the audit row, so an audit row newer than
 * the member's last notice never finished. Its row is what a re-run needs:
 * `sourceTwins` no longer finds a twin on a holder it tombstoned, and
 * `erasedTwinIdentities` reads its twins as closed, though neither their keys
 * nor their labels went. A tombstone's own row is left to the erasure it names.
 */
interface UnfinishedErasure {
  auditIds: string[];
  /** Where the interrupted run stopped deciding; the windows it opened end here. */
  closedAt: Date;
  twins: SourceTwin[];
  tombstoned: Awaited<ReturnType<typeof twinOnlyHolders>>;
  /** Provenance identities it emptied, whose keys and holders still say so. */
  provenance: string[];
  /** Where the facts it emptied had been, closed when it decided. */
  factWindows: ErasureWindow[];
}

async function unfinishedErasure(
  tx: TenantTx,
  memberId: string,
): Promise<UnfinishedErasure | null> {
  const rows = await tx
    .select({
      id: auditEvents.id,
      createdAt: auditEvents.createdAt,
      after: auditEvents.after,
    })
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.action, 'member.redacted'),
        sql`${auditEvents.subjects}->>'memberId' = ${memberId}`,
        sql`not ${auditEvents.subjects} ? 'tombstoneOf'`,
        sql`${auditEvents.createdAt} > coalesce((
          select max(e.occurred_at) from ${schema.outboundEvents} e
          where e.topic = 'member.redacted' and e.payload->>'member_id' = ${memberId}
        ), '-infinity'::timestamptz)`,
      ),
    )
    .orderBy(auditEvents.createdAt, auditEvents.id);
  const first = rows[0];
  if (first === undefined) return null;
  const twins = new Map<string, SourceTwin>();
  const tombstoned = new Map<string, UnfinishedErasure['tombstoned'][number]>();
  const provenance = new Set<string>();
  const factWindows: ErasureWindow[] = [];
  for (const row of rows) {
    const after = (row.after ?? {}) as {
      provenance?: string[];
      factWindows?: StoredFactWindow[];
      twins?: SourceTwin[];
      tombstoned?: UnfinishedErasure['tombstoned'];
    };
    for (const twin of after.twins ?? []) twins.set(twin.identityId, twin);
    for (const holder of after.tombstoned ?? []) tombstoned.set(holder.memberId, holder);
    for (const id of after.provenance ?? []) provenance.add(id);
    factWindows.push(...readFactWindows(after.factWindows ?? []));
  }
  const decidedAt = (first.after as { decidedAt?: unknown } | null)?.decidedAt;
  return {
    auditIds: rows.map((row) => row.id),
    closedAt: typeof decidedAt === 'string' ? new Date(decidedAt) : first.createdAt,
    twins: [...twins.values()],
    tombstoned: [...tombstoned.values()],
    provenance: [...provenance],
    factWindows,
  };
}

/** What an erasure of this member covers: one reading for its preview and for itself. */
async function erasurePlan(tx: TenantTx, memberId: string) {
  const identityRows = await tx
    .select({ id: identities.id })
    .from(identities)
    .where(eq(identities.memberId, memberId));
  const ownIds = identityRows.map((r) => r.id);
  const alreadyErased = (await erasedGuard(tx, [memberId], 'drop')).size > 0;
  const unfinished = alreadyErased ? await unfinishedErasure(tx, memberId) : null;
  /*
   * The person's accounts on other live members: a second connection of the
   * same kind, or to the same forum, read the same account without a match to
   * this member. The tombstone already drops every later page for it; its
   * values go now, where it sits. The member holding it is not erased: it
   * loses that account's data, its labels and notes are attributed by the
   * write-time rule with the twin as one of the person's accounts (it is),
   * and its golden record is rebuilt from what is left.
   */
  const live = await sourceTwins(tx, memberId);
  const twins = [
    ...new Map(
      [...(unfinished?.twins ?? []), ...live].map((twin) => [twin.identityId, twin]),
    ).values(),
  ].sort((a, b) => a.identityId.localeCompare(b.identityId));
  const twinIds = twins.map((t) => t.identityId);
  /*
   * A twin an earlier erasure already redacted stays on its holder, valueless
   * (erasure moves no account), so `sourceTwins` finds it again on a re-run.
   * Its values are redacted again, which changes nothing, but it no longer
   * opens a window on its holder: that window closed at the erasure that
   * erased it, and every label written on the holder since is about the live
   * member, not about this person.
   */
  const erasedBefore = await erasedTwinIdentities(tx, twinIds, unfinished?.auditIds);
  const windowedTwinIds = twinIds.filter((id) => !erasedBefore.has(id));
  /*
   * A holder whose only account was a twin is a duplicate of this person with
   * nothing of them left.
   * It is tombstoned with them rather than left active and empty: erased
   * as this member is, every identity it carries with it, marked by an
   * erasure audit row of its own so every fence an erased member meets
   * holds for it, and left out of lists, headline counts and exports.
   * The redactor cannot move its accounts (it cannot write
   * `identities.member_id`), so it keeps its id and its valueless twin.
   * An account an earlier erasure redacted as a twin counts as nothing:
   * a holder left with only those, and this person's twin, is tombstoned now,
   * though this erasure windows none of them.
   */
  const tombstoned = [
    ...new Map(
      [...(unfinished?.tombstoned ?? []), ...(await twinOnlyHolders(tx, twins))].map((holder) => [
        holder.memberId,
        holder,
      ]),
    ).values(),
  ].sort((a, b) => a.memberId.localeCompare(b.memberId));
  const erasedIds = [memberId, ...tombstoned.map((h) => h.memberId)];
  // Their provenance identities and any twin an earlier erasure redacted
  // (this erasure's twins are already in `twinIds`).
  const holderIds = tombstoned.flatMap((h) => h.identityIds).filter((id) => !twinIds.includes(id));
  /*
   * An earlier erasure's twins are not this person's accounts to window:
   * their windows closed at the erasure that redacted them, on whichever
   * members held them, so they are left out of `accounts`
   * even when they sit on a holder tombstoned now. Their values are
   * redacted again with the holder's, which changes nothing.
   */
  const closedTwins = await erasedTwinIdentities(tx, holderIds, unfinished?.auditIds);
  const holderAccounts = holderIds.filter((id) => !closedTwins.has(id));
  /*
   * Which rows keyed on a member id are this person's: those written
   * against an id while it held one of their accounts — on the erased
   * member, on tombstones that died holding their accounts, and on the ids
   * that held them for a while and have somebody else's accounts now
   * (`erasureSubjects`). Not `merged_into`, which
   * a split leaves at the other person, and not "every row on the erased
   * id", which a split can hand over with the other person's history on it.
   * Resumed, the windows end where the interrupted run stopped deciding: a
   * label written on a live holder since is about that member.
   */
  const subjects = await erasureSubjects(
    tx,
    erasedIds,
    windowedTwinIds.length === 0 && tombstoned.length === 0
      ? {}
      : { accounts: [...ownIds, ...windowedTwinIds, ...holderAccounts] },
  );
  const scope = unfinished ? closeScopeAt(subjects, unfinished.closedAt) : subjects;
  return {
    ownIds,
    twins,
    twinIds,
    tombstoned,
    erasedIds,
    holderIds,
    scope,
    alreadyErased,
    emptiedProvenance: unfinished?.provenance ?? [],
    earlierFactWindows: unfinished?.factWindows ?? [],
    alreadyMarked: new Set(unfinished?.tombstoned.map((h) => h.memberId)),
  };
}

/** Read the same account/history scope as erasure under the graph fence; no values or writes. */
export async function previewMemberErasure(
  tx: TenantTx,
  requestedMemberId: string,
): Promise<MemberErasurePreview> {
  await lockGraph(tx, 'exclusive', 'redact');
  const memberId = await resolveMemberId(tx, requestedMemberId);
  const plan = await erasurePlan(tx, memberId);
  return {
    memberId,
    alreadyErased: plan.alreadyErased,
    ownIdentities: plan.ownIds.length,
    twinIdentities: plan.twins.length,
    tombstonedMembers: plan.tombstoned.length,
    historicalMembers: plan.scope.memberIds.length,
    scopeVersion: erasureScopeVersion(
      memberId,
      plan.ownIds,
      plan.twins,
      plan.tombstoned,
      plan.scope,
      plan.alreadyErased,
    ),
  };
}

/**
 * Redact one member, in one transaction, as `ocmgr_redactor` and then as
 * `ocmgr_app`.
 *
 * Takes a `TenantDb` rather than a `TenantTx` because the *role* is the
 * boundary: running this inside a caller's `db.tenant()` transaction would run
 * it as `ocmgr_app`, which the append-only trigger refuses outright — and
 * that refusal is the safety property, not an inconvenience to route around.
 */
export async function redactMember(
  db: TenantDb,
  workspaceId: string,
  input: RedactMemberInput,
): Promise<RedactMemberResult> {
  const actor: Actor = input.actor ?? { type: 'user' };
  // The activity-ref surrogate's key: this erasure's alone, never stored.
  const refKey = randomBytes(32);
  const rawAccounts = new Map<string, readonly string[]>();
  const rawReceipts = new Map<string, Set<string>>();
  const namedReceipts = new Map<string, readonly string[]>();
  const redact = async (tx: TenantTx) => {
    // Vault fence exclusive: erases all personal data in the workspace (ADR 0053).
    await lockWorkspace(tx, 'exclusive', 'redact');
    await lockGraph(tx, 'exclusive', 'redact');
    const now = input.now ?? (await clockNow(tx));
    // Resolve under the same graph fence as merges and profile rebuilds.
    // Resolving before this transaction can erase an empty tombstone after
    // a concurrent merge has moved the person's identities to its survivor.
    // The redactor already has SELECT on members (migration 0002).
    const memberId = await resolveMemberId(tx, input.memberId);
    const { ownIds, twins, twinIds, tombstoned, erasedIds, holderIds, scope, ...plan } =
      await erasurePlan(tx, memberId);
    const identityIds = [...ownIds, ...twinIds, ...holderIds];
    const tombstonedIds = tombstoned.map((h) => h.memberId);
    if (input.expectedScopeVersion !== undefined) {
      // Previewing again would not clear this one: the preview names the survivor.
      if (memberId !== input.memberId.toLowerCase())
        throw new RequestRefusedError(
          'CONFLICT',
          `Member ${input.memberId} was merged into ${memberId}. Preview ${memberId} and confirm with the memberId that preview returns.`,
        );
      if (
        input.expectedScopeVersion !==
        erasureScopeVersion(memberId, ownIds, twins, tombstoned, scope, plan.alreadyErased)
      )
        throw new RequestRefusedError(
          'CONFLICT',
          'The member’s erasure scope changed. Preview it again before confirming.',
        );
    }
    const opaque = await rawInboundErasureScope(tx, identityIds, rawAccounts, rawReceipts);
    if ('inspect' in opaque) return opaque;
    const unattributed = await unattributedInboundScope(tx, identityIds, namedReceipts);
    if ('accounts' in unattributed) return unattributed;
    // Sink test receipts may contain mapped personal properties. Conservatively
    // invalidate all of this workspace's receipts, including in-flight posts.
    // Their keys remain consumed; a late completion cannot restore the result.
    await tx.execute(
      sql`update tool_idempotency set result = null, completed_at = clock_timestamp() where tool = 'send_sink_test'`,
    );
    /*
     * Rows on the erased id that were written about somebody else — after an
     * id swap, the other person's notes and labels from before the erased
     * person ever held it — go back to the member holding those accounts now
     * rather than staying on, or going with, the erased record.
     * Decided here; moved at the end, as the app role.
     */
    await tx
      .delete(schema.mcpSubscriptionMembers)
      .where(
        scopeWhere(
          scope,
          sql`${schema.mcpSubscriptionMembers.memberId}`,
          sql`${schema.mcpSubscriptionMembers.createdAt}`,
        ),
      );
    await tx.execute(
      sql`update outcome_tag_periods set member_id=null where ${scopeOverlapsWhere(scope, sql`outcome_tag_periods.member_id`, sql`outcome_tag_periods.entered_at`, sql`coalesce(outcome_tag_periods.left_at,clock_timestamp())`)}`,
    );
    const subjects = schema.communityActionSubjects;
    await tx
      .update(subjects)
      .set({ memberId: null })
      .where(
        and(
          scopeWhere(scope, sql`${subjects.memberId}`, sql`${subjects.createdAt}`),
          // Decided below, by account.
          sql`not exists (select 1 from community_actions a where a.workspace_id = ${subjects.workspaceId}
            and a.id = ${subjects.actionId} and a.kind = ${JOURNEY_KIND})`,
        ),
      );
    const journeyRuns = await accountRunIds(tx, identityIds);
    if (journeyRuns.length)
      await tx
        .update(subjects)
        .set({ memberId: null })
        .where(sql`${subjects.actionId} = any(${sql.param(journeyRuns)}::uuid[])`);
    // Who each piece of evidence was about when it was written (migration
    // 0383). Not dated by window: provider outcomes stamp the source's own
    // time, and only the insert trigger ever reads the column, so clearing it
    // wherever it names an id in scope loses no history.
    const actionEvidence = schema.communityActionEvidence;
    await tx
      .update(actionEvidence)
      .set({ memberId: null })
      .where(sql`${actionEvidence.memberId} = any(${sql.param(scope.memberIds)}::uuid[])`);
    // Either dispatch deletion can cascade to the runs anchoring outcome cases.
    const workflowRunIds = await tx.execute<{ id: string }>(sql`
      select r.id from activity_events a join outbound_events e
        on e.workspace_id = a.workspace_id and e.activity_id = a.id::text
          and e.topic = 'activity.created' and e.redacted_at is null
      join workflow_dispatches d on d.workspace_id = e.workspace_id and d.event_key = e.id::text
      join workflow_runs r on r.dispatch_id = d.id
      where a.workspace_id = ${tx.workspaceId}::uuid
        and a.identity_id = any(${sql.param(identityIds)}::uuid[])`);
    // A note a teammate sent an agent about this person (`member.sent`).
    await tx
      .delete(schema.agentMemberSends)
      .where(
        scopeWhere(
          scope,
          sql`${schema.agentMemberSends.memberId}`,
          sql`${schema.agentMemberSends.createdAt}`,
        ),
      );
    // A hand send to a Claude routine has no send row; its routine delivery
    // names the workflow dispatch instead (migration 0375). The send path holds
    // the same graph lock, so no reservation can land after this read.
    const routine = schema.routineDeliveries;
    await tx.execute(sql`select public.erase_workflow_dispatches(${tx.workspaceId}::uuid, array(
      select ${routine.eventId} from ${routine}
      where ${scopeWhere(scope, sql`${routine.memberId}`, sql`${routine.createdAt}`)}))`);
    const attributed = await attributedLabels(tx, scope, erasedIds);
    const restorations = await labelRestorations(tx, scope, attributed);
    const labels = withoutRestored(attributed, restorations);
    const provenanceObservations = await windowedProvenanceObservations(
      tx,
      scope,
      new Set(identityIds),
    );
    await eraseEphemeralReferences(tx, identityIds, scope, labels, provenanceObservations);
    // A journal lives longer than an ephemeral contact. Once the sweeper has
    // removed its ciphertext we cannot rule out this member. Check after the
    // contact scan so a concurrent sweep cannot remove evidence between them.
    await tx.execute(
      sql`update act_journal j set result = null
        where member_ids && ${sql.param([...new Set([input.memberId, memberId, ...scope.memberIds])])}::uuid[]
          or ephemeral_tokens is null
          or exists (select 1 from unnest(j.ephemeral_tokens) as consumed(token)
            where not exists (select 1 from ephemeral_refs r where r.token = consumed.token))`,
    );
    const inScope = (column: Parameters<typeof inArray>[0]) =>
      sql`${column} = any(${sql.param(scope.memberIds)}::uuid[])`;
    // A derived rank may include a historical holder or an erased twin's
    // activity. Drop the entire affected row now; refresh rebuilds survivors.
    await tx.execute(sql`delete from member_activity_ranks
      where member_id = any(${sql.param([...new Set([memberId, ...scope.memberIds, ...tombstonedIds])])}::uuid[])
        or member_id in (select member_id from identities
          where id = any(${sql.param(identityIds)}::uuid[]))`);
    for (const id of erasedIds) await eraseEnrichment(tx, id);
    if (identityIds.length > 0)
      await tx
        .delete(schema.entityImages)
        .where(sql`${schema.entityImages.identityId} = any(${sql.param(identityIds)}::uuid[])`);
    // Erasure follows every stored lookup key, even when current trust no
    // longer permits enriching it: a withdrawn verification does not remove
    // the provider's cached personal data. A live twin holder keeps its own
    // request; only these accounts' cached answers go.
    await eraseEnrichmentKeysOf(tx, identityIds);
    await eraseMigrationData(tx, identityIds, now);
    // The 14-day transport copy of what a source sent about this person
    // (ADR 0021, and ADR 0007's amendment): its payload goes now rather than
    // when the retention sweep gets to it.
    const likedRuns = await eraseDiscourseLikedAuthors(tx, identityIds);
    const inboundEvents = await eraseInbound(tx, identityIds, now, scope, likedRuns, [
      ...opaque.matched,
      ...unattributed.matched,
    ]);
    if (identityIds.length)
      await tx
        .update(schema.attendanceObservations)
        .set({
          eventId: null,
          spaceId: null,
          observedAt: null,
          occurredAt: null,
          basis: null,
          redactedAt: now,
        })
        .where(
          and(
            sql`${schema.attendanceObservations.identityId} = any(${sql.param(identityIds)}::uuid[])`,
            isNull(schema.attendanceObservations.redactedAt),
          ),
        );
    // Tracked links (ADR 0046): recipient tokens and personal clicks lose the
    // identity, source-reported attribution loses every field, and the credit
    // for their own conversions is dropped. Their rows remain, stamped.
    // Somebody else's credited to one of their clicks is decided again at the
    // end, by the app role.
    let citedConversions: string[] = [];
    if (identityIds.length) {
      citedConversions = (await eraseLinkIdentities(tx, identityIds, now)).cited;
      await eraseActivityAttributions(tx, identityIds, now);
    }
    if (identityIds.length)
      await tx.execute(sql`
        update non_person_accounts np
        set external_id = null, evidence = null, evidence_at = null, classified_at = null,
          cleared_at = null, cleared_by = null, redacted_at = ${now}
        where np.redacted_at is null and (np.connection_id, np.external_id) in (
          select i.connection_id, i.external_id from identities i
          where i.id = any(${sql.param(identityIds)}::uuid[])
        )`);
    if (identityIds.length)
      await tx
        .update(schema.eventRsvpObservations)
        .set({
          threadRef: null,
          rsvpStatus: null,
          basis: null,
          observedAt: null,
          redactedAt: now,
        })
        .where(
          and(
            sql`${schema.eventRsvpObservations.identityId} = any(${sql.param(identityIds)}::uuid[])`,
            isNull(schema.eventRsvpObservations.redactedAt),
          ),
        );
    if (identityIds.length)
      await tx
        .update(schema.identityQuizResults)
        .set({
          courseId: null,
          quizId: null,
          attemptId: null,
          attemptCreatedAt: null,
          result: null,
          observedAt: null,
          redactedAt: now,
        })
        .where(
          and(
            sql`${schema.identityQuizResults.identityId} = any(${sql.param(identityIds)}::uuid[])`,
            isNull(schema.identityQuizResults.redactedAt),
          ),
        );
    if (identityIds.length)
      await tx
        .update(schema.identityGamification)
        .set({ stats: null, observedAt: null, redactedAt: now })
        .where(
          and(
            sql`${schema.identityGamification.identityId} = any(${sql.param(identityIds)}::uuid[])`,
            isNull(schema.identityGamification.redactedAt),
          ),
        );
    if (identityIds.length)
      await tx
        .update(schema.presenceDays)
        .set({ firstAt: null, lastAt: null, redactedAt: now })
        .where(
          and(
            sql`${schema.presenceDays.identityId} = any(${sql.param(identityIds)}::uuid[])`,
            isNull(schema.presenceDays.redactedAt),
          ),
        );
    if (identityIds.length) {
      await tx.execute(sql`delete from crm_confirmations c using crm_assertions a
        where a.workspace_id = c.workspace_id and a.connection_id = c.connection_id
          and a.object_type = c.object_type and a.external_id = c.external_id and a.digest = c.digest
          and a.identity_id = any(${sql.param(identityIds)}::uuid[])`);
      await tx
        .update(schema.crmAssertions)
        .set({ data: null, redactedAt: now })
        .where(
          and(
            sql`${schema.crmAssertions.identityId} = any(${sql.param(identityIds)}::uuid[])`,
            isNull(schema.crmAssertions.redactedAt),
          ),
        );
    }
    // Notes are history, attributed like every other row: one written on
    // this id before it held any of the person's accounts is somebody else's,
    // and one that came onto another id with a wrong merge is theirs
    // (`attributedLabels`). A note goes with every revision of it.
    const erasedNotes =
      labels.notes.length === 0
        ? []
        : await tx
            .update(schema.notes)
            .set({ body: null, redactedAt: now })
            .where(
              and(
                sql`${schema.notes.id} = any(${sql.param(labels.notes)}::uuid[])`,
                isNull(schema.notes.redactedAt),
              ),
            )
            .returning({ id: schema.notes.id, memberId: schema.notes.memberId });
    if (labels.notes.length > 0)
      await tx
        .update(schema.noteRevisions)
        .set({ body: null })
        .where(sql`${schema.noteRevisions.noteId} = any(${sql.param(labels.notes)}::uuid[])`);
    const result: RedactMemberResult = {
      memberId,
      ...(memberId !== input.memberId.toLowerCase() ? { requestedMemberId: input.memberId } : {}),
      identities: ownIds.length,
      twins,
      tombstoned: tombstonedIds,
      observations: 0,
      activityEvents: 0,
      threadFacts: 0,
      inboundEvents,
      blockingKeys: 0,
      profileOverrides: 0,
      reviewItems: 0,
      judgments: 0,
      tags: 0,
      segments: 0,
      customValues: 0,
      profileCleared: false,
      attribution: {
        copies: scope.memberIds.filter((id) => id !== memberId),
        whole: scope.whole.filter((id) => id !== memberId),
        derivedSplits: scope.legacy.derived,
        unattributable: scope.legacy.unattributable,
        unattributableLabels: labels.unattributable,
        creationMembers: scope.legacy.creations,
      },
      auditId: '',
      redactedAt: now.toISOString(),
    };
    /*
     * Facts written by hand, by an API client or by an enrichment provider
     * onto a member while it held one of this person's accounts — a twin's
     * holder, the survivor of a wrong merge since undone, either side of an
     * id swap. A provider is asked with the member's
     * first strong key, which could be this person's verified address, and a
     * person typing a fact in reads the record built from both people's
     * accounts; which key or account a fact was about is not recorded. So they
     * are attributed by the write-time rule the labels are, against the member
     * the fact's identity sat on when it was written: written while that
     * member held the person's accounts it goes, otherwise it stays. A live
     * member's enrichment request and the cached answers for its own keys
     * stay, so its own values come back at the next enrichment without a paid
     * call. Only the scope this erasure windows (a re-run's closed twin
     * windows are not reopened).
     */
    const provenance = await eraseWindowedProvenance(tx, provenanceObservations, now);
    result.observations += provenance.observations;
    const windowedProvenance = [
      ...new Set([...plan.emptiedProvenance, ...provenance.since.keys()]),
    ].sort();
    // Where those facts went after they were written: a correction can be split
    // off onto a member that never held one of the person's accounts, and a
    // fact written during a wrong merge can stay with, or leave with, the other
    // person. Copies of the golden records built from them go too. An earlier
    // run that stopped halfway left its own spans on its audit row, ending when
    // it decided: what those members have been given since is theirs.
    const newFactWindows = await emptiedFactWindows(tx, provenance.since);
    const factWindows = [...plan.earlierFactWindows, ...newFactWindows];
    const records = widenScope(scope, factWindows);
    if (provenance.since.size > 0) await eraseCorrectedFrom(tx, records, provenance.said);
    // Who holds those identities now: their profile, keys and organisations are
    // derived again at the end, as the app role.
    const factHolders =
      windowedProvenance.length === 0
        ? []
        : (
            await tx
              .selectDistinct({ id: identities.memberId })
              .from(identities)
              .where(sql`${identities.id} = any(${sql.param(windowedProvenance)}::uuid[])`)
          )
            .map((row) => row.id)
            .filter((id) => id !== memberId && !tombstonedIds.includes(id));
    if (identityIds.length > 0) {
      // Bettermode hashes its external activity id: the root's postId lives
      // only in its payload, so resolve shared thread copies before clearing it.
      await eraseActivityContexts(tx, identityIds, now);
      await eraseThreadTitles(tx, identityIds, refKey);
      await eraseGroupDmRefs(tx, identityIds, refKey);
      for (const slice of chunk(identityIds)) {
        const rows = await tx
          .update(observations)
          .set({ value: null, valueNorm: null, redactedAt: now })
          .where(and(inArray(observations.identityId, slice), isNull(observations.redactedAt)))
          .returning({ id: observations.id });
        result.observations += rows.length;

        const events = await tx
          .update(activityEvents)
          .set({ payload: null })
          .where(and(inArray(activityEvents.identityId, slice), isNotNull(activityEvents.payload)))
          .returning({ id: activityEvents.id });
        result.activityEvents += events.length;
        // A source-chosen activity kind is arbitrary text, including names
        // and mailboxes. Preserve equality within this erasure, not the text.
        // A source can forge even an exact-looking marker with reversible hex.
        // Re-key every such value, including on repeats; syntax proves no
        // provenance. ocmgr's own vocabulary stays: reports, thread roots and
        // the Circle/Bettermode root recognition below read it.
        await tx
          .update(activityEvents)
          .set({
            type: sql`'erased:' || encode(hmac(convert_to(${activityEvents.type}, 'UTF8'), ${refKey}::bytea, 'sha256'), 'hex')`,
          })
          .where(
            and(
              inArray(activityEvents.identityId, slice),
              notInArray(activityEvents.type, VOCABULARY_TYPES),
            ),
          );
        /*
         * The ref locates the activity on its source and can say who wrote it:
         * a post URL whose slug is the title, a URL carrying a handle.
         * It is no key — a re-read dedupes on the external id —
         * but equal refs are compared, so it becomes a keyed surrogate: equal
         * stays equal among these rows, and the key, random per erasure and
         * never stored, makes it unguessable. `thread_ref` stays: it is the
         * conversation's key, from source ids, shared with everybody else's
         * rows in the thread (migration 0160 grants `ref` alone).
         */
        await tx
          .update(activityEvents)
          .set({
            ref: sql`'erased:' || encode(hmac(convert_to(${activityEvents.ref}, 'UTF8'), ${refKey}::bytea, 'sha256'), 'hex')`,
          })
          .where(
            and(
              inArray(activityEvents.identityId, slice),
              isNotNull(activityEvents.ref),
              // A channel (`#general`) names a place, not a person. A Slack
              // group DM's folder (`#mpdm-ada--bob--carol-1`) is made of its
              // members' usernames, so it is replaced like any other ref.
              sql`(${activityEvents.ref} not like '#%' or ${activityEvents.ref} like '#mpdm-%')`,
            ),
          );
        // A title can name or quote its author: the same rule as the payload.
        result.threadFacts += await redactThreadFacts(tx, slice, now);
        await tx.execute(sql`update activity_tone set label=null, probability=null, confidence=null, text_hash=null, redacted_at=${now}
          where redacted_at is null and activity_event_id in
          (select id from activity_events where identity_id in (${sql.join(
            slice.map((id) => sql`${id}::uuid`),
            sql`, `,
          )}))`);
        await tx.execute(sql`update activity_tags set removed_at = ${now}
          where activity_event_id in (select id from activity_events
            where identity_id in (${sql.join(
              slice.map((id) => sql`${id}::uuid`),
              sql`, `,
            )}))
            and removed_at is null`);

        // Counted here rather than after the delete because the audit row is
        // written in this transaction, and it should say what was erased.
        const [keys] = await tx
          .select({ n: sql<number>`count(*)::int` })
          .from(identityKeys)
          .where(inArray(identityKeys.identityId, slice));
        result.blockingKeys += keys?.n ?? 0;
      }
      // Labels hang off the *member*, not the identities, so they are counted
      // once rather than per slice: the erased member's, and the ones on other
      // ids attributed to this person.
      result.tags = labels.tags.length;
      result.segments = labels.segments.length;
      result.customValues = labels.customValues.length;

      // Counted here and cleared by the app role, the same split the
      // blocking keys use, and for the same reason: the redactor has no UPDATE
      // grant on review items.
      const reviewIds = new Set<string>();
      for (const slice of chunk(identityIds)) {
        const items = await tx
          .select({ id: reviewItems.id })
          .from(reviewItems)
          .where(openReviewOf(slice));
        // Both endpoints can belong to this member but fall in different
        // chunks. The clearing pass closes the pair once, so count it once.
        for (const item of items) reviewIds.add(item.id);
      }
      result.reviewItems = reviewIds.size;
      await eraseMatchEvidence(tx, identityIds, scope);
      await eraseOperatorReasons(tx, identityIds, scope);
      /*
       * Counted in one statement over every identity, **not** chunked (ADR
       * 0035). A judgment names two identities, so a member with
       * more than one chunk's worth of them has pairs whose two sides fall in
       * different slices — and `or(a in slice, b in slice)` counts such a pair
       * once per slice while `eraseJudgments` clears it once. The
       * reconciliation below would then throw *after* the erasure committed,
       * failing the one request the law gives no discretion about.
       * Bind the identity set as arrays: two scalar lists exceed Postgres's
       * 65,535-parameter limit at 32,768 registration identities.
       */
      const [rows] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(schema.judgments)
        .where(
          and(
            sql`(${schema.judgments.aIdentityId} = any(${sql.param(identityIds)}::uuid[])
              or ${schema.judgments.bIdentityId} = any(${sql.param(identityIds)}::uuid[]))`,
            isNull(schema.judgments.redactedAt),
          ),
        );
      result.judgments += rows?.n ?? 0;
    }

    // A pinned, human-typed override of a member's name, email or company.
    // `recomputeProfiles` feeds active overrides to `buildProfile`, so leaving
    // one behind means the next `profiles rebuild` writes the erased value back
    // into `member_profiles.attrs` and into the search vector built from it.
    // `value` is NOT NULL, so it is emptied rather than nulled; `removed_at`
    // stops it winning survivorship. Migration 0018 is the grant.
    // Written at `created_at`, against the member it names; overrides never
    // move between members.
    const overrides = await tx
      .update(profileOverrides)
      .set({ value: '', removedAt: sql`coalesce(${profileOverrides.removedAt}, ${now})` })
      .where(
        and(
          inScope(profileOverrides.memberId),
          scopeWhere(scope, sql`${profileOverrides.memberId}`, sql`${profileOverrides.createdAt}`),
          or(sql`${profileOverrides.value} <> ''`, isNull(profileOverrides.removedAt)),
        ),
      )
      .returning({ id: profileOverrides.id, memberId: profileOverrides.memberId });
    result.profileOverrides = overrides.length;

    // Status edits, merge conflicts and splits snapshot personal text into the
    // audit log. Erasing the live labels alone leaves those copies in the
    // database and its backups. Preserve each event's actor, subjects and graph
    // history; blank only these personal-label payloads, including pre-merge
    // aliases.
    await eraseLabelSnapshots(tx, scope, labels.moves);

    /*
     * Golden records. The erased member's goes, and a holder tombstoned with
     * it. A tombstone's is frozen — merge losers keep their last golden record,
     * and ordinary profile rebuilds visit active members only — so it is a
     * copy when the scope says so of the
     * moment it was written (`updated_at`), or of any moment when the tombstone
     * is whole. An active member's is derived from the accounts it holds now,
     * none of which is this person's, or a twin whose values were just nulled;
     * it is blanked here when it was built while it held
     * theirs, or from an override or a fact just emptied, and rebuilt from
     * what it holds at the end.
     */
    const rebuilt = new Set(
      overrides.map((o) => o.memberId).filter((id) => !erasedIds.includes(id)),
    );
    const profile = await tx
      .update(memberProfiles)
      .set({ attrs: {}, why: {}, version: sql`${memberProfiles.version} + 1`, updatedAt: now })
      .where(
        or(
          sql`${memberProfiles.memberId} = any(${sql.param(erasedIds)}::uuid[])`,
          and(
            sql`${memberProfiles.memberId} = any(${sql.param(records.memberIds)}::uuid[])`,
            or(
              scopeWhere(
                records,
                sql`${memberProfiles.memberId}`,
                sql`${memberProfiles.updatedAt}`,
              ),
              sql`${memberProfiles.memberId} = any(${sql.param([...rebuilt])}::uuid[])`,
            ),
          ),
        ),
      )
      .returning({ memberId: memberProfiles.memberId });
    result.profileCleared = profile.length > 0;
    // Ids rebuilt at the end: never an erased or tombstoned one.
    const others = [...new Set([...records.memberIds, ...factHolders])].filter(
      (id) => !erasedIds.includes(id),
    );
    const activeOthers =
      others.length === 0
        ? []
        : (
            await tx
              .select({ id: schema.members.id })
              .from(schema.members)
              .where(
                and(
                  sql`${schema.members.id} = any(${sql.param(others)}::uuid[])`,
                  eq(schema.members.status, 'active'),
                ),
              )
          ).map((m) => m.id);

    // Runs name their activity event. Collect the ones about these accounts
    // before redaction clears the link.
    const activityEventIds = await tx.execute<{ id: string }>(sql`
      select e.id from activity_events a join outbound_events e
        on e.workspace_id = a.workspace_id and e.activity_id = a.id::text
          and e.topic = 'activity.created' and e.redacted_at is null
      where a.workspace_id = ${tx.workspaceId}::uuid
        and a.identity_id = any(${sql.param(identityIds)}::uuid[])`);
    await redactOutboundEvents(tx, scope, identityIds, now, factWindows);

    // Wait for event and dispatch writers before cases, then take a fresh
    // snapshot for signals queued by a writer holding a case.
    const cases = await tx.execute<{ id: string }>(sql`
      update outcome_cases set member_id=null,anchor_id=gen_random_uuid(),activity_id=null,
        observed_id=null,observed_at=null,action_id=null,action_at=null,action_state=null,next_check=null,
        sink_due=false,state='erased'
      where member_id = any(${sql.param(scope.memberIds)}::uuid[])
        and (${scopeWhere(scope, sql`outcome_cases.member_id`, sql`outcome_cases.created_at`)}
          or anchor_id = any(${sql.param(workflowRunIds.rows.map((r) => r.id))}::uuid[]))
      returning id`);
    // Somebody else's result that rested on what the erased person did while
    // the two were merged: look again. A reply by the team did answer them.
    const reopened = await tx.execute<{ id: string }>(sql`
      update outcome_cases set state='pending',observed_id=null,observed_at=null,next_check=now()
      where workspace_id = ${tx.workspaceId}::uuid and member_id is not null and state='met'
        and definition->>'goal' not in ('segment','team_reply')
        and observed_id in (select a.id from activity_events a
          where a.identity_id = any(${sql.param(identityIds)}::uuid[]))
      returning id`);
    await tx.execute(
      sql`update signal_deliveries set member_id=null,related_members=null,data='{}',next_try=null,state='erased'
        where (member_id = any(${sql.param(scope.memberIds)}::uuid[]) and (
          ${scopeWhere(scope, sql`signal_deliveries.member_id`, sql`signal_deliveries.created_at`)}
          -- A correction or run can name the old entry after a split.
          or ((topic like 'outcome.%' or topic like 'workflow.%')
            and data->>'case_id' = any(${sql.param(cases.rows.map((c) => c.id))}::text[]))
          -- So can a run that their activity started and that ended after it.
          or (topic like 'workflow.%'
            and data->>'trigger_ref' = any(${sql.param(activityEventIds.rows.map((e) => e.id))}::text[]))
          -- Another erasure may already have stripped the triggering event.
          or (data ? 'identity_ref' and data->>'identity_ref' in (
            select outcome_ref(hook_id, account, 'identity:') from unnest(${sql.param(identityIds)}::uuid[]) account))))
        -- What was said of a result that rested on their activity.
        or (topic like 'outcome.%' and data->>'state' = 'met'
          and data->>'case_id' = any(${sql.param(reopened.rows.map((c) => c.id))}::text[]))
        or (related_members is not null and related_members && ${sql.param(scope.memberIds)}::uuid[]
          and exists(select from unnest(related_members) r(id)
          where ${scopeWhere(scope, sql`r.id`, sql`created_at`)}))`,
    );

    const decidedAt = input.now ?? (await clockNow(tx));
    // The audit row records the erasure; it carries counts, never values.
    const [audit] = await tx
      .insert(auditEvents)
      .values({
        actorType: actor.type,
        actorId: actor.id ?? null,
        action: 'member.redacted',
        subjects: {
          memberId,
          identityIds: ownIds,
          // Ids only. `erasedTwinIdentities` reads `twinIdentityIds`.
          ...(twins.length > 0 ? { twinIdentityIds: twinIds } : {}),
          // Members whose organisations are held until the app role
          // derives them again (migration 0280): holders of a twin, and of a
          // fact emptied above.
          ...(twins.length > 0 || factHolders.length > 0
            ? {
                twinMemberIds: [
                  ...new Set([...twins.map((t) => t.memberId), ...factHolders]),
                ].sort(),
              }
            : {}),
          ...(tombstonedIds.length > 0 ? { tombstonedMemberIds: tombstonedIds } : {}),
        },
        before: null,
        after: {
          attribution: result.attribution,
          decidedAt: decidedAt.toISOString(),
          ...(twins.length > 0 ? { twins } : {}),
          ...(tombstonedIds.length > 0 ? { tombstoned: tombstoned } : {}),
          ...(windowedProvenance.length > 0 ? { provenance: windowedProvenance } : {}),
          // This run's alone: whoever reads them reads every row of the erasure.
          ...(newFactWindows.length > 0
            ? { factWindows: storedFactWindows(closeWindowsAt(newFactWindows, decidedAt)) }
            : {}),
          ...(labels.shown.length > 0
            ? { labelWindows: storedFactWindows(closeWindowsAt(labels.shown, decidedAt)) }
            : {}),
          notes: erasedNotes.length,
          observations: result.observations,
          activityEvents: result.activityEvents,
          ...(result.threadFacts > 0 ? { threadFacts: result.threadFacts } : {}),
          inboundEvents: result.inboundEvents,
          blockingKeys: result.blockingKeys,
          profileOverrides: result.profileOverrides,
          reviewItems: result.reviewItems,
          judgments: result.judgments,
          tags: result.tags,
          segments: result.segments,
          customValues: result.customValues,
          profileCleared: result.profileCleared,
        },
        reason: input.reason,
        createdAt: now,
      })
      .returning({ id: auditEvents.id });
    if (audit === undefined) throw new Error('redaction audit insert returned no row');
    result.auditId = audit.id;
    /*
     * Each tombstoned holder's own erasure marker: the row every erased-member
     * fence reads (`erasedGuard`, `memberNotErasedSql`, the
     * analytics views, the sink sweep, segment and organisation rebuilds), so
     * the holder is refused writes, matching, segments, organisations,
     * profile rebuilds and sink upserts exactly as this member is.
     * `tombstoneOf` names the erasure it came with and is what leaves it out
     * of lists, counts and exports (`notErasureTombstoneSql`). Ids only.
     */
    for (const holder of tombstoned.filter((h) => !plan.alreadyMarked.has(h.memberId)))
      await tx.insert(auditEvents).values({
        actorType: actor.type,
        actorId: actor.id ?? null,
        action: 'member.redacted',
        subjects: {
          memberId: holder.memberId,
          identityIds: holder.identityIds,
          tombstoneOf: memberId,
        },
        before: null,
        after: { tombstoned: true, erasure: audit.id },
        reason: input.reason,
        createdAt: now,
      });
    const twinMembers = [...new Set([...twins.map((t) => t.memberId), ...factHolders])];
    return {
      result,
      now,
      alreadyErased: plan.alreadyErased,
      identityIds,
      scope,
      labels,
      activeOthers,
      restorations,
      labelHolders: [
        ...new Set([
          ...erasedNotes.flatMap((n) => (n.memberId === null ? [] : [n.memberId])),
          ...labels.tags.map((r) => r.memberId),
          ...labels.segments.map((r) => r.memberId),
          ...labels.customValues.map((r) => r.memberId),
        ]),
      ],
      twinMembers,
      windowedProvenance,
      tombstoned,
      citedConversions,
      announced: [...ownIds, ...twinIds],
    };
  };
  type Redacted = Exclude<
    Awaited<ReturnType<typeof redact>>,
    { inspect: unknown } | { accounts: unknown }
  >;
  // The rest, as the app role, removes derived data outside
  // `ocmgr_redactor`'s limited DELETE grants.
  //
  // Blocking keys are the erased values in another shape: an email's local
  // part, a name's phonetic key, an avatar band. Leaving them would leave the
  // member matchable — and partly reconstructable — on data that is supposed
  // to be gone. Rebuild from what remains: erased observations contribute no
  // keys, and the permanent tombstone refuses new ones.
  //
  // Labels are the community's current opinion about the person — a tag, a
  // segment they were put in, a custom field somebody filled in. None of it is
  // history, and all of it is about a person we have been asked to forget, so
  // it goes with the values (ADR 0023). The tag and segment *definitions* stay:
  // they belong to the workspace, not to this member.
  const finish = async (tx: TenantTx, result: Redacted) => {
    const ids = result.identityIds;
    const { now } = result;
    const memberId = result.result.memberId;
    const erasedIds = [memberId, ...result.tombstoned.map((h) => h.memberId)];
    const erasedList = sql`select unnest(${sql.param(erasedIds)}::uuid[])`;
    await eraseSlackActorCaches(tx, ids);
    // Derived from reads of these accounts, and no use to anyone once they are gone.
    await tx
      .delete(schema.crmFieldStates)
      .where(sql`${schema.crmFieldStates.identityId} = any(${sql.param(ids)}::uuid[])`);
    await tx
      .delete(schema.crmClearRebuilds)
      .where(sql`${schema.crmClearRebuilds.identityId} = any(${sql.param(ids)}::uuid[])`);
    // A completed erasure closed the duplicate holders too. Look up their
    // accounts for routing only, without reopening any membership windows.
    const recipients = [...ids];
    if (result.alreadyErased) {
      const sources = await tx.execute<{ connection_id: string }>(sql`
        select distinct connection_id from identities where member_id = ${memberId}::uuid`);
      for (const { connection_id } of sources.rows) {
        const connections = await scopeConnectionIds(tx, connection_id);
        if (connections.length < 2) continue;
        const copies = await tx.execute<{ id: string }>(sql`
          select i.id from identities own join identities i on i.external_id = own.external_id
          where own.member_id = ${memberId}::uuid and own.connection_id = ${connection_id}::uuid
            and i.connection_id = any(${sql.param(connections)}::uuid[])`);
        for (const copy of copies.rows) recipients.push(copy.id);
      }
    }
    // The web copies the picker label into an unnamed rule. Compare the
    // whole suffix literally while the old label is still available.
    const suffix = sql`' → DM · ' || r.destination_user_name`;
    await tx.execute(sql`update routing_rules r set destination_user_name = null,
        name = case when right(r.name, length(${suffix})) = ${suffix}
          then left(r.name, -length(r.destination_user_name)) || 'Saved colleague'
          else r.name end
      from identities i where i.id = any(${sql.param(recipients)}::uuid[])
        and i.connection_id = r.destination_connection_id
        and i.external_id = r.destination_user_id and r.destination_user_name is not null`);
    // Capture keys before profile/organisation recomputes remove memberships.
    // Include other holders whose derived profiles this erasure rebuilds.
    const logoKeys = await tx.execute<{ key: string }>(sql`
      select distinct o.key from organisations o
      join organisation_members om on om.organisation_id = o.id
      where om.member_id = any(${sql.param([memberId, ...result.twinMembers, ...result.activeOthers])}::uuid[])
    `);
    /*
     * The restoration is a write onto the member it gives rows back to, and
     * is dated like one: by a clock read here, under the graph lock, and not
     * by a `now` that a caller read before this erasure queued for its locks. A
     * merge onto that member can commit while it waits, and a carry or a status
     * dated before that merge's window would survive an erasure of the
     * merged-in person. `now` stays the erasure's own time.
     */
    const restoredAt = await clockNow(tx);
    // Before the counts: what goes back to somebody else is not removed.
    // The redactor has already cleared the journal. Do not reconstruct a
    // legacy tag interval while deleting the corresponding live label.
    await tx.execute(sql`select set_config('ocmgr.outcome_erasing','on',true)`);
    await restoreLabels(tx, memberId, result.restorations, restoredAt);
    // The audit/response counts are what the redactor observed. Check the
    // clean-up against what is there now: rows given back above are not owed.
    const [expected] = (
      await tx.execute<{ labels: number; review: number; judgments: number }>(sql`
        with erased_identities as (select id from ${identities} where id = any(${sql.param(ids)}::uuid[]))
        select
          ((select count(*) from ${memberTags} where member_id in (${erasedList})) +
           (select count(*) from ${segmentMembers} where member_id in (${erasedList})) +
           (select count(*) from ${memberCustomValues} where member_id in (${erasedList})) +
           ${attributedElsewhere(result.labels, erasedIds)})::int as labels,
          (select count(*)::int from ${reviewItems} where status in ('open', 'skipped') and
            (a_identity_id in (select id from erased_identities) or b_identity_id in (select id from erased_identities))) as review,
          (select count(*)::int from ${schema.judgments} where redacted_at is null and
            (a_identity_id in (select id from erased_identities) or b_identity_id in (select id from erased_identities))) as judgments
      `)
    ).rows;
    if (!expected) throw new Error('redaction cleanup count returned no row');
    if (ids.length > 0) await rebuildKeys(tx, ids);
    // A live member's provenance identity keeps its other facts; its keys
    // are rebuilt from them rather than checked for none.
    if (result.windowedProvenance.length > 0) await rebuildKeys(tx, result.windowedProvenance);
    for (const slice of chunk(ids)) {
      const remaining = await tx.execute(sql`
        select 1 from identity_keys k
        where k.identity_id in (${sql.join(
          slice.map((id) => sql`${id}::uuid`),
          sql`, `,
        )})
        limit 1
      `);
      if (remaining.rows.length)
        throw new Error('redaction left blocking keys on an erased identity');
    }
    const labels = await clearMemberLabels(tx, erasedIds, {
      scope: result.scope,
      labels: result.labels,
    });
    await tx.execute(sql`select set_config('ocmgr.outcome_erasing','off',true)`);
    /*
     * The golden records of the other active ids that held this person's
     * accounts, rebuilt from the accounts they hold now — which no longer
     * include any of this person's but a twin whose values are gone,
     * and whose overrides written in that time were emptied
     * above. This is what makes a derived row need no date: it is recomputed
     * rather than attributed.
     */
    const rebuild = [...new Set([...result.activeOthers, ...result.twinMembers])].filter(
      (id) => !erasedIds.includes(id),
    );
    /*
     * The organisations aggregate is derived from the addresses that have just
     * been erased, so it is recomputed rather than left: an `organisation_members`
     * row is "this person works at Acme" restated, and Acme's member count is
     * that fact totalled. The refresh drops memberships derived from erased
     * addresses and retained GitHub memberships. A company survives while other
     * qualifying members remain.
     *
     * All of them at once and before the profiles: while one of these rows is
     * still held, its organisation is hidden, and whoever is looked at then
     * would leave the segments that name it only to enter them again. Nobody is
     * looked at until the profiles are back either: they are blank here.
     */
    const held = [...new Set([memberId, ...result.twinMembers, ...result.activeOthers])];
    const coworkers = new Set<string>();
    const renamedCoworkers = new Set<string>();
    await refreshOrganisationsFor(tx, held, {
      evaluateSegments: false,
      coworkers,
      renamedCoworkers,
    });
    // Looks at every segment for these members itself.
    if (rebuild.length > 0) await recomputeProfiles(tx, rebuild, { membershipChanged: true });
    // Also with links switched off: an answer may not go on citing these clicks.
    await reresolveActivities(tx, result.citedConversions);
    await evaluateSegmentsFor(
      tx,
      held.filter((id) => !rebuild.includes(id)),
      { by: 'organisations.refresh' },
    );
    // A copy that a merge carried further can go from a member that never held
    // the person's accounts, and a filter can ask about it.
    const others = result.labelHolders.filter(
      (id) => !erasedIds.includes(id) && !held.includes(id),
    );
    if (others.length > 0) await evaluateSegmentsFor(tx, others, { by: 'labels.erased' });
    await announceErasedLabels(tx, labels.others, now);
    for (const id of held) {
      coworkers.delete(id);
      renamedCoworkers.delete(id);
    }
    await evaluateCoworkers(tx, coworkers, renamedCoworkers, { by: 'organisations.refresh' });
    // A protected organisation can outlive its sole member. Its logo cannot;
    // the same eligibility check also fences a fetch that started before erasure.
    if (logoKeys.rows.length > 0) {
      const imageSettings = await getWorkspaceSettings(tx);
      await tx.execute(sql`delete from entity_images ei
        where ei.organisation_key = any(${sql.param(logoKeys.rows.map((row) => row.key))}::text[])
        and not exists (select 1 from organisations o where o.key = ei.organisation_key
          and ${logoEligibleOrganisationSql(imageSettings)})`);
    }
    /*
     * `member.redacted` (ADR 0017), here rather than above,
     * and that is the grant talking: `ocmgr_redactor` holds SELECT on
     * `outbound_events` plus column-scoped erasure UPDATE, but no INSERT, so the role that
     * erases cannot also announce. It carries ids and nothing else — an event
     * about a deletion must not be a surviving copy of what was deleted.
     */
    await recordMemberRedacted(tx, memberId, result.announced, now);
    // A tombstoned holder's own erasure, owed downstream like this member's:
    // every sink that ever sent it hears a redact, and a destination its id.
    for (const holder of result.tombstoned)
      await recordMemberRedacted(tx, holder.memberId, holder.identityIds, now);
    let review = 0;
    for (const slice of chunk(ids)) {
      const rows = await tx
        .update(reviewItems)
        .set({ evidence: [], breakdown: SCRUBBED_BREAKDOWN, status: 'stale', updatedAt: now })
        .where(openReviewOf(slice))
        .returning({ id: reviewItems.id });
      review += rows.length;
      // A decided item keeps its status and its `updated_at` (when it was
      // decided); only the text goes. Not counted: the reconciliation below is
      // about the open queue, and a re-run finds nothing new to clear.
      await tx
        .update(reviewItems)
        .set({ evidence: [], breakdown: SCRUBBED_BREAKDOWN })
        .where(decidedReviewOf(slice));
    }
    // Here rather than as the redactor for the same reason the
    // review items are: `judgments` is written by the app role and the two
    // columns erasure touches are the only ones it may update at all.
    const judgments = await eraseJudgments(tx, ids, now);
    return { result: result.result, labels, review, judgments, expected };
  };
  // Read what is waiting before the first locked pass. That pass works the
  // scope out again, and asks for any account this one did not see.
  const expected = await db.tenant(workspaceId, async (tx) => {
    const plan = await erasurePlan(tx, await resolveMemberId(tx, input.memberId));
    return inboundAccountsOf(tx, [...plan.ownIds, ...plan.twinIds, ...plan.holderIds]);
  });
  await findUnattributedInbound(db, workspaceId, expected, namedReceipts);
  const erase = async (retries = 2) => {
    for (;;) {
      try {
        return await db.erasure(workspaceId, redact, async (tx, redacted) =>
          'inspect' in redacted || 'accounts' in redacted ? redacted : finish(tx, redacted),
        );
      } catch (error) {
        // Nothing was written. It holds many rows, so a deadlock with a writer
        // outside the fences is most likely to pick on this one.
        if (retries-- <= 0 || pgError(error)?.code !== '40P01') throw error;
      }
    }
  };
  let derived = await erase();
  while ('inspect' in derived || 'accounts' in derived) {
    if ('inspect' in derived)
      await rawInboundAccountKeys(db, workspaceId, derived.inspect, rawAccounts);
    else await findUnattributedInbound(db, workspaceId, derived.accounts, namedReceipts);
    derived = await erase();
  }
  const counted = derived.expected.labels;
  const removed = derived.labels.tags + derived.labels.segments + derived.labels.customValues;
  if (removed !== counted) {
    throw new Error(`redaction counted ${counted} labels but removed ${removed}`);
  }
  if (derived.judgments !== derived.expected.judgments) {
    throw new Error(
      `redaction counted ${derived.expected.judgments} judgments but cleared ${derived.judgments}`,
    );
  }
  if (derived.review !== derived.expected.review) {
    throw new Error(
      `redaction counted ${derived.expected.review} review items but cleared ${derived.review}`,
    );
  }
  return derived.result;
}

/**
 * The stored copies of the scorer's lines about the person (ADR 0016): the
 * evidence of every link naming one of their accounts, and the
 * breakdown of every decision on a review item naming one. A manual merge's
 * link is drawn between two of the members' first accounts and its evidence
 * names the members, so a link whose `members` names a member while it held
 * the person's accounts (the scope's window, the rule labels are attributed
 * by) is theirs too. As the redactor, beside the values it
 * quotes; the rows, their ids and their shape stay.
 */
async function eraseMatchEvidence(
  tx: TenantTx,
  identityIds: readonly string[],
  scope: ErasureScope,
): Promise<void> {
  const links = schema.links;
  const evidence = sql`${links.evidence}`;
  const members = sql`case when jsonb_typeof(${evidence} -> 'members') = 'array'
    then ${evidence} -> 'members' else '[]'::jsonb end`;
  const named = scopeWhere(scope, sql`m.id`, sql`${links.createdAt}`);
  if (scope.windows.length > 0)
    await tx
      .update(links)
      .set({ evidence: scrubbedEvidence(evidence) })
      .where(
        and(
          sql`exists (select 1 from jsonb_array_elements_text(${members}) m(id) where ${named})`,
          sql`${scrubbedEvidence(evidence)} is distinct from ${evidence}`,
        ),
      );
  for (const slice of chunk(identityIds)) {
    await tx
      .update(links)
      .set({ evidence: scrubbedEvidence(evidence) })
      .where(
        and(
          or(inArray(links.aIdentityId, slice), inArray(links.bIdentityId, slice)),
          sql`${scrubbedEvidence(evidence)} is distinct from ${evidence}`,
        ),
      );
    const decisions = schema.matchDecisions;
    const breakdown = sql`${decisions.breakdown}`;
    await tx
      .update(decisions)
      .set({ breakdown: scrubbedEvidence(breakdown) })
      .where(
        and(
          inArray(
            decisions.reviewItemId,
            tx
              .select({ id: reviewItems.id })
              .from(reviewItems)
              .where(
                or(
                  inArray(reviewItems.aIdentityId, slice),
                  inArray(reviewItems.bIdentityId, slice),
                ),
              ),
          ),
          sql`${scrubbedEvidence(breakdown)} is distinct from ${breakdown}`,
        ),
      );
  }
}

/**
 * The reasons operators typed about the person (ADR 0016):
 * why a link was removed, why two accounts are not the same, why a merge,
 * unmerge, split or review decision was made. They are free text and name
 * people ("Ada's work and personal accounts"), so they go with the values,
 * attributed as the scorer's lines are: a link or a "not the same" naming one
 * of the person's accounts, a manual link naming a member while it held them,
 * and an audit row whose subjects name one of the accounts, or a member while
 * it held them. Everything else on those rows stays — who, when, what, and the
 * ids — and an erasure's own `member.redacted` reason is the record of the
 * erasure, so it is never touched. A reason the system wrote ("labels follow
 * the member that kept the identities") is a fixed product string about no
 * one, and stays too: the rule is about what people typed. Migration 0164 grants `reason` on `links`
 * and `negative_assertions`; migration 0005 grants `audit_events.reason`.
 * `match_decisions` has no reason of its own.
 */
async function eraseOperatorReasons(
  tx: TenantTx,
  identityIds: readonly string[],
  scope: ErasureScope,
): Promise<void> {
  const links = schema.links;
  const assertions = schema.negativeAssertions;
  const members = sql`case when jsonb_typeof(${links.evidence} -> 'members') = 'array'
    then ${links.evidence} -> 'members' else '[]'::jsonb end`;
  if (scope.windows.length > 0)
    await tx
      .update(links)
      .set({ reason: null })
      .where(
        and(
          isNotNull(links.reason),
          // A product string only when both ends of the link are the system's:
          // a person's link removed by the system keeps whatever reason the row held.
          sql`not (${links.createdByType} = 'system' and coalesce(${links.removedByType}::text, 'system') = 'system')`,
          sql`exists (select 1 from jsonb_array_elements_text(${members}) m(id)
            where ${scopeWhere(scope, sql`m.id`, sql`${links.createdAt}`)})`,
        ),
      );
  for (const slice of chunk(identityIds)) {
    await tx
      .update(links)
      .set({ reason: null })
      .where(
        and(
          isNotNull(links.reason),
          // A product string only when both ends of the link are the system's:
          // a person's link removed by the system keeps whatever reason the row held.
          sql`not (${links.createdByType} = 'system' and coalesce(${links.removedByType}::text, 'system') = 'system')`,
          or(inArray(links.aIdentityId, slice), inArray(links.bIdentityId, slice)),
        ),
      );
    // One "not the same" decision is a group of rows, one per pair of the two
    // members' accounts then, and its reason is on each: that whole group goes
    // when any row of it names one of the person's accounts. A bulk undo
    // writes every pair it separated under one group too (`unmerge-bulk.ts`,
    // whose audit rows carry the same `group_id`), and most of those pairs are
    // other people's: there only the rows naming the person lose the reason.
    const naming = or(
      inArray(assertions.aIdentityId, slice),
      inArray(assertions.bIdentityId, slice),
    );
    await tx
      .update(assertions)
      .set({ reason: null })
      .where(
        and(
          isNotNull(assertions.reason),
          sql`${assertions.authorType} <> 'system'`,
          or(
            naming,
            and(
              inArray(
                assertions.groupId,
                tx.select({ g: assertions.groupId }).from(assertions).where(naming),
              ),
              sql`not exists (select 1 from ${auditEvents} bulk
                where bulk.group_id = ${assertions.groupId})`,
            ),
          ),
        ),
      );
  }
  const accounts = JSON.stringify(identityIds);
  await tx.execute(sql`update ${auditEvents} a set reason = null
    where a.reason is not null and a.action <> 'member.redacted' and a.actor_type <> 'system'
      and exists (select 1 from jsonb_path_query(a.subjects, 'strict $.**') v(x)
        where jsonb_typeof(v.x) = 'string'
          and (${accounts}::jsonb ? (v.x #>> '{}')
            or ${scopeWhere(scope, sql`v.x #>> '{}'`, sql`a.created_at`)}))`);
  // A reversal that withdraws "not the same" decisions names the assertions
  // rather than the accounts in them (`undoGroup`).
  for (const slice of chunk(identityIds))
    await tx.execute(sql`update ${auditEvents} a set reason = null
      where a.action = 'negative_assertion.revoked' and a.reason is not null
        and a.actor_type <> 'system' and jsonb_typeof(a.subjects -> 'assertionIds') = 'array'
        and a.subjects -> 'assertionIds' ?| array(select n.id::text from ${assertions} n
          where n.a_identity_id = any(${sql.param(slice)}::uuid[])
            or n.b_identity_id = any(${sql.param(slice)}::uuid[]))`);
  // A correction or enrichment fact records the value written and the golden
  // record's value before it (`fragments.ts`): both are this person's data.
  await tx.execute(sql`update ${auditEvents} a set before = null, after = null
    where a.action = 'profile.corrected'
      and (a.before is not null or a.after is not null)
      and (${accounts}::jsonb ? (a.subjects ->> 'identityId')
        or ${scopeWhere(scope, sql`a.subjects ->> 'memberId'`, sql`a.created_at`)})`);
}

/**
 * What a later correction says it replaced. A `profile.corrected` row keeps the
 * golden record's value from before it, so one written while a member carried an
 * emptied fact can quote the erased person, on a member that never held an
 * account of theirs. Only a value one of those facts `said` goes: what that
 * member's own corrections replaced since, and the new value, are theirs. A
 * field with many values keeps its others. The row that wrote an emptied fact,
 * the first on that account and field after it, loses the same value too, whoever
 * held the account: one typed just after a split is dated within the slack of
 * the erased person's window.
 */
async function eraseCorrectedFrom(
  tx: TenantTx,
  records: ErasureScope,
  said: readonly SaidFact[],
): Promise<void> {
  // Everything `String.trim` takes off, which the stored fact went through:
  // `\s` alone leaves a no-break space.
  const blank = '[\\s\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff]+';
  const same = (value: SQL) =>
    sql`lower(f.value) = lower(regexp_replace(${value}, ${`^${blank}|${blank}$`}, '', 'g'))`;
  const quotes = (value: SQL) => sql`exists (
    select 1 from jsonb_to_recordset(${JSON.stringify(said)}::jsonb) as f(field text, value text)
    where f.field = a.subjects ->> 'field' and ${same(value)})`;
  const before = sql`a.before -> 'value'`;
  await tx.execute(sql`update ${auditEvents} a set before = case jsonb_typeof(${before})
        when 'array' then jsonb_build_object('value', coalesce((
          select jsonb_agg(v.value) from jsonb_array_elements(${before}) v
          where not ${quotes(sql`v.value #>> '{}'`)}), '[]'::jsonb))
        else null end
    where a.action = 'profile.corrected' and a.before is not null
      and ${scopeWhere(records, sql`a.subjects ->> 'memberId'`, sql`a.created_at`)}
      and exists (
        select 1 from jsonb_array_elements(
          case jsonb_typeof(${before}) when 'array' then ${before}
            else jsonb_build_array(${before}) end) v
        where ${quotes(sql`v.value #>> '{}'`)})`);
  // A fact can have no such row, like the avatar check's own: then the first
  // one after it is somebody's later correction, and says something else.
  await tx.execute(sql`update ${auditEvents} set after = null where id in (
    select a.id from jsonb_to_recordset(${JSON.stringify(said)}::jsonb)
        as f("identityId" text, field text, value text, at timestamptz)
      cross join lateral (select e.id, e.after from ${auditEvents} e
        where e.action = 'profile.corrected' and e.created_at >= f.at
          and e.subjects ->> 'identityId' = f."identityId" and e.subjects ->> 'field' = f.field
        order by e.created_at, e.id limit 1) a
    where ${same(sql`a.after ->> 'value'`)})`);
}

/**
 * How a connector ties a reply to the root of its thread, for the connectors
 * that copy the root's title, or a slug made from it, onto other people's rows.
 * `root` recognises the root row by its own external id; `key` is the root's
 * key on the root row and `of` the same key on a reply; `ref` is what a reply's
 * ref becomes.
 *
 * - **Discourse**: every post's URL carries the topic slug and every reply
 *   copies the title. The slug is replaced by `-` (`/t/-/<topic>/<n>`, which
 *   Discourse still routes).
 * - **Flarum**: every reply copies the discussion title; its URLs carry none.
 * - **Stack Overflow**: every answer copies the question title and its link
 *   carries the question's slug; the id form (`/questions/<id>#<answer>`)
 *   still resolves.
 * - **DEV**: every comment copies the article title and its link is the
 *   article's URL, whose path is the author's username and the title slug:
 *   the ref becomes the keyed surrogate.
 * - **Circle**, **Verint**, **Gainsight CC** and **Bettermode**: a reply's
 *   link is the vendor's URL for it, which carries the root post's or the
 *   thread's slug; no title is copied. The ref becomes the surrogate.
 *
 * Not here: GitHub comments (a link into the repository, whose name is kept
 * by decision, ADR 0016), Slack replies (`#channel`), Discord (a reply carries
 * no title), Vanilla (a comment's link is `/discussion/comment/<id>`, no slug),
 * Gradual, Meetup and Luma (no reply rows naming a member's thread).
 */
/** A like belongs to its actor, but embeds the liked post's author too. */
async function eraseDiscourseLikedAuthors(
  tx: TenantTx,
  identityIds: readonly string[],
): Promise<string[]> {
  const runs = new Set<string>();
  const erasedScopes = new Set<string>();
  for (const batch of chunk(identityIds)) {
    const authors = await tx.execute<{ connection_id: string; external_id: string }>(sql`
      select i.connection_id, i.external_id from identities i
      join connections c on c.id = i.connection_id
      where i.id in (${sql.join(
        batch.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})
        and c.kind = 'discourse'`);
    for (const author of authors.rows) {
      const connections = await scopeConnectionIds(tx, author.connection_id);
      // Reconnected copies can name the same author in the same forum. The
      // first update already cleared every like in this exact scope. Resolve
      // each scope normally, then avoid repeating only an identical update.
      const scope = JSON.stringify([author.external_id, [...connections].sort()]);
      if (erasedScopes.has(scope)) continue;
      const likes = await tx.execute<{ ingest_run_id: string | null }>(sql`
        update activity_events a set payload = a.payload - 'liked_user_id'
        where a.connection_id in (${sql.join(
          connections.map((id) => sql`${id}::uuid`),
          sql`, `,
        )})
          and a.type = 'like' and a.payload ->> 'liked_user_id' = ${author.external_id}
        returning a.ingest_run_id`);
      erasedScopes.add(scope);
      for (const like of likes.rows) if (like.ingest_run_id) runs.add(like.ingest_run_id);
    }
  }
  return [...runs];
}

const THREAD_ROOTS: Record<
  string,
  { root: SQL; key: SQL; of: SQL; ref: 'slug' | 'question' | 'discussion' | 'surrogate' | 'keep' }
> = {
  discourse: {
    root: sql`r.external_id like 'topic:%'`,
    key: sql`r.external_id`,
    of: sql`'topic:' || (a.payload ->> 'topic_id')`,
    ref: 'slug',
  },
  flarum: {
    root: sql`r.external_id like 'discussion:%'`,
    key: sql`r.external_id`,
    of: sql`'discussion:' || (a.payload ->> 'discussion_id')`,
    ref: 'keep',
  },
  vanilla: {
    root: sql`r.external_id like 'discussion:%'`,
    key: sql`r.external_id`,
    of: sql`'discussion:' || (a.payload ->> 'discussionId')`,
    ref: 'discussion',
  },
  stackoverflow: {
    root: sql`r.external_id like 'question:%'`,
    key: sql`r.external_id`,
    of: sql`'question:' || (a.payload ->> 'question_id')`,
    ref: 'question',
  },
  dev: {
    root: sql`r.external_id like 'article:%'`,
    key: sql`r.external_id`,
    of: sql`'article:' || (a.payload ->> 'article_id')`,
    ref: 'surrogate',
  },
  circle: {
    root: sql`r.type = 'post_created'`,
    key: sql`split_part(r.external_id, ':', 3)`,
    of: sql`a.payload ->> 'postId'`,
    ref: 'surrogate',
  },
  verint: {
    root: sql`r.external_id like 'thread:%'`,
    key: sql`r.external_id`,
    of: sql`'thread:' || (a.payload ->> 'thread_id')`,
    ref: 'surrogate',
  },
  'gainsight-cc': {
    root: sql`r.external_id like 'topic:%'`,
    key: sql`r.external_id`,
    of: sql`a.payload ->> 'parentExternalId'`,
    ref: 'surrogate',
  },
  bettermode: {
    root: sql`r.type = 'bettermode.post.published'`,
    key: sql`r.payload ->> 'postId'`,
    of: sql`a.payload ->> 'parentPostId'`,
    ref: 'surrogate',
  },
};

/**
 * The title of a thread the person started, copied onto other people's rows
 * in it. A title can name or quote its author, which is why `thread_facts`
 * loses it. In a thread whose root row is one of the person's — recognised by
 * the connector's own root id
 * (`THREAD_ROOTS`), never inferred from the earliest row present — other
 * people's rows lose the copied `title` and the slug or URL in their ref, on
 * the root's connection and on every connection reading the same forum or
 * site (the account's id scope, ADR 0016), and each retained `activity.created`
 * naming one of those rows gets the new ref. A title on a thread somebody else
 * started stays: it is attributable to them, not to the person.
 */
async function eraseThreadTitles(
  tx: TenantTx,
  identityIds: readonly string[],
  refKey: Buffer,
): Promise<void> {
  if (identityIds.length === 0) return;
  const ids = sql`(select jsonb_array_elements_text(${JSON.stringify(identityIds)}::jsonb)::uuid)`;
  const touched: { id: string; ref: string | null }[] = [];
  for (const [kind, rule] of Object.entries(THREAD_ROOTS)) {
    const roots = await tx.execute<{ connection_id: string; key: string }>(sql`
      select distinct r.connection_id, ${rule.key} as key
      from activity_events r join connections rc on rc.id = r.connection_id
      where r.identity_id in ${ids} and rc.kind = ${kind} and ${rule.root}`);
    if (roots.rows.length === 0) continue;
    const byConnection = new Map<string, string[]>();
    for (const r of roots.rows)
      byConnection.set(r.connection_id, [...(byConnection.get(r.connection_id) ?? []), r.key]);
    const ref =
      rule.ref === 'slug'
        ? sql`regexp_replace(a.ref, '/t/[^/]+/([0-9]+)(/|$)', '/t/-/\\1\\2')`
        : rule.ref === 'question'
          ? sql`regexp_replace(a.ref, '/questions/([0-9]+)/[^#?]*', '/questions/\\1')`
          : rule.ref === 'discussion'
            ? sql`regexp_replace(a.ref, '/discussion/([0-9]+)/[^#?]*', '/discussion/\\1')`
            : rule.ref === 'surrogate'
              ? sql`'erased:' || encode(hmac(convert_to(a.ref, 'UTF8'), ${refKey}::bytea, 'sha256'), 'hex')`
              : sql`a.ref`;
    for (const [connectionId, keys] of byConnection) {
      const connections = await scopeConnectionIds(tx, connectionId);
      // Two source twins can expose the same roots through overlapping scopes.
      // Hash a copied ref once per erasure, just like the person's own refs.
      const untouched = touched.length
        ? sql`and a.id not in (select jsonb_array_elements_text(${JSON.stringify(touched.map((r) => r.id))}::jsonb)::uuid)`
        : sql``;
      const rows = await tx.execute<{ id: string; ref: string | null }>(sql`
        update activity_events a set
          ref = case when a.ref is null then null else ${ref} end,
          payload = case when a.payload ? 'title' then a.payload - 'title' else a.payload end
        where a.connection_id in (${sql.join(
          connections.map((c) => sql`${c}::uuid`),
          sql`, `,
        )})
          and a.identity_id not in ${ids}
          ${untouched}
          and ${rule.of} in (${sql.join(
            keys.map((k) => sql`${k}`),
            sql`, `,
          )})
          and ((a.ref is not null and a.ref is distinct from ${ref}) or a.payload ? 'title')
        returning a.id, a.ref`);
      touched.push(...rows.rows);
    }
  }
  await rewriteActivityEventRefs(tx, touched);
}

/** Group DM folder names identify every participant, including on other actors' rows. */
async function eraseGroupDmRefs(
  tx: TenantTx,
  identityIds: readonly string[],
  refKey: Buffer,
): Promise<void> {
  if (identityIds.length === 0) return;
  const erased = sql`${sql.param(identityIds)}::uuid[]`;
  const origins = await tx.execute<{
    connection_id: string;
    refs: string[];
    handles: string[];
  }>(sql`
    select c.id as connection_id,
      array(select distinct a.ref from activity_events a
        where a.connection_id = c.id and a.identity_id = any(${erased}) and a.ref like '#mpdm-%') as refs,
      array(select distinct o.value from observations o join identities i on i.id = o.identity_id
        where i.connection_id = c.id and i.id = any(${erased}) and o.field = 'handle'
          and o.redacted_at is null and o.value is not null) as handles
    from connections c where c.kind = 'slack' and c.id in
      (select i.connection_id from identities i where i.id = any(${erased}))`);
  for (const { connection_id: connectionId, refs, handles } of origins.rows) {
    if (!refs.length && !handles.length) continue;
    // Slack account ids are global, but folder names are not. Only extend
    // beyond this export when both connections explicitly name the same team.
    const connections = await tx.execute<{ id: string }>(sql`
      select c.id from connections c where c.kind = 'slack'
        and (c.id = ${connectionId}::uuid or nullif(c.config ->> 'teamId', '') =
          (select nullif(origin.config ->> 'teamId', '') from connections origin where origin.id = ${connectionId}::uuid))`);
    // Own rows are replaced by the main pass using the same erasure key. Match
    // the original ref only, so overlapping source scopes never hash twice.
    const touched = await tx.execute<{ id: string; ref: string }>(sql`
      update activity_events a
      set ref = 'erased:' || encode(hmac(convert_to(a.ref, 'UTF8'), ${refKey}::bytea, 'sha256'), 'hex')
      where a.connection_id = any(${sql.param(connections.rows.map((c) => c.id))}::uuid[])
        and a.identity_id <> all(${erased}) and a.ref like '#mpdm-%'
        and (a.ref = any(${sql.param(refs)}::text[])
          or string_to_array(regexp_replace(substr(a.ref, 7), '-[0-9]+$', ''), '--')
            && ${sql.param(handles)}::text[])
      returning a.id, a.ref`);
    await rewriteActivityEventRefs(tx, touched.rows);
  }
}

/** Indexed reference rewrites, kept separate so its real tenant plan is tested. */
export async function rewriteActivityEventRefs(
  tx: TenantTx,
  touched: readonly { id: string; ref: string | null }[],
): Promise<void> {
  for (const slice of chunk(touched)) {
    const refs = JSON.stringify(Object.fromEntries(slice.map((r) => [r.id, r.ref])));
    await tx.execute(sql`update outbound_events e
      set payload = e.payload || jsonb_build_object('ref', ${refs}::jsonb -> (e.payload ->> 'activity_id'))
      where e.topic = 'activity.created' and e.redacted_at is null
        and e.activity_id = any(${sql.param(slice.map((r) => r.id))}::text[])`);
  }
}

/**
 * Members who lost a tag or a value that was a copy of the person, or who show
 * another value since, are different for a destination. It says which kind
 * changed and which field, and never what went.
 */
async function announceErasedLabels(
  tx: TenantTx,
  others: Awaited<ReturnType<typeof clearMemberLabels>>['others'],
  now: Date,
): Promise<void> {
  const changed = new Map<string, Set<string>>();
  const deltas = new Map<string, MemberUpdateDeltas>();
  const kind = (memberId: string, name: string) =>
    changed.set(memberId, (changed.get(memberId) ?? new Set<string>()).add(name));
  for (const c of others.tags) kind(c.memberId, 'tags');
  const keys = new Map<string, string>();
  for (const ids of chunk([...new Set(others.customFields.map((c) => c.key))]))
    for (const f of await tx
      .select({ id: schema.customFields.id, key: schema.customFields.key })
      .from(schema.customFields)
      .where(inArray(schema.customFields.id, ids)))
      keys.set(f.id, f.key);
  for (const c of others.customFields) {
    kind(c.memberId, 'custom_fields');
    addMemberDeltas(deltas, c.memberId, {
      custom_fields: [keys.get(c.key) ?? ''].filter(Boolean),
    });
  }
  await recordMembersUpdatedByKind(tx, changed, now, deltas);
}

/**
 * Give back what the redactor found on the erased id written about
 * somebody else (`labelRestorations`): notes with their
 * revisions and authors, tags, explicit memberships and custom values, moved
 * to the member that holds the accounts they were written against, through
 * the same move a merge makes. Its `member.labels_adopted` row lists the ids,
 * so a later erasure of that person reads them back to the erased id, and
 * through it to when they were written. A target erased or merged away since
 * is resolved, or skipped: those rows then stay as the erasure leaves them.
 */
async function restoreLabels(
  tx: TenantTx,
  erased: string,
  restorations: readonly LabelRestoration[],
  now: Date,
): Promise<void> {
  const moves = [];
  for (const r of restorations) {
    const to = await resolveMemberId(tx, r.to);
    if (to === erased || (await erasedGuard(tx, [to], 'drop')).has(to)) continue;
    moves.push({
      from: r.from,
      to,
      only: { tags: r.tags, segments: r.segments, customFields: r.customFields, notes: r.notes },
    });
  }
  if (moves.length === 0) return;
  const adopted = await adoptMemberLabels(tx, moves, now, {
    reason: 'restored by an erasure: written about the accounts this member holds',
  });
  const targets = new Set(moves.map((m) => m.to));
  // Arrivals on the members given their rows back; the erased id's own
  // departures are not announced, as no other erasure step announces them.
  await recordMergedSegmentChanges(
    tx,
    adopted.segmentChanges.filter((c) => targets.has(c.memberId)),
  );
  /*
   * And the tags and values they got back, as a label write on
   * them announces its own: a destination, and a member sink's far record
   * (ADR 0031), must end with that member's labels as they now are, not wait
   * for its next change. The erased id is not announced.
   */
  const changed = new Map<string, Set<string>>();
  const deltas = new Map<string, MemberUpdateDeltas>();
  for (const c of adopted.tagChanges)
    if (targets.has(c.memberId))
      addMemberDeltas(deltas, c.memberId, tagDeltas({ id: c.tagId, name: c.tagName }, false));
  // One indexed definition read per batch, never per restored member/value.
  const fieldKeys = new Map<string, string>();
  for (const ids of chunk([...new Set(adopted.moves.flatMap((m) => m.customFields))])) {
    for (const f of await tx
      .select({ id: schema.customFields.id, key: schema.customFields.key })
      .from(schema.customFields)
      .where(inArray(schema.customFields.id, ids)))
      fieldKeys.set(f.id, f.key);
  }
  for (const move of adopted.moves) {
    if (!targets.has(move.to)) continue;
    const kinds = changed.get(move.to) ?? new Set<string>();
    if (move.tags.length > 0) kinds.add('tags');
    if (move.customFields.length > 0) {
      kinds.add('custom_fields');
      addMemberDeltas(deltas, move.to, {
        custom_fields: move.customFields.flatMap((id) =>
          fieldKeys.has(id) ? [fieldKeys.get(id) as string] : [],
        ),
      });
    }
    if (kinds.size > 0) changed.set(move.to, kinds);
  }
  await recordMembersUpdatedByKind(tx, changed, now, deltas);
  if (adopted.tags + adopted.customValues > 0)
    await evaluateSegmentsFor(tx, [...targets], { now, by: 'labels.restored' });
}

/**
 * How many of the rows `attributedLabels` put on ids other than the erased
 * member's are still there, still carrying the write stamp they were decided
 * on: what the clean-up must remove, from the same keys `clearMemberLabels`
 * removes by.
 */
function attributedElsewhere(labels: AttributedLabels, erased: readonly string[]) {
  const keyed = <T extends { memberId: string; stamp: string }>(
    rows: readonly T[],
    table: string,
    column: string,
    stamp: string,
    key: (r: T) => string,
  ) => {
    const others = rows.filter((r) => !erased.includes(r.memberId));
    if (others.length === 0) return sql`0`;
    const keys = others.map((r) => ({ member_id: r.memberId, label_id: key(r), stamp: r.stamp }));
    return sql`(select count(*) from ${sql.raw(table)} where (member_id, ${sql.raw(column)}, ${WRITE_STAMP(stamp)}) in (
      select member_id, label_id, stamp from jsonb_to_recordset(${JSON.stringify(keys)}::jsonb)
        as decided(member_id uuid, label_id uuid, stamp bigint)))`;
  };
  return sql`(${keyed(labels.tags, 'member_tags', 'tag_id', 'created_at', (r) => r.tagId)} + ${keyed(
    labels.segments,
    'segment_members',
    'segment_id',
    'created_at',
    (r) => r.segmentId,
  )} + ${keyed(labels.customValues, 'member_custom_values', 'field_id', 'updated_at', (r) => r.fieldId)})`;
}

/**
 * The audit actions whose payload is a copy of somebody's labels: a status
 * somebody typed, the values a merge kept or discarded, and the tag, segment
 * and field names a split did not carry. Literal, not bound: the partial index
 * `audit_events_label_snapshot_idx` is on exactly this list, and the planner
 * proves the predicate from constants.
 */
const LABEL_SNAPSHOT_ACTIONS = sql.raw(
  `('segment.member_status_changed', 'member.labels_adopted', 'member.labels_not_carried')`,
);

type Move = { from?: unknown; to?: unknown; tracked?: unknown };
type Payload = (typeof auditEvents.$inferSelect)['after'];

/**
 * Blank the audit rows that snapshot an erased person's labels.
 *
 * Found through `audit_events_label_snapshot_idx` by containment
 * on each shape the three actions name a member in, rather than by a scan of
 * the whole log while the workspace and graph locks are held. A row is written
 * at its `created_at` against the members it names, and a named member counts
 * when the erasure's scope says it held the person's accounts then
 * (`erasureSubjects`).
 *
 * - `segment.member_status_changed` names one member; its payload goes.
 * - `member.labels_not_carried` names the new member and the one
 *   it was split from, and its payload is the tag, segment and field names
 *   that were that person's; it goes when either side counts.
 * - `member.labels_adopted` can record a whole batch of merges. When every move
 *   touches a member that counts the payload goes; otherwise only
 *   the conflict entries of those moves are removed and everybody else's stay.
 *   Rows whose entries do not name their move cannot be split that way, so
 *   their unattributed entries are removed — over-erasing a copy is the error
 *   an erasure can afford. The counts stay: they are not labels.
 *
 * A row can also quote what was written earlier: a status edit names the status
 * that it replaced, and an old merge row quotes values that were dropped. Such a
 * quote goes when the earlier write was a copy of the person (`statusHistory`).
 */
async function eraseLabelSnapshots(
  tx: TenantTx,
  scope: ErasureScope,
  carried: readonly CarriedMove[],
): Promise<void> {
  const erased = scope.memberIds;
  if (erased.length === 0) return;
  const probes = erased.flatMap((id) => [
    { memberId: id },
    { from: id },
    { moves: [{ from: id }] },
    { moves: [{ to: id }] },
  ]);
  const rows = await tx
    .select({
      id: auditEvents.id,
      action: auditEvents.action,
      subjects: auditEvents.subjects,
      before: auditEvents.before,
      after: auditEvents.after,
      reason: auditEvents.reason,
      createdAt: auditEvents.createdAt,
    })
    .from(auditEvents)
    .where(sql`${auditEvents.action} in ${LABEL_SNAPSHOT_ACTIONS}
      and ${auditEvents.subjects} @> any(array(select jsonb_array_elements(${JSON.stringify(probes)}::jsonb)))
      and (${auditEvents.before} is not null or ${auditEvents.after} is not null or ${auditEvents.reason} is not null)`);
  const blank = { before: null, after: null, reason: null };
  const changes: { id: string; before: Payload; after: Payload; reason: string | null }[] = (
    await statusHistory(tx, scope, carried)
  ).quoted.map((row) => ({
    ...row,
    before: row.before as Payload,
    after: row.after as Payload,
  }));
  for (const row of rows) {
    const subjects = (row.subjects ?? {}) as Record<string, unknown>;
    const gone = {
      has: (id: string) => typeof id === 'string' && scopeCovers(scope, id, row.createdAt),
    };
    let next: { before: Payload; after: Payload; reason: string | null } | null = null;
    if (row.action === 'segment.member_status_changed') {
      if (gone.has(subjects.memberId as string)) next = blank;
    } else if (row.action === 'member.labels_not_carried') {
      if (gone.has(subjects.memberId as string) || gone.has(subjects.from as string)) next = blank;
    } else {
      const moves = (Array.isArray(subjects.moves) ? subjects.moves : []) as Move[];
      const touches = (m: Move) => gone.has(m.from as string) || gone.has(m.to as string);
      // An older release quoted the values, which can be older than the merge and
      // than the merges before it.
      const quotes = (m: Move) =>
        moves.every((move) => move.tracked === true)
          ? touches(m)
          : earlierHolders(carried, [m.from as string, m.to as string], row.createdAt).some((id) =>
              scopeOverlaps(scope, id, null, row.createdAt),
            );
      next =
        moves.length > 0 && moves.every(touches)
          ? blank
          : { before: row.before, after: pruneAdopted(row.after, quotes), reason: row.reason };
    }
    if (next === null) continue;
    if (
      next.reason === row.reason &&
      JSON.stringify(next.before) === JSON.stringify(row.before) &&
      JSON.stringify(next.after) === JSON.stringify(row.after)
    )
      continue;
    changes.push({ id: row.id, ...next });
  }
  // Each snapshot has an independent payload and unique ID. Keep constant-ID
  // updates so stale estimates cannot turn the write into a tenant-wide scan.
  // One hundred CTEs amortize round trips without the planning cost of 500.
  for (const batch of chunk(changes, 100)) {
    const one = batch.length === 1 ? batch[0] : undefined;
    if (one) {
      await tx
        .update(auditEvents)
        .set({ before: one.before, after: one.after, reason: one.reason })
        .where(eq(auditEvents.id, one.id));
      continue;
    }
    const writes = batch.map(
      (row, index) => sql`${sql.raw(`snapshot_write_${index}`)} as (
      update ${auditEvents}
      set "before" = ${row.before === null ? null : JSON.stringify(row.before)}::jsonb,
          "after" = ${row.after === null ? null : JSON.stringify(row.after)}::jsonb,
          "reason" = ${row.reason}::text
      where ${auditEvents.id} = ${row.id}::uuid
      returning 1
    )`,
    );
    const counts = batch.map(
      (_, index) => sql`(select count(*) from ${sql.raw(`snapshot_write_${index}`)})`,
    );
    await tx.execute(sql`with ${sql.join(writes, sql`, `)}
      select (${sql.join(counts, sql` + `)})::int as updated`);
  }
}

/** A `member.labels_adopted` payload without the erased member's conflict entries. */
function pruneAdopted(after: Payload, touches: (m: Move) => boolean): Payload {
  if (after === null || typeof after !== 'object' || Array.isArray(after)) return after;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(after as Record<string, unknown>)) {
    if ((key === 'kept' || key === 'statusesKept') && Array.isArray(value)) {
      const left = value.filter(
        (e: Move) =>
          e !== null &&
          typeof e === 'object' &&
          typeof e.from === 'string' &&
          typeof e.to === 'string' &&
          !touches(e),
      );
      if (left.length > 0) out[key] = left;
    } else out[key] = value;
  }
  return out as Payload;
}
