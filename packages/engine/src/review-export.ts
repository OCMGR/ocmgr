/**
 * Review queue export. `loadReviewQueue` reads open items in queue order
 * (priority desc, score desc) with a card per side, the per-signal breakdown
 * and a read-only note on what each action would
 * do; `renderReviewHtml` turns that into one self-contained HTML file (inline
 * CSS and JS, no external resources) with J/K navigation.
 *
 * Emails are masked to `j***@domain` in cards and evidence: the file is meant
 * to be shared for hand-checking, not to be a data export.
 */
import {
  buildProfile,
  type Identity,
  REOPEN_DELTA,
  type ReviewStatus,
  type ScoreBreakdown,
  type SignalContribution,
  type SourceKind,
  shouldReopen,
} from '@ocmgr/core';
import { anyEstimateDisproved, schema, type TenantTx } from '@ocmgr/db';
import { and, asc, desc, eq, gte, inArray, lt, or, sql } from 'drizzle-orm';
import { activityWindow } from './activity-window.js';
import { RECORDED_MILESTONE_SQL } from './analytics-contribution.js';
import { carrierIdentitySql } from './carriers.js';
import { chunk } from './chunk.js';
import { maskEmail, maskEmailsIn, maskEmailValues } from './email-masking.js';
import { currentAvatarSql } from './entity-images.js';
import { erasedIdentities } from './erasedGuard.js';
import { displayedJudgments } from './judgment.js';
import { loadIdentities, profileIdentities } from './load.js';
import { ReviewFilterValidation } from './query-enums.js';

const { activityEvents, identities, reviewItems } = schema;

export interface ReviewCard {
  hasAvatar?: boolean;
  identityId: string;
  source: SourceKind;
  /** The connection's display name: tells two connections of one kind apart. */
  connectionName?: string;
  externalId: string;
  /** `source:externalId`, the scorer's label. */
  label: string;
  memberId: string;
  /** Identities currently in the same member. */
  memberSize: number;
  /** All-time activity of the whole member; survivor selection on merge uses it. */
  memberActivity: number;
  activity90d: number;
  name?: string;
  handle?: string;
  /** Masked (`j***@domain`). */
  emails: string[];
  company?: string;
  title?: string;
  location?: string;
  /** `profile_url`, other URLs and `xref`s. */
  profileRefs: string[];
  avatarUrl?: string;
  firstSeen?: string;
  lastSeen?: string;
}

export interface ReviewSignal {
  signal: string;
  variant?: string;
  outcome: 'agree' | 'disagree';
  rawWeight: number;
  weight: number;
  rarityN?: number;
  anchor: boolean;
  evidence: string[];
}

export interface ReviewQueueItem {
  id: string;
  rank: number;
  status: ReviewStatus;
  score: number;
  logit: number;
  priority: number;
  activityValue: number;
  tier: ScoreBreakdown['tier'];
  rule?: string;
  anchors: string[];
  hardDisagree: boolean;
  forcedReview: string[];
  /** Gate rules that moved the decision away from what `p` alone implied. */
  gate: string[];
  guards: string[];
  evidence: string[];
  signals: ReviewSignal[];
  /**
   * What the instance judgment provider said about this pair, with its
   * provenance (ADR 0035, Phase B).
   *
   * Absent unless a workspace has one switched on and a shadow row exists for
   * the pair. It is a line on the card, never a reason for a match: the item's
   * `score` and `priority` come from the matcher, and the card shows all its
   * evidence. `current` is false when the evidence has moved since the answer
   * was given, which is the reader's cue to weigh it less.
   */
  judgment?: {
    provider: string;
    model: string;
    question: string;
    probability: number;
    confidence: number | null;
    at: string;
    current: boolean;
  };
  a: ReviewCard;
  b: ReviewCard;
  actions: { merge: string; notSame: string; skip: string };
  createdAt: string;
  updatedAt: string;
}

export interface ReviewQueueExport {
  workspaceId: string;
  generatedAt: string;
  oldestOpenAt: string | null;
  status: ReviewStatus;
  /** Items with `status` (and above `minScore`) in the workspace, before the limit. */
  total: number;
  limit: number;
  /** Only when the caller paged past the first item. */
  offset?: number;
  /** Only when the caller asked for a floor. */
  minScore?: number;
  items: ReviewQueueItem[];
}

export interface ReviewQueueOptions {
  /** Default 500. */
  limit?: number;
  /** Default `open`. */
  status?: ReviewStatus;
  /** Only items scoring at or above this. Default 0 (the whole band). */
  minScore?: number;
  maxScore?: number;
  connection?: string;
  /** Skip this many items of the ordering; how the MCP queue tool pages. */
  offset?: number;
  now?: Date;
  activityWindowDays?: number;
  reopenDelta?: number;
  /**
   * `priority` (the default) or `jev`.
   *
   * `jev` orders by a judgment provider's probability, highest first, and falls
   * back to the ordinary priority for every item with no answer stored — a
   * provider that was down for an afternoon must not bury the pairs it missed.
   * It is a *sort*, not a decision: the same items, in another order, with the
   * same evidence on each.
   */
  sort?: 'priority' | 'jev';
  /**
   * Default `true`, and the default is the point: a queue read by an agent, an
   * export or an unauthenticated eye shows `j***@acme.io`, which compares
   * domains without handing anyone an address.
   *
   * A *human reviewer deciding the pair* is the one caller that needs the whole
   * address — "are these the same person" is often exactly the question of
   * whether `j.chen@acme.io` and `jchen@acme.io` are one mailbox — so the API
   * lets a `write`-scoped caller ask for it. It is never the default anywhere.
   */
  masking?: boolean;
}

export { maskEmail, maskEmailsIn } from './email-masking.js';

/**
 * An account's id at its source, as a read may show it.
 *
 * The id can *be* an address: a Common Room or CSV catalogue mapping keyed on
 * `primary_email:ada@acme.io`, a Discourse export with neither id nor username
 * (`email:…`). Every surface that names an account — a member's identities,
 * `explain_link`, `list_links`, the members list, an activity's actor, the
 * review queue's cards — goes through this, so "reads are minimal by default"
 * holds for the label as it does for the `emails` field beside it. `masking:
 * false` is for the caller that asked for addresses (`get_member` with
 * `fields: ["emails"]`, the review queue's `unmask: "emails"`). The stored
 * value is never changed: matching and lookups read the column, not this.
 */
export function shownExternalId(externalId: string, masking = true): string {
  return masking ? maskEmailsIn(externalId) : externalId;
}

/** `source:externalId`, with the id as {@link shownExternalId} shows it. */
export function accountLabel(source: string, externalId: string, masking = true): string {
  return `${source}:${shownExternalId(externalId, masking)}`;
}

function first(v: string | string[] | undefined): string | undefined {
  if (v === undefined) return undefined;
  return Array.isArray(v) ? v[0] : v;
}

function list(v: string | string[] | undefined): string[] {
  if (v === undefined) return [];
  return Array.isArray(v) ? v : [v];
}

function cardOf(
  identity: Identity,
  memberSize: number,
  memberActivity: number,
  activity90d: number,
  masking = true,
): ReviewCard {
  const { attrs } = buildProfile({ memberId: identity.id, identities: [identity], version: 0 });
  const mask = masking ? maskEmail : (s: string) => s;
  const city = first(attrs.location_city);
  const country = first(attrs.location_country);
  const location = [city, country].filter((s) => s !== undefined && s !== '').join(', ');
  const refs = [...list(attrs.profile_url), ...list(attrs.url), ...list(attrs.xref)];
  const emails = [...new Set([...list(attrs.email), ...list(attrs.commit_email)])].map(mask);
  /*
   * The evidence lines that quote the label are masked, so the card's own
   * copy of it is too, or the file that says "Emails are masked" names the
   * address in every card header (see `shownExternalId`).
   */
  const externalId = shownExternalId(identity.externalId, masking);
  const card: ReviewCard = {
    identityId: identity.id,
    source: identity.sourceKind,
    externalId,
    label: `${identity.sourceKind}:${externalId}`,
    memberId: identity.memberId ?? identity.id,
    memberSize,
    memberActivity,
    activity90d,
    emails,
    profileRefs: refs,
  };
  const name = first(attrs.name);
  if (name !== undefined) card.name = name;
  const handle = first(attrs.handle);
  if (handle !== undefined) card.handle = handle;
  const company = first(attrs.company);
  if (company !== undefined) card.company = company;
  const title = first(attrs.title);
  if (title !== undefined) card.title = title;
  if (location.length > 0) card.location = location;
  const avatar = first(attrs.avatar_url);
  if (avatar !== undefined) card.avatarUrl = avatar;
  if (identity.firstSeen !== undefined) card.firstSeen = identity.firstSeen;
  if (identity.lastSeen !== undefined) card.lastSeen = identity.lastSeen;
  return masking ? maskEmailValues(card) : card;
}

function signalsOf(bd: ScoreBreakdown, masking: boolean): ReviewSignal[] {
  const mask = masking ? maskEmailsIn : (s: string) => s;
  return (bd.signals ?? [])
    .filter(
      (s): s is SignalContribution & { outcome: 'agree' | 'disagree' } => s.outcome !== 'missing',
    )
    .map((s) => ({
      signal: s.signal,
      ...(s.variant !== undefined ? { variant: s.variant } : {}),
      outcome: s.outcome,
      rawWeight: s.rawWeight,
      weight: s.weight,
      ...(s.rarityN !== undefined ? { rarityN: s.rarityN } : {}),
      anchor: s.anchor,
      evidence: s.evidence.map(mask),
    }))
    .sort((x, y) => Math.abs(y.weight) - Math.abs(x.weight));
}

function short(id: string): string {
  return id.slice(0, 8);
}

/** What Merge / Not the same / Skip would do to this pair, in words. */
export function describeActions(
  a: Pick<ReviewCard, 'label' | 'memberId' | 'memberSize' | 'memberActivity'>,
  b: Pick<ReviewCard, 'label' | 'memberId' | 'memberSize' | 'memberActivity'>,
  score: number,
  reopenDelta = REOPEN_DELTA,
): ReviewQueueItem['actions'] {
  const sameMember = a.memberId === b.memberId;
  const survivor =
    a.memberActivity > b.memberActivity ? a : b.memberActivity > a.memberActivity ? b : undefined;
  const merged = a.memberSize + b.memberSize;
  const merge = sameMember
    ? `Nothing to merge: ${a.label} and ${b.label} are already in member ${short(a.memberId)}.`
    : `Insert one link ${a.label} ↔ ${b.label} (method review, created_by user, confidence ${score.toFixed(2)}). Members ${short(a.memberId)} (${a.memberSize} ${plural(a.memberSize, 'account', 'accounts')}) and ${short(b.memberId)} (${b.memberSize} ${plural(b.memberSize, 'account', 'accounts')}) merge into one member of ${merged}: ${
        survivor === undefined
          ? 'the older member survives (equal activity)'
          : `${short(survivor.memberId)} survives (${survivor.memberActivity} events vs ${(survivor === a ? b : a).memberActivity})`
      }, the other is tombstoned with merged_into, its identities repoint, the profile is rebuilt, audit records member.merged. Reversible: undo removes the link and splits again.`;
  const notSame = sameMember
    ? `Would need a split first: both identities are already in member ${short(a.memberId)}.`
    : `Write a negative assertion for every identity of ${short(a.memberId)} × every identity of ${short(b.memberId)}, under one group id. The pair leaves candidate generation, the database trigger refuses any future link between the two members, and the item becomes rejected. Revocable by group.`;
  // Four decimals for a person to read. The threshold rounds up, so a score at
  // the number shown always reopens the item.
  const threshold = Math.min(1, Math.ceil((score + reopenDelta) * 1e4 - 1e-8) / 1e4);
  const reopen = !shouldReopen({ status: 'skipped', skippedAtScore: score }, 1, reopenDelta)
    ? 'No possible re-score can reopen it because the required increase exceeds the maximum score of 1.'
    : `It reopens only when a re-score reaches ≥ ${threshold}, and the reopen note names the signals that grew.`;
  const skip = `Mark the item skipped with skipped_at_score = ${Number(score.toFixed(4))}. ${reopen} No links, no assertions.`;
  return { merge, notSame, skip };
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}

/** Linked accounts per member: added facts are not accounts (`carriers.ts`). */
async function memberSizes(
  tx: TenantTx,
  memberIds: readonly string[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (const slice of chunk([...new Set(memberIds)])) {
    const rows = await tx
      .select({ memberId: identities.memberId, n: sql<number>`count(*)::int` })
      .from(identities)
      .where(
        and(
          inArray(identities.memberId, slice),
          sql`not ${carrierIdentitySql(sql`${identities}`)}`,
        ),
      )
      .groupBy(identities.memberId);
    for (const r of rows) out.set(r.memberId, r.n);
  }
  return out;
}

async function memberActivity(
  tx: TenantTx,
  memberIds: readonly string[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const ids = [...new Set(memberIds)];
  if (ids.length === 0) return out;
  const bounded = await anyEstimateDisproved(
    tx,
    [identities, activityEvents].map((relation) => ({
      select: sql`select id from ${relation}`,
      label: 'review_activity_sample',
    })),
  );
  for (const slice of chunk(ids)) {
    // These are structural merge weights, including retained and passive
    // events. Keep the LEFT JOIN's zero totals and all-time scope. Stale
    // estimates otherwise scan every tenant event once per selected account.
    const rows = bounded
      ? (
          await tx.execute<{ memberId: string; n: number }>(sql`
          select i.member_id as "memberId", count(a.id)::int as n
          from ${identities} i
          left join lateral (
            select a.id from ${activityEvents} a
            where a.workspace_id = i.workspace_id and a.identity_id = i.id and a.type not in ${RECORDED_MILESTONE_SQL} offset 0
          ) a on true
          where i.member_id in (${sql.join(
            slice.map((id) => sql`${id}::uuid`),
            sql`, `,
          )})
          group by i.member_id
        `)
        ).rows
      : await tx
          .select({
            memberId: identities.memberId,
            n: sql<number>`count(${activityEvents.id})::int`,
          })
          .from(identities)
          .leftJoin(
            activityEvents,
            and(
              eq(activityEvents.identityId, identities.id),
              sql`${activityEvents.type} not in ${RECORDED_MILESTONE_SQL}`,
            ),
          )
          .where(inArray(identities.memberId, slice))
          .groupBy(identities.memberId);
    for (const r of rows) out.set(r.memberId, r.n);
  }
  return out;
}

async function recentActivity(
  tx: TenantTx,
  ids: readonly string[],
  days: number,
  now: Date,
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const since = new Date(now.getTime() - days * 86_400_000);
  for (const slice of chunk(ids)) {
    const rows = await tx
      .select({ identityId: activityEvents.identityId, n: sql<number>`count(*)::int` })
      .from(activityEvents)
      .where(
        and(
          inArray(activityEvents.identityId, slice),
          sql`${activityEvents.type} not in ${RECORDED_MILESTONE_SQL}`,
          activityWindow(
            { since: sql`${since.toISOString()}::timestamptz` },
            sql`${now.toISOString()}::timestamptz`,
          ).includes(activityEvents.occurredAt),
        ),
      )
      .groupBy(activityEvents.identityId);
    for (const r of rows) out.set(r.identityId, r.n);
  }
  return out;
}

export async function loadReviewQueue(
  tx: TenantTx,
  options: ReviewQueueOptions = {},
): Promise<ReviewQueueExport> {
  ReviewFilterValidation.parse(options);
  const limit = options.limit ?? 500;
  const status = options.status ?? 'open';
  const now = options.now ?? new Date();
  const windowDays = options.activityWindowDays ?? 90;

  const minScore = options.minScore ?? 0;
  const offset = options.offset ?? 0;
  const masking = options.masking ?? true;
  const maskText = masking ? maskEmailsIn : (s: string) => s;
  const where = and(
    eq(reviewItems.status, status),
    gte(reviewItems.score, minScore),
    options.maxScore === undefined ? undefined : lt(reviewItems.score, options.maxScore),
    options.connection === undefined
      ? undefined
      : or(
          inArray(
            reviewItems.aIdentityId,
            tx
              .select({ id: identities.id })
              .from(identities)
              .where(eq(identities.connectionId, options.connection)),
          ),
          inArray(
            reviewItems.bIdentityId,
            tx
              .select({ id: identities.id })
              .from(identities)
              .where(eq(identities.connectionId, options.connection)),
          ),
        ),
  );
  // This is a scalar age statistic, not another queue page. MIN avoids sorting
  // every open item and leaves the priority index for the actual page below.
  const [oldest] = await tx
    .select({ at: sql<Date | null>`min(${reviewItems.createdAt})`.mapWith(reviewItems.createdAt) })
    .from(reviewItems)
    .where(eq(reviewItems.status, 'open'));
  const [count] = await tx.select({ n: sql<number>`count(*)::int` }).from(reviewItems).where(where);
  const page =
    limit === 0
      ? []
      : await tx
          .select()
          .from(reviewItems)
          .where(where)
          .orderBy(
            desc(reviewItems.priority),
            desc(reviewItems.score),
            asc(reviewItems.aIdentityId),
            asc(reviewItems.bIdentityId),
          )
          .limit(limit)
          .offset(offset);

  // CLI review decide --rank uses priority order, including when the page
  // is subsequently displayed in provider order.
  const rows = page.map((r, index) => ({ ...r, rank: offset + index + 1 }));
  const ids = [...new Set(rows.flatMap((r) => [r.aIdentityId, r.bIdentityId]))];
  const accounts = await loadIdentities(tx, ids);
  const judgments = await displayedJudgments(
    tx,
    rows.map((r) => ({
      a: r.aIdentityId,
      b: r.bIdentityId,
      breakdown: r.breakdown as unknown as ScoreBreakdown,
    })),
    accounts,
  );
  const loaded = await profileIdentities(tx, accounts);
  /*
   * `unmask: "emails"` never reaches an erased account's id: an email-keyed
   * tombstone keeps the address in `identities.external_id` by design (ADR
   * 0016), and a stale or decided item still names it.
   */
  const erased = await erasedIdentities(tx, ids);
  const byId = new Map(loaded.map((i) => [i.id, i]));
  const memberIds = loaded.map((i) => i.memberId ?? i.id);
  const sizes = await memberSizes(tx, memberIds);
  const totals = await memberActivity(tx, memberIds);
  // Structural sizes and all-time totals mirror the graph's survivor selection.
  // Displayed recent activity, unlike those merge weights, excludes erased accounts.
  const activity = await recentActivity(
    tx,
    ids.filter((id) => !erased.has(id)),
    windowDays,
    now,
  );

  const items: ReviewQueueItem[] = [];
  const judgmentOf = (r: (typeof rows)[number]) => {
    const key =
      r.aIdentityId <= r.bIdentityId
        ? `${r.aIdentityId}|${r.bIdentityId}`
        : `${r.bIdentityId}|${r.aIdentityId}`;
    return judgments.get(key);
  };
  /*
   * The `jev` sort, applied here rather than in SQL: the answer lives in
   * another table, one row per pair per run, and ordering the *page* the queue
   * already selected preserves the item set. An item with no answer keeps its
   * place by priority, after the judged ones.
   */
  if (options.sort === 'jev') {
    rows.sort((x, y) => {
      const px = judgmentOf(x)?.probability;
      const py = judgmentOf(y)?.probability;
      if (px === undefined && py === undefined) return 0;
      if (px === undefined) return 1;
      if (py === undefined) return -1;
      return py - px;
    });
  }
  // One read for the page's connections, so each side can name its own.
  const connectionIds = [...new Set(loaded.map((i) => i.connectionId))];
  const connectionNames = new Map(
    connectionIds.length === 0
      ? []
      : (
          await tx.execute<{ id: string; name: string }>(
            sql`select c.id, c.name from ${schema.connections} c
              where c.id = any(${sql.param(connectionIds)}::uuid[])`,
          )
        ).rows.map((row) => [row.id, row.name] as const),
  );
  const avatarIds = new Set(
    (
      await tx.execute<{ id: string }>(sql`select i.id from identities i
    join entity_images ei on ${currentAvatarSql()}
    where i.id = any(${sql.param([...byId.keys()])}::uuid[])`)
    ).rows.map((row) => row.id),
  );
  rows.forEach((r) => {
    const ia = byId.get(r.aIdentityId);
    const ib = byId.get(r.bIdentityId);
    if (ia === undefined || ib === undefined) return;
    const bd = r.breakdown as unknown as ScoreBreakdown;
    const ma = ia.memberId ?? ia.id;
    const mb = ib.memberId ?? ib.id;
    const a = cardOf(
      ia,
      sizes.get(ma) ?? 1,
      totals.get(ma) ?? 0,
      activity.get(ia.id) ?? 0,
      masking || erased.has(ia.id),
    );
    const b = cardOf(
      ib,
      sizes.get(mb) ?? 1,
      totals.get(mb) ?? 0,
      activity.get(ib.id) ?? 0,
      masking || erased.has(ib.id),
    );
    a.hasAvatar = avatarIds.has(ia.id);
    b.hasAvatar = avatarIds.has(ib.id);
    const na = connectionNames.get(ia.connectionId);
    const nb = connectionNames.get(ib.connectionId);
    if (na !== undefined) a.connectionName = na;
    if (nb !== undefined) b.connectionName = nb;
    items.push({
      id: r.id,
      rank: r.rank,
      status: r.status,
      score: r.score,
      logit: r.logit,
      priority: r.priority ?? r.score * r.activityValue,
      activityValue: r.activityValue,
      // An erased item can carry an empty breakdown with no recorded tier.
      tier: bd.tier ?? (bd.rule !== undefined ? 'deterministic' : 'probabilistic'),
      ...(bd.rule !== undefined ? { rule: bd.rule } : {}),
      anchors: bd.anchors ?? [],
      hardDisagree: bd.hardDisagree ?? false,
      forcedReview: bd.forcedReview ?? [],
      gate: bd.gate ?? [],
      guards: bd.guards ?? [],
      evidence: r.evidence.map(maskText),
      signals: signalsOf(bd, masking),
      ...(() => {
        const j = judgmentOf(r);
        if (j === undefined) return {};
        return {
          judgment: {
            provider: j.provider,
            model: j.model,
            question: j.question,
            probability: j.probability,
            confidence: j.confidence,
            at: j.createdAt,
            current: j.current,
          },
        };
      })(),
      a,
      b,
      actions: describeActions(a, b, r.score, options.reopenDelta),
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    });
  });

  return {
    workspaceId: tx.workspaceId,
    generatedAt: now.toISOString(),
    status,
    total: count?.n ?? 0,
    oldestOpenAt: oldest?.at?.toISOString() ?? null,
    limit,
    ...(offset > 0 ? { offset } : {}),
    ...(minScore > 0 ? { minScore } : {}),
    items: masking ? maskEmailValues(items) : items,
  };
}

// ---------------------------------------------------------------------------
// HTML
// ---------------------------------------------------------------------------

function esc(s: string): string {
  return s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function fmtDate(iso: string | undefined): string {
  if (iso === undefined) return '—';
  return iso.slice(0, 10);
}

function attrRow(label: string, value: string | undefined): string {
  if (value === undefined || value === '') return '';
  return `<div class="row"><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`;
}

/**
 * A reference becomes a link only when it is plainly http(s). Everything else —
 * `github:alice`, and anything a source might have put in a profile field,
 * `javascript:` included — is rendered as inert text. The file is opened in a
 * browser, so a URL that came out of an ingested profile is not to be trusted
 * with an `href`.
 */
function refLink(ref: string): string {
  if (/^https?:\/\//i.test(ref)) {
    return `<a href="${esc(ref)}" rel="noreferrer noopener" target="_blank">${esc(ref)}</a>`;
  }
  return `<code>${esc(ref)}</code>`;
}

function card(c: ReviewCard, side: 'A' | 'B'): string {
  const avatar =
    c.avatarUrl !== undefined
      ? `<div class="row"><dt>avatar</dt><dd>${refLink(c.avatarUrl)}</dd></div>`
      : '';
  const refs =
    c.profileRefs.length > 0
      ? `<div class="row"><dt>refs</dt><dd>${c.profileRefs.map(refLink).join('<br>')}</dd></div>`
      : '';
  const emails =
    c.emails.length > 0
      ? `<div class="row"><dt>email</dt><dd>${c.emails.map(esc).join('<br>')}</dd></div>`
      : '';
  return `<section class="card side-${side}">
  <header><span class="side">${side}</span><span class="source ${esc(c.source)}">${esc(c.source)}</span><span class="ext">${esc(c.externalId)}</span></header>
  <h3>${esc(c.name ?? c.handle ?? c.externalId)}</h3>
  <dl>
    ${attrRow('handle', c.handle)}
    ${emails}
    ${attrRow('company', c.company)}
    ${attrRow('title', c.title)}
    ${attrRow('location', c.location)}
    ${refs}
    ${avatar}
    ${attrRow('seen', `${fmtDate(c.firstSeen)} → ${fmtDate(c.lastSeen)}`)}
    ${attrRow('member', `${short(c.memberId)} · ${c.memberSize} ${plural(c.memberSize, 'account', 'accounts')} · ${c.activity90d} events / 90d (${c.memberActivity} all time)`)}
  </dl>
</section>`;
}

function signalRows(item: ReviewQueueItem): string {
  if (item.tier === 'deterministic') {
    return `<tr><td colspan="5" class="det">deterministic rule <b>${esc(item.rule ?? '?')}</b> — ${
      item.forcedReview.length > 0
        ? `held for review: ${esc(item.forcedReview.join('; '))}`
        : 'in review'
    }</td></tr>`;
  }
  if (item.signals.length === 0) {
    return '<tr><td colspan="5" class="muted">no signals recorded</td></tr>';
  }
  return item.signals
    .map(
      (s) => `<tr class="${s.outcome}">
  <td>${esc(s.signal)}${s.anchor ? ' <span class="anchor" title="anchor signal">⚓</span>' : ''}</td>
  <td>${esc(s.variant ?? '')}</td>
  <td>${esc(s.outcome)}</td>
  <td class="num">${s.weight.toFixed(2)}${
    Math.abs(s.weight - s.rawWeight) > 1e-9
      ? ` <span class="muted">(raw ${s.rawWeight.toFixed(2)}${s.rarityN !== undefined ? `, n=${s.rarityN}` : ''})</span>`
      : ''
  }</td>
  <td>${s.evidence.map(esc).join('<br>')}</td>
</tr>`,
    )
    .join('\n');
}

/**
 * Item-level evidence lines not already shown in the signal table: the scorer
 * prefixes each signal's lines with `<signal>: `, so those are dropped; reopen
 * and stale notes and deterministic evidence stay.
 */
function extraEvidence(item: ReviewQueueItem): string[] {
  const shown = new Set(item.signals.map((s) => `${s.signal}: `));
  return item.evidence.filter((e) => ![...shown].some((prefix) => e.startsWith(prefix)));
}

/**
 * The provider's line, in the header and **outside the signals table**.
 *
 * Where it is rendered is the whole of the argument. Inside that table it
 * would read as one more thing the matcher weighed, but the matcher does not
 * weigh it (ADR 0035): the score beside it is the matcher's, computed
 * without this number and unchanged by it. So it sits in the header, carries
 * its provenance in the tooltip, and says so in as many words when the
 * evidence has moved since the answer was given.
 */
function judgmentHtml(item: ReviewQueueItem): string {
  const j = item.judgment;
  if (j === undefined) return '';
  const stale = j.current ? '' : ' <span class="muted">(evidence has changed since)</span>';
  return `<span class="judgment${j.current ? '' : ' stale'}" title="${esc(j.provider)} ${esc(
    j.model,
  )} · ${esc(j.question)} · ${fmtDate(j.at)} · nothing acts on this">${esc(
    j.provider,
  )}: ${j.probability.toFixed(2)} likely the same <span class="muted">(not used by the matcher)</span>${stale}</span>`;
}

function itemHtml(item: ReviewQueueItem): string {
  const notes = [
    ...item.forcedReview.map((f) => `forced to review: ${f}`),
    ...item.guards.map((g) => `guard: ${g}`),
    ...(item.hardDisagree ? ['hard disagreement present'] : []),
  ];
  return `<article class="item" id="item-${item.rank}" data-rank="${item.rank}" data-id="${esc(item.id)}" tabindex="-1">
  <header class="item-head">
    <span class="rank">#${item.rank}</span>
    <span class="score" title="probability the two sides are the same person">p = ${item.score.toFixed(3)}</span>
    <span class="tier">${esc(item.tier)}${item.rule !== undefined ? `:${esc(item.rule)}` : ''}</span>
    <span class="prio" title="score × activity value">priority ${item.priority.toFixed(2)} (activity ×${item.activityValue.toFixed(2)})</span>
    <span class="anchors">${item.anchors.length > 0 ? `anchors: ${item.anchors.map(esc).join(', ')}` : 'no anchor'}</span>
    <span class="muted">updated ${fmtDate(item.updatedAt)}</span>
    ${judgmentHtml(item)}
  </header>
  <div class="cards">${card(item.a, 'A')}${card(item.b, 'B')}</div>
  <table class="signals">
    <thead><tr><th>signal</th><th>variant</th><th>outcome</th><th class="num">weight</th><th>evidence</th></tr></thead>
    <tbody>${signalRows(item)}</tbody>
  </table>
  ${
    extraEvidence(item).length > 0
      ? `<ul class="evidence">${extraEvidence(item)
          .map((e) => `<li>${esc(e)}</li>`)
          .join('')}</ul>`
      : ''
  }
  ${notes.length > 0 ? `<p class="notes">${notes.map(esc).join(' · ')}</p>` : ''}
  <details class="actions">
    <summary>What each decision would do</summary>
    <dl>
      <div class="row"><dt><kbd>M</kbd> Merge</dt><dd>${esc(item.actions.merge)}</dd></div>
      <div class="row"><dt><kbd>N</kbd> Not the same</dt><dd>${esc(item.actions.notSame)}</dd></div>
      <div class="row"><dt><kbd>S</kbd> Skip</dt><dd>${esc(item.actions.skip)}</dd></div>
    </dl>
    <p class="muted">Read-only export: nothing here writes to the database. Decide with the CLI or the review UI.</p>
  </details>
</article>`;
}

const CSS = `
:root { color-scheme: light dark; --bg: #fafaf9; --fg: #1c1917; --muted: #78716c; --line: #e7e5e4; --card: #ffffff; --accent: #2563eb; --agree: #15803d; --agree-bg: #f0fdf4; --disagree: #b91c1c; --disagree-bg: #fef2f2; --current: #fde68a; }
@media (prefers-color-scheme: dark) { :root { --bg: #0c0a09; --fg: #e7e5e4; --muted: #a8a29e; --line: #292524; --card: #1c1917; --accent: #60a5fa; --agree: #4ade80; --agree-bg: #052e16; --disagree: #f87171; --disagree-bg: #450a0a; --current: #713f12; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 14px/1.45 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
main { max-width: 1100px; margin: 0 auto; padding: 16px 20px 80px; }
h1 { font-size: 20px; margin: 0 0 4px; }
h3 { margin: 6px 0 8px; font-size: 16px; }
.top { position: sticky; top: 0; background: var(--bg); border-bottom: 1px solid var(--line); padding: 10px 0; z-index: 2; }
.top p { margin: 2px 0; }
.muted { color: var(--muted); }
kbd { font: 12px ui-monospace, SFMono-Regular, Menlo, monospace; border: 1px solid var(--line); border-bottom-width: 2px; border-radius: 4px; padding: 0 5px; background: var(--card); }
code { font: 12px ui-monospace, SFMono-Regular, Menlo, monospace; }
.item { margin: 18px 0; padding: 12px 14px; border: 1px solid var(--line); border-radius: 8px; background: var(--card); outline: none; }
.item.current { box-shadow: 0 0 0 3px var(--current); }
.item-head { display: flex; flex-wrap: wrap; gap: 6px 14px; align-items: baseline; margin-bottom: 8px; }
.rank { font-weight: 700; }
.judgment { font-size: 13px; border: 1px dashed var(--line); border-radius: 4px; padding: 0 6px; color: var(--muted); }
.judgment.stale { opacity: 0.7; }
.score { font-weight: 700; color: var(--accent); }
.tier { font: 12px ui-monospace, SFMono-Regular, Menlo, monospace; border: 1px solid var(--line); border-radius: 4px; padding: 0 5px; }
.cards { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
@media (max-width: 720px) { .cards { grid-template-columns: 1fr; } }
.card { border: 1px solid var(--line); border-radius: 6px; padding: 10px 12px; }
.card header { display: flex; gap: 8px; align-items: baseline; }
.card .side { font-weight: 700; color: var(--muted); }
.card .source { font: 12px ui-monospace, SFMono-Regular, Menlo, monospace; text-transform: uppercase; border-radius: 4px; padding: 0 5px; background: var(--line); }
.card .ext { font: 12px ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--muted); overflow-wrap: anywhere; }
dl { margin: 0; }
.row { display: grid; grid-template-columns: 76px 1fr; gap: 8px; padding: 2px 0; }
dt { color: var(--muted); }
dd { margin: 0; overflow-wrap: anywhere; }
table.signals { width: 100%; border-collapse: collapse; margin-top: 10px; font-size: 13px; }
.signals th, .signals td { text-align: left; padding: 4px 6px; border-top: 1px solid var(--line); vertical-align: top; }
.signals th { color: var(--muted); font-weight: 600; border-top: 0; }
.signals .num { text-align: right; white-space: nowrap; }
.signals tr.agree td:nth-child(3) { color: var(--agree); }
.signals tr.disagree td:nth-child(3) { color: var(--disagree); }
.signals tr.agree { background: var(--agree-bg); }
.signals tr.disagree { background: var(--disagree-bg); }
.signals td.det { font-style: italic; }
.anchor { font-size: 12px; }
ul.evidence { margin: 8px 0 0; padding-left: 18px; color: var(--muted); }
.notes { margin: 6px 0 0; color: var(--disagree); }
details.actions { margin-top: 10px; }
details.actions summary { cursor: pointer; color: var(--accent); }
details.actions .row { grid-template-columns: 130px 1fr; }
.actions dt { color: var(--fg); font-weight: 600; }
a { color: var(--accent); overflow-wrap: anywhere; }
.help { font-size: 13px; }
.empty { padding: 40px; text-align: center; color: var(--muted); }
`;

const JS = `
(function () {
  var items = Array.prototype.slice.call(document.querySelectorAll('article.item'));
  if (items.length === 0) return;
  var current = -1;
  function select(i, scroll) {
    if (i < 0 || i >= items.length) return;
    if (current >= 0) items[current].classList.remove('current');
    current = i;
    items[i].classList.add('current');
    if (scroll) items[i].scrollIntoView({ block: 'start', behavior: 'smooth' });
    items[i].focus({ preventScroll: true });
    try { history.replaceState(null, '', '#' + items[i].id); } catch (e) {}
  }
  items.forEach(function (el, i) { el.addEventListener('click', function () { select(i, false); }); });
  var hash = location.hash.replace('#', '');
  var start = 0;
  items.forEach(function (el, i) { if (el.id === hash) start = i; });
  select(start, false);
  document.addEventListener('keydown', function (ev) {
    if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
    var t = ev.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) return;
    var k = ev.key;
    if (k === 'j' || k === 'J' || k === 'ArrowDown' && ev.shiftKey) { ev.preventDefault(); select(Math.min(items.length - 1, current + 1), true); }
    else if (k === 'k' || k === 'K' || k === 'ArrowUp' && ev.shiftKey) { ev.preventDefault(); select(Math.max(0, current - 1), true); }
    else if (k === 'g') { ev.preventDefault(); select(0, true); }
    else if (k === 'G') { ev.preventDefault(); select(items.length - 1, true); }
    else if (k === 'e') { var d = items[current].querySelector('details.actions'); if (d) d.open = !d.open; }
    else if (k === 'm' || k === 'M' || k === 'n' || k === 'N' || k === 's' || k === 'S') {
      var d2 = items[current].querySelector('details.actions'); if (d2) d2.open = true;
    }
  });
})();
`;

/** One self-contained HTML document for a loaded queue. Pure. */
export function renderReviewHtml(q: ReviewQueueExport): string {
  const tiers = { deterministic: 0, probabilistic: 0 };
  const buckets = new Map<string, number>();
  for (const it of q.items) {
    tiers[it.tier] += 1;
    const b = `${Math.min(9, Math.floor(it.score * 10)) / 10}`;
    buckets.set(b, (buckets.get(b) ?? 0) + 1);
  }
  const histogram = [...buckets.entries()]
    .sort(([a], [b]) => Number(b) - Number(a))
    .map(([b, n]) => `${Number(b).toFixed(1)}–${(Number(b) + 0.1).toFixed(1)}: ${n}`)
    .join(' · ');
  const body =
    q.items.length === 0
      ? `<p class="empty">No ${esc(q.status)} review items.</p>`
      : q.items.map(itemHtml).join('\n');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ocmgr review queue · ${esc(short(q.workspaceId))}</title>
<style>${CSS}</style>
</head>
<body>
<main>
<div class="top">
  <h1>Review queue <span class="muted">· workspace ${esc(q.workspaceId)}</span></h1>
  <p>${q.items.length} of ${q.total} ${esc(q.status)} ${plural(q.total, 'item', 'items')} shown (limit ${q.limit}), best first: priority = score × activity, then score. Generated ${esc(q.generatedAt)}.</p>
  <p class="muted">${tiers.probabilistic} probabilistic · ${tiers.deterministic} deterministic held for review${histogram.length > 0 ? ` · by score ${esc(histogram)}` : ''}</p>
  <p class="help"><kbd>J</kbd> next · <kbd>K</kbd> previous · <kbd>g</kbd>/<kbd>G</kbd> first/last · <kbd>E</kbd> toggle "what each decision would do" · <kbd>M</kbd>/<kbd>N</kbd>/<kbd>S</kbd> preview merge / not the same / skip (read-only). Emails are masked.</p>
</div>
${body}
</main>
<script>${JS}</script>
</body>
</html>
`;
}

export async function exportReviewHtml(
  tx: TenantTx,
  options: ReviewQueueOptions = {},
): Promise<{ html: string; queue: ReviewQueueExport }> {
  const queue = await loadReviewQueue(tx, options);
  return { html: renderReviewHtml(queue), queue };
}
