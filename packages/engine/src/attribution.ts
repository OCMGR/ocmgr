/**
 * The attribution resolver (ADR 0046).
 *
 * A conversion is a qualifying activity in the conversion set. It
 * is tied to a tracked link by the first basis that applies, in strict
 * precedence:
 *
 * 1. `click_token` — the source reported an `oc_click` equal to a recorded click.
 * 2. `utm_link` — the reported UTM tuple names exactly one link. Only when
 *    no tuple matches can a generated slug in `utm_content` identify the link.
 *    A tie on the tuple remains ambiguous even if one link generated that slug
 *    and another copied it. A personal click by the converting member on
 *    the chosen link before conversion supplies the click ID.
 * 3. `member_time` — no reported key: the member the graph says converted has a
 *    personal click on a link to the same community event within seven days
 *    before an event registration, or on any link within 24 hours before any
 *    other conversion. Inferred, and always labelled so.
 *
 * Anonymous clicks never attribute an individual conversion, and bot, preview,
 * scanner and suspect clicks are never read. The answer is a deterministic
 * function of the graph as it stands, so it lives in `conversion_attributions`,
 * which is derived and rebuilt rather than appended: every write here settles
 * the rows of exactly the conversions it resolved, touching only those whose
 * answer changed.
 *
 * Membership changes what `member_time` answers, which is why it is resolved
 * inside the identity graph at all: a merge can make a newsletter click and a
 * Luma registration one person, and a split can undo it. A membership change
 * asks `recomputeProfiles` to re-resolve those members, in the same transaction
 * that changed them (`reresolveAttributionFor`). New conversions are picked up by
 * `attribution.sweep` (`sweepAttribution`), and `rebuildAttribution` does the
 * whole workspace, or one member, or a window, at a terminal.
 */
import {
  type AdNetwork,
  ATTRIBUTION_MODEL_VERSION,
  ATTRIBUTION_REPORT_DEFAULT_DAYS,
  type AttributionBasis,
  type AttributionBasisCounts,
  type AttributionGroup,
  type AttributionReport,
  type AttributionReportRow,
  type AttributionStep,
  CONVERSION_TYPES,
  type ConversionAttributionView,
  type ConversionSources,
  EVENT_CONVERSION_TYPES,
  type ExplainAttributionInput,
  type ExplainAttributionOutput,
  GetAttributionReportInput,
  isRandomSlugShape,
  type LinkSettings,
  ListConversionAttributionsInput,
  type ListConversionAttributionsOutput,
  linkSettingsFrom,
  MEMBER_TIME_WINDOW_MS,
  REPORTED_SOURCES_LIMIT,
  RebuildAttributionInput,
  type RebuildAttributionOutput,
  type ReportedSourceRow,
  SIGNUP_TYPES,
} from '@ocmgr/core';
import { lockWorkspace, schema, type TenantDb, type TenantTx, withPlanRecovery } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { activityWindow } from './activity-window.js';
import { chunk } from './chunk.js';
import { notErasedIdentitySql } from './erasedGuard.js';
import { MemberNotFoundError, RequestRefusedError } from './errors.js';
import { displayInstantText, instantKey, parseInstantBound } from './instant.js';
import {
  attributionPlanRecovery,
  conversionSource,
  decodeLinkCursor,
  encodeLinkCursor,
  previousLinkClick,
  type ReportedColumns,
  reportedColumns,
  reportedKnown,
  reportedOf,
} from './link-sql.js';
import { finalUrl, linkBase } from './link-url.js';
import { resolveMemberId } from './member-resolution.js';
import { getWorkspaceSettings, isOutsideCommunitySql } from './team-state.js';

/** Conversions resolved per transaction by the sweep and the rebuild. */
export const ATTRIBUTION_PAGE = 500;

/**
 * How far back, by ingest time, the sweep looks for conversions with no answer
 * yet. Each sweep re-reads that window, so the answer does not depend on a
 * stored watermark; a worker stopped for longer than this leaves older
 * conversions to `ocmgr attribution rebuild --since`.
 */
export const ATTRIBUTION_SWEEP_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;

// ADR 0040: the Circle yes is a registration at its observed activity time,
// including when a later answer or roster observation records a withdrawal.
export const conversionSql = (types: readonly string[] = CONVERSION_TYPES): SQL =>
  sql`(a.type in (${sql.join(
    types.map((t) => sql`${t}`),
    sql`, `,
  )}) and (a.type <> 'event_rsvp' or (i.source_kind = 'circle' and a.payload->>'rsvpStatus' = 'yes')))`;

/** A click the resolver may read: a person's browser, never a bot, preview or scanner. */
const countableClick = (c: SQL): SQL =>
  sql`${c}.ua_class in ('browser', 'unknown') and ${c}.suspect is null`;
/** A personal click: through a recipient token, by an identity erasure has not cleared. */
const personalClick = (c: SQL): SQL =>
  sql`${c}.identity_id is not null and ${c}.redacted_at is null and ${countableClick(c)}`;

const iso = (value: Date | string) => new Date(value).toISOString();

/** The fixed windows as SQL intervals; constants, never input. */
const EVENT_WINDOW = sql.raw(`interval '${MEMBER_TIME_WINDOW_MS.event} milliseconds'`);
const OTHER_WINDOW = sql.raw(`interval '${MEMBER_TIME_WINDOW_MS.other} milliseconds'`);

/** The click is eligible at the conversion instant and expires at the window boundary. */
const personalClickInWindow = (at: SQL, window: SQL): SQL =>
  sql`${personalClick(sql`c`)} and c.clicked_at <= ${at} and c.clicked_at > ${at} - ${window}`;

interface Conversion {
  id: string;
  type: string;
  occurredAt: string;
  memberId: string;
  connectionId: string;
  threadRef: string | null;
  reported: {
    utmSource: string | null;
    utmMedium: string | null;
    utmCampaign: string | null;
    utmContent: string | null;
    utmTerm: string | null;
    clickToken: string | null;
    referrerHost: string | null;
  } | null;
}

interface Chosen {
  basis: AttributionBasis;
  linkId: string;
  clickId: string | null;
  windowMs: number | null;
}

interface Resolution {
  conversion: Conversion;
  steps: AttributionStep[];
  chosen: Chosen | null;
}

// Destinations such as Luma trim UTM labels and omit blanks. Compare both
// sides that way, keeping all holders so collisions stay ambiguous.
function tupleKey(values: readonly (string | null | undefined)[]): string | null {
  const labels = values.map((value) => value?.trim() || null);
  return labels.every((v) => v === null) ? null : JSON.stringify(labels);
}

/** What a reported UTM can name: the links by first slug, and by their whole tuple. */
interface LinkKeyPeriod {
  id: string;
  from: string;
  until: string | null;
}
interface LinkKeys {
  tuples: Map<string, LinkKeyPeriod[]>;
  slugs: Map<string, LinkKeyPeriod[]>;
  unknown: Map<string, LinkKeyPeriod[]>;
  legacyTuples: Map<string, LinkKeyPeriod[]>;
}

function emptyLinkKeys(): LinkKeys {
  return { tuples: new Map(), slugs: new Map(), unknown: new Map(), legacyTuples: new Map() };
}

/** The first random slug riding at the end of a `utm_content`, if that is what it carries. */
function contentSlug(content: string | null): string | null {
  if (content === null) return null;
  const slug = content.slice(content.lastIndexOf('.') + 1);
  return isRandomSlugShape(slug) ? slug : null;
}

function addKey(map: Map<string, LinkKeyPeriod[]>, key: string, period: LinkKeyPeriod): void {
  const list = map.get(key);
  if (list) list.push(period);
  else map.set(key, [period]);
}

function containsInstant(period: LinkKeyPeriod, at: string): boolean {
  return period.from <= at && (period.until === null || at < period.until);
}

/**
 * The links that name this key at `at`. A link sending the key at that instant
 * wins. Otherwise a visitor may carry UTMs from a click made before a later
 * edit, so the links that sent the key at any earlier time name it instead.
 */
function keysHeldBy(entries: LinkKeyPeriod[] | undefined, at: string): string[] {
  const current = entries?.filter((p) => containsInstant(p, at));
  const periods = current?.length ? current : entries?.filter((p) => p.from <= at);
  return [...new Set(periods?.map((p) => p.id) ?? [])];
}

type UtmFields = Parameters<typeof finalUrl>[0];
function recordLinkKeys(
  keys: LinkKeys,
  fields: UtmFields,
  overridden: boolean,
  period: LinkKeyPeriod,
) {
  let params: URLSearchParams;
  try {
    params = new URL(finalUrl(fields)).searchParams;
  } catch {
    addKey(keys.unknown, period.id, period);
    return;
  }
  const content = params.get('utm_content');
  const slug = !overridden && content === fields.utmContent ? contentSlug(content) : null;
  if (slug !== null) addKey(keys.slugs, slug, period);
  const keyFor = (campaign: string | null) =>
    tupleKey([
      params.get('utm_source'),
      params.get('utm_medium'),
      campaign,
      content,
      params.get('utm_term'),
    ]);
  const key = keyFor(params.get('utm_campaign'));
  if (key !== null) addKey(keys.tuples, key, period);

  // Before v7, override with no campaign let the target's campaign through.
  // Keep evidence for existing answers, never assign a new one from it.
  if (fields.utmPolicy === 'override' && fields.utmCampaign === null) {
    const prior = keyFor(new URL(fields.targetUrl).searchParams.get('utm_campaign'));
    if (prior !== null && prior !== key) addKey(keys.legacyTuples, prior, period);
  }
}

/**
 * Every tracked link's keys, as its final URL sends them. Built from the URL
 * rather than the columns because a target's own UTMs win under the `append`
 * policy, and that is what the destination saw.
 *
 * The slug is the durable one. Editing a link's campaign, channel or item changes
 * its tuple and leaves its first slug alone, so a conversion made before the edit
 * still names the link. A link whose `utm_content` is not the generated one never
 * sent a slug, and only its tuple can name it.
 */
async function linkKeys(tx: TenantTx): Promise<LinkKeys> {
  const rows = await tx
    .select({
      id: schema.trackedLinks.id,
      created: instantKey(sql`${schema.trackedLinks.createdAt}`).mapWith(String),
      targetUrl: schema.trackedLinks.targetUrl,
      utmPolicy: schema.trackedLinks.utmPolicy,
      utmSource: schema.trackedLinks.utmSource,
      utmMedium: schema.trackedLinks.utmMedium,
      utmCampaign: schema.trackedLinks.utmCampaign,
      utmContent: schema.trackedLinks.utmContent,
      utmTerm: schema.trackedLinks.utmTerm,
      utmContentOverridden: schema.trackedLinks.utmContentOverridden,
    })
    .from(schema.trackedLinks);
  const keys = emptyLinkKeys();
  // Start with the URL the link emits today, then undo each audited edit, back
  // to the link's creation. Only the fields used by finalUrl matter; omitted
  // fields were unchanged and an explicit null clears a label.
  const edits = await tx.execute<{
    id: string;
    at: string;
    before: Partial<UtmFields>;
  }>(sql`select subjects->>'linkId' as id, ${instantKey(sql`created_at`)} as at,
      "before"
    from audit_events where action = 'tracked_link.updated'
      and "before" ?| array['utmSource','utmMedium','utmCampaign','utmContent','utmTerm','utmPolicy','targetUrl']
    order by audit_events.created_at desc, audit_events.id desc`);
  const editsByLink = new Map<string, typeof edits.rows>();
  for (const edit of edits.rows) {
    const prior = editsByLink.get(edit.id);
    if (prior) prior.push(edit);
    else editsByLink.set(edit.id, [edit]);
  }
  link: for (const row of rows) {
    let fields: UtmFields = row;
    let until: string | null = null;
    const history = editsByLink.get(row.id) ?? [];
    for (const [i, edit] of history.entries()) {
      recordLinkKeys(keys, fields, row.utmContentOverridden, { id: row.id, from: edit.at, until });
      // An audit UUID is not a sequence. At a tied microsecond the current
      // state is known, but the order of conflicting patches before it is not.
      if (history[i + 1]?.at === edit.at) {
        addKey(keys.unknown, row.id, { id: row.id, from: row.created, until: edit.at });
        continue link;
      }
      fields = { ...fields, ...edit.before };
      until = edit.at;
    }
    recordLinkKeys(keys, fields, row.utmContentOverridden, {
      id: row.id,
      from: row.created,
      until,
    });
  }
  return keys;
}

/** The conversions among these activities, with what their source reported. */
async function loadConversions(tx: TenantTx, ids: readonly string[]): Promise<Conversion[]> {
  if (ids.length === 0) return [];
  const rows = await tx.execute<{
    id: string;
    type: string;
    occurred_at: string;
    member_id: string;
    connection_id: string;
    thread_ref: string | null;
    has_reported: boolean;
    utm_source: string | null;
    utm_medium: string | null;
    utm_campaign: string | null;
    utm_content: string | null;
    utm_term: string | null;
    click_token: string | null;
    referrer_host: string | null;
  }>(sql`
    select a.id, a.type, ${instantKey(sql`a.occurred_at`)} as occurred_at, i.member_id,
      a.connection_id, a.thread_ref,
      aa.activity_event_id is not null as has_reported,
      aa.utm_source, aa.utm_medium, aa.utm_campaign, aa.utm_content, aa.utm_term,
      aa.click_token, aa.referrer_host
    from activity_events a
    join identities i on i.id = a.identity_id
    left join activity_attributions aa on aa.activity_event_id = a.id and aa.redacted_at is null
    where a.id = any(${sql.param([...ids])}::uuid[])
      and ${conversionSql()}
      and ${notErasedIdentitySql(sql`a.identity_id`)}`);
  return rows.rows.map((r) => ({
    id: r.id,
    type: r.type,
    occurredAt: r.occurred_at,
    connectionId: r.connection_id,
    memberId: r.member_id,
    threadRef: r.thread_ref,
    reported: r.has_reported
      ? {
          utmSource: r.utm_source,
          utmMedium: r.utm_medium,
          utmCampaign: r.utm_campaign,
          utmContent: r.utm_content,
          utmTerm: r.utm_term,
          clickToken: r.click_token,
          referrerHost: r.referrer_host,
        }
      : null,
  }));
}

const isEventConversion = (c: Conversion) => EVENT_CONVERSION_TYPES.includes(c.type);

/**
 * Resolve conversions, keeping each basis's outcome. `explain` evaluates every
 * basis for every conversion; otherwise a later basis is read only for the
 * conversions an earlier one left unanswered.
 */
async function resolve(
  tx: TenantTx,
  conversions: readonly Conversion[],
  options: { explain?: boolean } = {},
): Promise<Resolution[]> {
  if (conversions.length === 0) return [];
  const explain = options.explain === true;
  const out = new Map<string, Resolution>(
    conversions.map((c) => [c.id, { conversion: c, steps: [], chosen: null }]),
  );
  const open = (c: Conversion) => explain || out.get(c.id)?.chosen === null;
  const settle = (c: Conversion, step: AttributionStep, chosen?: Chosen) => {
    const r = out.get(c.id);
    if (!r) return;
    const reached = r.chosen === null;
    r.steps.push(
      reached || step.outcome !== 'matched'
        ? step
        : { ...step, detail: `${step.detail} (not used: an earlier basis applied)` },
    );
    if (reached && chosen) r.chosen = chosen;
  };

  // 1. click_token: the exact click.
  const tokens = [
    ...new Set(conversions.flatMap((c) => (c.reported?.clickToken ? [c.reported.clickToken] : []))),
  ];
  const clicks = new Map<string, { id: string; linkId: string }>();
  for (const slice of chunk(tokens)) {
    const rows = await tx.execute<{ id: string; link_id: string; click_token: string }>(sql`
      select c.id, c.link_id, c.click_token from link_clicks c
      where c.click_token = any(${sql.param(slice)}::text[]) and c.redacted_at is null
        and ${countableClick(sql`c`)}`);
    for (const row of rows.rows) clicks.set(row.click_token, { id: row.id, linkId: row.link_id });
  }
  // A click the retention compaction has since deleted: its answer named the link
  // and keeps it, with no click to cite. Nothing else can stand in for that token.
  const compacted = new Map<string, string>();
  const orphans = conversions.flatMap((c) =>
    c.reported?.clickToken && !clicks.has(c.reported.clickToken) ? [c.id] : [],
  );
  for (const slice of chunk(orphans)) {
    const rows = await tx.execute<{ id: string; link_id: string }>(sql`
      select ca.activity_event_id as id, ca.link_id from conversion_attributions ca
      where ca.activity_event_id = any(${sql.param(slice)}::uuid[])
        and ca.basis = 'click_token' and ca.click_id is null`);
    for (const row of rows.rows) compacted.set(row.id, row.link_id);
  }
  for (const c of conversions) {
    const token = c.reported?.clickToken ?? null;
    const click = token === null ? undefined : clicks.get(token);
    const kept = compacted.get(c.id);
    if (token === null)
      settle(c, step('click_token', 'no_key', 'The source reported no click token.'));
    else if (kept !== undefined)
      settle(
        c,
        step(
          'click_token',
          'matched',
          'The reported click token named this link; retention has since compacted the click.',
          kept,
        ),
        { basis: 'click_token', linkId: kept, clickId: null, windowMs: null },
      );
    else if (!click)
      settle(
        c,
        step('click_token', 'no_match', 'The reported click token matches no counted click.'),
      );
    else
      settle(
        c,
        step(
          'click_token',
          'matched',
          'The reported click token is this click.',
          click.linkId,
          click.id,
        ),
        { basis: 'click_token', linkId: click.linkId, clickId: click.id, windowMs: null },
      );
  }

  // 2. utm_link: read the link history only when a conversion reported UTMs.
  // Edits can change the tuple a link sent. Compare the report with the
  // keys in effect at the conversion before consulting a previous answer.
  const reportedUtms = (c: Conversion) =>
    tupleKey(
      c.reported === null
        ? []
        : [
            c.reported.utmSource,
            c.reported.utmMedium,
            c.reported.utmCampaign,
            c.reported.utmContent,
            c.reported.utmTerm,
          ],
    );
  const reported = conversions.filter((c) => open(c) && reportedUtms(c) !== null);
  const keys: LinkKeys = reported.length ? await linkKeys(tx) : emptyLinkKeys();
  const heldUtm = new Map<string, string>();
  const holders = reported.map((c) => c.id);
  for (const slice of chunk(holders)) {
    const rows = await tx.execute<{ id: string; link_id: string }>(sql`
      select ca.activity_event_id as id, ca.link_id from conversion_attributions ca
      where ca.activity_event_id = any(${sql.param(slice)}::uuid[]) and ca.basis = 'utm_link'`);
    for (const row of rows.rows) heldUtm.set(row.id, row.link_id);
  }
  const utmMatches: { c: Conversion; linkId: string; retained: boolean }[] = [];
  for (const c of conversions) {
    if (!open(c)) {
      settle(c, step('utm_link', 'not_reached', 'An earlier basis applied.'));
      continue;
    }
    const key = reportedUtms(c);
    // A copied destination or explicit content override can carry another
    // link's suffix. A suffix can fill missing evidence but cannot break a tie.
    let matched = key === null ? [] : keysHeldBy(keys.tuples.get(key), c.occurredAt);
    if (matched.length === 0) {
      const slug = contentSlug(c.reported?.utmContent ?? null);
      if (slug !== null) matched = keysHeldBy(keys.slugs.get(slug), c.occurredAt);
    }
    const held = heldUtm.get(c.id);
    // Retain only evidence from an unresolved period, or from a URL sent by then.
    const retained =
      matched.length === 0 &&
      held !== undefined &&
      (keys.unknown.get(held)?.some((period) => containsInstant(period, c.occurredAt)) === true ||
        (key !== null &&
          // As in keysHeldBy, a visitor may carry UTMs from before a later edit.
          keys.legacyTuples
            .get(key)
            ?.some((period) => period.id === held && period.from <= c.occurredAt) === true));
    const links = retained ? [held] : matched;
    if (key === null) settle(c, step('utm_link', 'no_key', 'The source reported no UTMs.'));
    else if (links.length === 0)
      settle(c, step('utm_link', 'no_match', 'The reported UTMs match no tracked link.'));
    else if (links.length > 1)
      settle(
        c,
        step('utm_link', 'ambiguous', `The reported UTMs match ${links.length} tracked links.`),
      );
    else utmMatches.push({ c, linkId: links[0] as string, retained });
  }
  // Upgraded to the click when the same member clicked that link personally first.
  const upgrades = new Map<string, string>();
  for (const slice of chunk(utmMatches)) {
    if (slice.length === 0) continue;
    const rows = await tx.execute<{ activity_id: string; click_id: string }>(sql`
      select distinct on (x.activity_id) x.activity_id, c.id as click_id
      from unnest(${sql.param(slice.map((m) => m.c.id))}::uuid[],
                  ${sql.param(slice.map((m) => m.linkId))}::uuid[],
                  ${sql.param(slice.map((m) => m.c.memberId))}::uuid[],
                  ${sql.param(slice.map((m) => m.c.occurredAt))}::timestamptz[])
        as x(activity_id, link_id, member_id, occurred_at)
      join identities ci on ci.member_id = x.member_id
      join link_clicks c on c.identity_id = ci.id and c.link_id = x.link_id
        and c.clicked_at <= x.occurred_at and ${personalClick(sql`c`)}
      order by x.activity_id, c.clicked_at desc, c.id desc`);
    for (const row of rows.rows) upgrades.set(row.activity_id, row.click_id);
  }
  for (const { c, linkId, retained } of utmMatches) {
    const clickId = upgrades.get(c.id) ?? null;
    const reason = retained
      ? 'The stored UTM attribution names this link for a historical URL that may differ from the current one.'
      : 'The reported UTMs match this link.';
    settle(
      c,
      step(
        'utm_link',
        'matched',
        clickId === null ? reason : `${reason} The member clicked it personally first.`,
        linkId,
        clickId,
      ),
      { basis: 'utm_link', linkId, clickId, windowMs: null },
    );
  }

  // 3. member_time: a personal click by the same member, inside the window.
  const pending = conversions.filter((c) => {
    if (open(c)) return true;
    settle(c, step('member_time', 'not_reached', 'An earlier basis applied.'));
    return false;
  });
  const events = pending.filter(isEventConversion);
  const others = pending.filter((c) => !isEventConversion(c));
  const nearest = new Map<string, { clickId: string; linkId: string }>();
  for (const slice of chunk(events.filter((c) => c.threadRef !== null))) {
    const rows = await tx.execute<{ activity_id: string; click_id: string; link_id: string }>(sql`
      select distinct on (x.activity_id) x.activity_id, c.id as click_id, c.link_id
      from unnest(${sql.param(slice.map((c) => c.id))}::uuid[],
                  ${sql.param(slice.map((c) => c.memberId))}::uuid[],
                  ${sql.param(slice.map((c) => c.occurredAt))}::timestamptz[],
                  ${sql.param(slice.map((c) => c.connectionId))}::uuid[],
                  ${sql.param(slice.map((c) => c.threadRef as string))}::text[])
        as x(activity_id, member_id, occurred_at, connection_id, thread_ref)
      join identities ci on ci.member_id = x.member_id
      join link_clicks c on c.identity_id = ci.id and ${personalClickInWindow(sql`x.occurred_at`, EVENT_WINDOW)}
      join tracked_links l on l.id = c.link_id
      join community_events ce on ce.id = l.community_event_id
        and ce.connection_id = x.connection_id and ce.thread_ref = x.thread_ref
      order by x.activity_id, c.clicked_at desc, c.id desc`);
    for (const row of rows.rows)
      nearest.set(row.activity_id, { clickId: row.click_id, linkId: row.link_id });
  }
  for (const slice of chunk(others)) {
    const rows = await tx.execute<{ activity_id: string; click_id: string; link_id: string }>(sql`
      select distinct on (x.activity_id) x.activity_id, c.id as click_id, c.link_id
      from unnest(${sql.param(slice.map((c) => c.id))}::uuid[],
                  ${sql.param(slice.map((c) => c.memberId))}::uuid[],
                  ${sql.param(slice.map((c) => c.occurredAt))}::timestamptz[])
        as x(activity_id, member_id, occurred_at)
      join identities ci on ci.member_id = x.member_id
      join link_clicks c on c.identity_id = ci.id and ${personalClickInWindow(sql`x.occurred_at`, OTHER_WINDOW)}
      order by x.activity_id, c.clicked_at desc, c.id desc`);
    for (const row of rows.rows)
      nearest.set(row.activity_id, { clickId: row.click_id, linkId: row.link_id });
  }
  for (const c of pending) {
    const event = isEventConversion(c);
    const windowMs = event ? MEMBER_TIME_WINDOW_MS.event : MEMBER_TIME_WINDOW_MS.other;
    const found = nearest.get(c.id);
    if (event && c.threadRef === null)
      settle(
        c,
        step('member_time', 'no_key', 'An event registration that names no community event.'),
      );
    else if (!found)
      settle(
        c,
        step(
          'member_time',
          'no_match',
          event
            ? 'The member has no personal click on a link to this event in the seven days before.'
            : 'The member has no personal click on any link in the 24 hours before.',
        ),
      );
    else
      settle(
        c,
        step(
          'member_time',
          'matched',
          event
            ? 'Inferred: the member clicked a personal link to this event in the seven days before.'
            : 'Inferred: the member clicked a personal link in the 24 hours before.',
          found.linkId,
          found.clickId,
        ),
        { basis: 'member_time', linkId: found.linkId, clickId: found.clickId, windowMs },
      );
  }
  return [...out.values()];
}

function step(
  basis: AttributionBasis,
  outcome: AttributionStep['outcome'],
  detail: string,
  linkId: string | null = null,
  clickId: string | null = null,
): AttributionStep {
  return { basis, outcome, linkId, clickId, detail };
}

interface WriteCounts {
  conversions: number;
  attributed: AttributionBasisCounts;
  removed: number;
}

const emptyCounts = (): WriteCounts => ({
  conversions: 0,
  attributed: { click_token: 0, utm_link: 0, member_time: 0 },
  removed: 0,
});

/**
 * Settle the stored answers for exactly these activities with what the resolver
 * decides now. An activity that is no longer a resolvable conversion (erased, say)
 * loses its row and gets none. An answer that did not change is not written, so a
 * re-resolve that finds nothing new costs reads only. Rows go in activity order and
 * on conflict update, so resolvers racing over the same conversion (a merge and the
 * sweep, say) converge rather than abort each other with a 23505.
 */
async function resolveAndWrite(
  tx: TenantTx,
  activityIds: readonly string[],
  counts: WriteCounts,
): Promise<void> {
  if (activityIds.length === 0) return;
  // Decide from the graph after any concurrent merge, split or erasure has
  // committed. Fencing just the final write could restore the former answer.
  await lockWorkspace(tx, 'exclusive', 'attribution.resolve');
  for (const slice of chunk([...new Set(activityIds)].sort(), ATTRIBUTION_PAGE)) {
    const conversions = await loadConversions(tx, slice);
    const resolved = await resolve(tx, conversions);
    const stored = await tx.execute<{
      id: string;
      link_id: string;
      click_id: string | null;
      basis: string;
      window_ms: number | null;
      model_version: number;
    }>(sql`select activity_event_id as id, link_id, click_id, basis, window_ms, model_version
      from conversion_attributions where activity_event_id = any(${sql.param(slice)}::uuid[])`);
    const before = new Map(stored.rows.map((row) => [row.id, row]));
    counts.conversions += conversions.length;
    const rows = resolved
      .flatMap((r) =>
        r.chosen === null
          ? []
          : [
              {
                activityEventId: r.conversion.id,
                linkId: r.chosen.linkId,
                clickId: r.chosen.clickId,
                basis: r.chosen.basis,
                windowMs: r.chosen.windowMs,
                modelVersion: ATTRIBUTION_MODEL_VERSION,
              },
            ],
      )
      .sort((a, b) => (a.activityEventId < b.activityEventId ? -1 : 1));
    for (const row of rows) counts.attributed[row.basis] += 1;
    const wanted = new Set(rows.map((row) => row.activityEventId));
    const stale = stored.rows.filter((row) => !wanted.has(row.id)).map((row) => row.id);
    if (stale.length > 0) {
      await tx.execute(sql`delete from conversion_attributions
        where activity_event_id = any(${sql.param(stale)}::uuid[])`);
      counts.removed += stale.length;
    }
    const changed = rows.filter((row) => {
      const was = before.get(row.activityEventId);
      return (
        was === undefined ||
        was.link_id !== row.linkId ||
        was.click_id !== row.clickId ||
        was.basis !== row.basis ||
        was.window_ms !== row.windowMs ||
        was.model_version !== row.modelVersion
      );
    });
    counts.removed += changed.filter((row) => before.has(row.activityEventId)).length;
    if (changed.length > 0)
      await tx
        .insert(schema.conversionAttributions)
        .values(changed)
        .onConflictDoUpdate({
          target: schema.conversionAttributions.activityEventId,
          set: {
            linkId: sql`excluded.link_id`,
            clickId: sql`excluded.click_id`,
            basis: sql`excluded.basis`,
            windowMs: sql`excluded.window_ms`,
            modelVersion: sql`excluded.model_version`,
            resolvedAt: sql`now()`,
          },
        });
  }
}

/** Settle these conversions now: a click they may cite has stopped being evidence. */
export async function reresolveActivities(
  tx: TenantTx,
  activityIds: readonly string[],
): Promise<void> {
  if (activityIds.length > 0) await resolveAndWrite(tx, activityIds, emptyCounts());
}

/**
 * A link now leads to another community event, or to none, which is what
 * `member_time` matches a registration on. Settles what is credited to the link
 * and every conversion its personal clicks could explain. The sweep would not:
 * it never revisits an answer, nor a conversion more than a week old.
 */
export async function reresolveLinkEvent(tx: TenantTx, linkId: string): Promise<void> {
  const rows = await tx.execute<{ id: string }>(sql`
    select ca.activity_event_id as id from conversion_attributions ca
    where ca.link_id = ${linkId}::uuid and ca.basis = 'member_time'
    union
    select a.id from link_clicks c
    join identities ci on ci.id = c.identity_id
    join identities i on i.member_id = ci.member_id
    join activity_events a on a.identity_id = i.id
      and a.occurred_at >= c.clicked_at
      and a.occurred_at < c.clicked_at + ${EVENT_WINDOW}
      and ${conversionSql(EVENT_CONVERSION_TYPES)}
    where c.link_id = ${linkId}::uuid and ${personalClick(sql`c`)}`);
  await reresolveActivities(
    tx,
    rows.rows.map((row) => row.id),
  );
}

async function hasTrackedLinks(tx: TenantTx): Promise<boolean> {
  const rows = await tx.execute(sql`select 1 from tracked_links limit 1`);
  return rows.rows.length > 0;
}

/**
 * The members a profile recompute touched (a merge, a split, an unmerge, a
 * review decision): re-resolve every conversion whose answer can depend on who
 * they are. That is their own conversions near a personal click of theirs,
 * their reported conversions when they have personal clicks at all (a utm_link
 * answer is upgraded to the click), and any conversion already credited to
 * them or to a click of theirs. A member
 * with neither has nothing membership could change, and costs two indexed
 * reads. Off, or with no tracked link in the workspace, it is one read.
 */
export async function reresolveAttributionFor(
  tx: TenantTx,
  memberIds: readonly string[],
  env: Record<string, string | undefined> = process.env,
): Promise<number> {
  if (memberIds.length === 0 || !linkSettingsFrom(env).enabled) return 0;
  return reresolveMemberAttribution(tx, memberIds);
}

async function affectedConversions(
  tx: TenantTx,
  memberIds: readonly string[],
): Promise<Set<string>> {
  const affected = new Set<string>();
  for (const slice of chunk([...new Set(memberIds)])) {
    const members = sql`${sql.param(slice)}::uuid[]`;
    const rows = await tx.execute<{ id: string }>(sql`
      select ca.activity_event_id as id from conversion_attributions ca
      join activity_events a on a.id = ca.activity_event_id
      join identities i on i.id = a.identity_id
      where i.member_id = any(${members})
      union
      select ca.activity_event_id from conversion_attributions ca
      join link_clicks c on c.id = ca.click_id
      join identities ci on ci.id = c.identity_id
      where ci.member_id = any(${members})
      union
      select a.id from identities ci
      join link_clicks c on c.identity_id = ci.id and ${personalClick(sql`c`)}
      join identities i on i.member_id = ci.member_id
      join activity_events a on a.identity_id = i.id
        and a.occurred_at >= c.clicked_at
        and a.occurred_at < c.clicked_at + ${EVENT_WINDOW}
        and ${conversionSql()}
      where ci.member_id = any(${members})
      union
      select a.id from identities i
      join activity_events a on a.identity_id = i.id and ${conversionSql()}
      join activity_attributions aa on aa.activity_event_id = a.id and aa.redacted_at is null
      where i.member_id = any(${members})
        and exists (select 1 from identities pi
          join link_clicks c on c.identity_id = pi.id and ${personalClick(sql`c`)}
          where pi.member_id = i.member_id)`);
    for (const row of rows.rows) affected.add(row.id);
  }
  return affected;
}

/**
 * Whether a membership change to these members could move a stored or future
 * attribution answer: links on, a tracked link in the workspace, and a
 * conversion {@link reresolveMemberAttribution} would settle. A background
 * recompute asks before choosing its fence (ADR 0053): false means the
 * recompute has no attribution work and may run beside ingest. Read without a
 * fence; a conversion that arrives afterwards belongs to `attribution.sweep`.
 */
export async function attributionMayMove(
  tx: TenantTx,
  memberIds: readonly string[],
  env: Record<string, string | undefined> = process.env,
): Promise<boolean> {
  if (memberIds.length === 0 || !linkSettingsFrom(env).enabled) return false;
  if (!(await hasTrackedLinks(tx))) return false;
  return (await affectedConversions(tx, memberIds)).size > 0;
}

/** The caller has already checked its runtime's link settings. */
export async function reresolveMemberAttribution(
  tx: TenantTx,
  memberIds: readonly string[],
): Promise<number> {
  if (!(await hasTrackedLinks(tx))) return 0;
  const affected = await affectedConversions(tx, memberIds);
  if (affected.size === 0) return 0;
  const counts = emptyCounts();
  await resolveAndWrite(tx, [...affected], counts);
  return counts.conversions;
}

/**
 * One page of the sweep: conversions ingested in the lookback window that have
 * no answer yet and could have one — a reported key, or a personal click by
 * their member before them. Returns the keyset position to continue from, or
 * null when the window is done.
 */
export async function sweepAttributionPage(
  tx: TenantTx,
  now: Date,
  after?: { createdAt: string; id: string },
): Promise<{
  resolved: number;
  attributed: number;
  next: { createdAt: string; id: string } | null;
}> {
  if (!(await hasTrackedLinks(tx))) return { resolved: 0, attributed: 0, next: null };
  // Outdated answers may credit a different link. Refresh them regardless
  // of age, alongside each new-conversions page. A commit updates their
  // version or removes the answer, so the next tick resumes.
  const outdated = await tx.execute<{ id: string }>(sql`
    select activity_event_id as id from conversion_attributions
    where model_version < ${ATTRIBUTION_MODEL_VERSION}
    order by model_version, activity_event_id limit ${ATTRIBUTION_PAGE}`);
  const cutoff = new Date(now.getTime() - ATTRIBUTION_SWEEP_LOOKBACK_MS).toISOString();
  const from = (at: SQL) => sql`${at} >= ${after?.createdAt ?? cutoff}::timestamptz
      ${after ? sql`and (${at}, a.id) > (${after.createdAt}::timestamptz, ${after.id}::uuid)` : sql``}
      and ${conversionSql()}
      and not exists (select 1 from conversion_attributions ca where ca.activity_event_id = a.id)`;
  // The second arm is attribution a later read filled in beside an activity
  // older than the window: it is new evidence, so it is walked by its own time.
  const rows = await tx.execute<{ id: string; created_at: string }>(sql`
    select id, ${instantKey(sql`at`)} as created_at from (
      (select a.id, a.created_at as at from activity_events a
      join identities i on i.id = a.identity_id
      where ${from(sql`a.created_at`)}
        and (exists (select 1 from activity_attributions aa
                     where aa.activity_event_id = a.id and aa.redacted_at is null)
          or exists (select 1 from identities pi
                     join link_clicks c on c.identity_id = pi.id
                       and ${personalClickInWindow(sql`a.occurred_at`, EVENT_WINDOW)}
                     where pi.member_id = i.member_id))
      order by a.created_at, a.id
      limit ${ATTRIBUTION_PAGE})
      union all
      (select a.id, aa.created_at as at from activity_attributions aa
      join activity_events a on a.id = aa.activity_event_id
      join identities i on i.id = a.identity_id
      where ${from(sql`aa.created_at`)}
        and aa.redacted_at is null and a.created_at < ${cutoff}::timestamptz
      order by aa.created_at, a.id
      limit ${ATTRIBUTION_PAGE})
    ) x order by at, id
    limit ${ATTRIBUTION_PAGE}`);
  const counts = emptyCounts();
  await resolveAndWrite(
    tx,
    [...outdated.rows, ...rows.rows].map((r) => r.id),
    counts,
  );
  const last = rows.rows.at(-1);
  const attributed =
    counts.attributed.click_token + counts.attributed.utm_link + counts.attributed.member_time;
  return {
    resolved: counts.conversions,
    attributed,
    next:
      rows.rows.length === ATTRIBUTION_PAGE && last
        ? { createdAt: last.created_at, id: last.id }
        : null,
  };
}

/** Refuse while the switch is off, like every link tool. */
function requireOn(settings: LinkSettings): void {
  if (!settings.enabled)
    throw new RequestRefusedError(
      'CONFIG',
      'Web attribution is switched off on this instance (OCMGR_LINKS is not on).',
      'Tracked links and attribution are off on this instance. An operator turns them on with OCMGR_LINKS=on, then restarts.',
    );
}

class RebuildDryRun extends Error {
  constructor(readonly result: unknown) {
    super('dry run: rolled back');
  }
}

/** A missing filter matches no rows; an ambiguous historical reference remains an error. */
async function attributionMember(tx: TenantTx, id: string): Promise<string | null> {
  try {
    return await resolveMemberId(tx, id);
  } catch (error) {
    if (error instanceof MemberNotFoundError) return null;
    throw error;
  }
}

/**
 * Rebuild the stored answers: the whole workspace, one member, or the conversions
 * since an instant. Synchronous, and one transaction per page of
 * {@link ATTRIBUTION_PAGE} conversions, so a large workspace holds no snapshot,
 * locks or dead rows for the length of the walk; a rebuild that stops part way has
 * committed what it did and can simply be run again. A dry run resolves and counts
 * each page in a transaction that is rolled back.
 */
export async function rebuildAttribution(
  db: TenantDb,
  workspaceId: string,
  raw: z.input<typeof RebuildAttributionInput>,
  settings: LinkSettings,
): Promise<RebuildAttributionOutput> {
  requireOn(settings);
  const input = RebuildAttributionInput.parse(raw);
  const dryRun = input.dry_run === true;
  const inPage = async <T>(fn: (tx: TenantTx) => Promise<T>): Promise<T> => {
    if (!dryRun) return db.tenant(workspaceId, fn);
    try {
      await db.tenant(workspaceId, async (tx) => {
        throw new RebuildDryRun(await fn(tx));
      });
    } catch (error) {
      if (error instanceof RebuildDryRun) return error.result as T;
      throw error;
    }
    throw new Error('unreachable');
  };
  const counts = emptyCounts();
  let after: string | null = null;
  for (;;) {
    const cursor: string | null = after;
    const page: { ids: string[]; counts: WriteCounts } = await inPage(async (tx) => {
      let memberId: string | null = null;
      if (input.member_id !== undefined) {
        // A merge or split may change who this reference names between pages.
        // Select and settle the page under the same graph fence.
        await lockWorkspace(tx, 'exclusive', 'attribution.rebuild');
        memberId = await attributionMember(tx, input.member_id);
        if (memberId === null)
          throw new RequestRefusedError(
            'NOT_FOUND',
            `No member ${input.member_id} in this workspace.`,
          );
      }
      const scope = sql`${conversionSql()}
        ${input.since ? sql`and a.occurred_at >= ${parseInstantBound('since', input.since)}::timestamptz` : sql``}
        ${cursor ? sql`and a.id > ${cursor}::uuid` : sql``}`;
      const rows = (
        await tx.execute<{ id: string }>(
          memberId === null
            ? sql`select a.id from activity_events a join identities i on i.id = a.identity_id where ${scope}
                order by a.id limit ${ATTRIBUTION_PAGE}`
            : sql`select id from (
                select a.id from activity_events a join identities i on i.id = a.identity_id
                where i.member_id = ${memberId}::uuid and ${scope}
                union
                select a.id from conversion_attributions ca
                join activity_events a on a.id = ca.activity_event_id
                join identities i on i.id = a.identity_id
                join link_clicks c on c.id = ca.click_id
                join identities ci on ci.id = c.identity_id
                where ci.member_id = ${memberId}::uuid and ${scope}
              ) x order by id limit ${ATTRIBUTION_PAGE}`,
        )
      ).rows;
      const pageCounts = emptyCounts();
      const ids = rows.map((r) => r.id);
      await resolveAndWrite(tx, ids, pageCounts);
      return { ids, counts: pageCounts };
    });
    counts.conversions += page.counts.conversions;
    counts.removed += page.counts.removed;
    counts.attributed.click_token += page.counts.attributed.click_token;
    counts.attributed.utm_link += page.counts.attributed.utm_link;
    counts.attributed.member_time += page.counts.attributed.member_time;
    if (page.ids.length < ATTRIBUTION_PAGE) break;
    after = page.ids.at(-1) ?? null;
  }
  // A stored answer whose activity is no longer a conversion in scope.
  if (input.member_id === undefined && input.since === undefined) {
    counts.removed += await inPage(async (tx) => {
      const stale = await tx.execute(sql`delete from conversion_attributions ca
        where not exists (select 1 from activity_events a join identities i on i.id = a.identity_id
          where a.id = ca.activity_event_id and ${conversionSql()})`);
      return stale.rowCount ?? 0;
    });
  }
  const attributed =
    counts.attributed.click_token + counts.attributed.utm_link + counts.attributed.member_time;
  return {
    conversions: counts.conversions,
    attributed: counts.attributed,
    unattributed: counts.conversions - attributed,
    removed: counts.removed,
    modelVersion: ATTRIBUTION_MODEL_VERSION,
    dryRun,
  };
}

async function eventActivityFilter(tx: TenantTx, eventId: string | undefined): Promise<SQL> {
  if (eventId === undefined) return sql``;
  const rows = await tx.execute<{ connection_id: string; thread_ref: string }>(
    sql`select connection_id, thread_ref from community_events where id = ${eventId}::uuid`,
  );
  const event = rows.rows[0];
  if (event === undefined)
    throw new RequestRefusedError('NOT_FOUND', `No community event ${eventId} in this workspace.`);
  return sql`and ${conversionSql(EVENT_CONVERSION_TYPES)}
    and a.connection_id = ${event.connection_id}::uuid and a.thread_ref = ${event.thread_ref}`;
}

const GROUP_KEY: Record<AttributionGroup, SQL> = {
  channel: sql`l.channel`,
  source: sql`l.source`,
  campaign: sql`l.campaign`,
  content: sql`l.content`,
  link: sql`l.id::text`,
};

/**
 * The period a report and its list of conversions share. Signup Sources supplies
 * the first UTC midnight. Like the rolling default, the period runs through now.
 * An event's history has no implicit end.
 */
function attributionPeriod(cutoff: string | null, eventId: string | undefined, now: Date) {
  if (cutoff === null) return (_time: SQL) => sql``;
  const since = sql`${cutoff}::timestamptz`;
  if (eventId !== undefined) return (time: SQL) => sql`and ${time} >= ${since}`;
  const window = activityWindow({ since }, sql`${now.toISOString()}::timestamptz`);
  return (time: SQL) => sql`and ${window.includes(time)}`;
}

/**
 * Conversions by channel, source, campaign, item or link, each with its basis
 * breakdown, and one row for the conversions no link explains. Clicks beside
 * them exclude bots, previews and scanners. Your team is left out of both
 * unless `team` (ADR 0036). The breakdown always sums to the conversion count.
 *
 * Bounded by time: with no `since` and no event it reads the last
 * {@link ATTRIBUTION_REPORT_DEFAULT_DAYS} days, and says so, because the whole
 * history of a large workspace can reach the statement timeout. Attributed counts
 * walk the stored answers, which are the smaller set; the unattributed count walks
 * the window's activity once. A tenant ingested since the last ANALYZE gets the
 * recovered plans (ADR 0039).
 */
export async function getAttributionReport(
  tx: TenantTx,
  raw: z.input<typeof GetAttributionReportInput>,
  settings: LinkSettings,
): Promise<AttributionReport> {
  requireOn(settings);
  const input = GetAttributionReportInput.parse(raw);
  const by = input.by ?? 'channel';
  const team = input.team === true;
  const ws = await getWorkspaceSettings(tx);
  const community = (memberId: SQL) =>
    team ? sql`true` : sql`not ${isOutsideCommunitySql(ws, memberId)}`;
  const eventFilter = await eventActivityFilter(tx, input.event_id);
  const key = GROUP_KEY[by];
  const now = new Date();
  const since =
    input.since ??
    (input.event_id === undefined
      ? new Date(
          now.getTime() - ATTRIBUTION_REPORT_DEFAULT_DAYS * 24 * 60 * 60 * 1000,
        ).toISOString()
      : undefined);
  const cutoff = since === undefined ? null : parseInstantBound('since', since);
  const inPeriod = attributionPeriod(cutoff, input.event_id, now);
  const types = input.types === 'events_and_forms' ? SIGNUP_TYPES : CONVERSION_TYPES;
  const inWindow = sql`${conversionSql(types)}
      ${input.source ? sql`and ${conversionSource} = ${input.source}` : sql``}
      ${inPeriod(sql`a.occurred_at`)}
      ${eventFilter}
      and ${notErasedIdentitySql(sql`a.identity_id`)}
      and ${community(sql`i.member_id`)}`;
  const linkFilter = sql`${input.event_id === undefined ? sql`true` : sql`l.community_event_id = ${input.event_id}::uuid`}`;
  const cutoffUtc = sql`(${cutoff}::timestamptz at time zone 'UTC')`;
  const recovery = await attributionPlanRecovery(tx);

  const { conversions, clicks } = await withPlanRecovery(tx, recovery && 'joins', async () => {
    // A sweep or rebuild can transfer a conversion between these groups.
    // Both counts need the same statement snapshot to count it once.
    const conversions = await tx.execute<
      {
        key: string | null;
        basis: AttributionBasis | null;
        on_source: string;
        reported: boolean;
        n: number;
      } & ReportedColumns
    >(sql`
        with unlinked as (
          select ${conversionSource} as on_source, ${reportedColumns},
            coalesce(${reportedKnown}, false) as reported, count(*)::int as n
          from activity_events a
          join identities i on i.id = a.identity_id
          left join activity_attributions aa on aa.activity_event_id = a.id and aa.redacted_at is null
          where ${inWindow}
            and not exists (select 1 from conversion_attributions ca
              where ca.activity_event_id = a.id)
          group by 1, 2, 3, 4, 5
        ), listed as (
          select reported_network, reported_source, reported_campaign
          from unlinked where reported
          group by 1, 2, 3
          order by sum(n) desc, 1, 2, 3 limit ${REPORTED_SOURCES_LIMIT}
        )
        select ${key} as key, ca.basis, ${conversionSource} as on_source, false as reported,
          null as reported_network, null as reported_source, null as reported_campaign,
          count(*)::int as n
        from conversion_attributions ca
        join activity_events a on a.workspace_id = ca.workspace_id and a.id = ca.activity_event_id
        join identities i on i.id = a.identity_id
        join tracked_links l on l.id = ca.link_id
        where ${inWindow}
        group by 1, 2, 3
        union all
        select null, null, u.on_source, u.reported, l.reported_network, l.reported_source,
          l.reported_campaign, sum(u.n)::int
        from unlinked u
        left join listed l on u.reported
          and l.reported_network is not distinct from u.reported_network
          and l.reported_source is not distinct from u.reported_source
          and l.reported_campaign is not distinct from u.reported_campaign
        group by 3, 4, 5, 6, 7`);
    // Read both sides of a compaction in the same snapshot. Only daily totals
    // survive for anonymous clicks older than 13 months. A day with only
    // automated traffic retains its bot count but contributes no report group.
    const clicks = await tx.execute<{
      key: string | null;
      clicks: number;
      unique_clicks: number;
      partial_day: boolean;
    }>(sql`
        select key, count(*)::int as clicks,
          count(*) filter (where visitor_day_hash is null or prev is null
            or clicked_at - prev > interval '30 minutes')::int as unique_clicks, false as partial_day
        from (
          select ${key} as key, c.visitor_day_hash, c.clicked_at,
            ${previousLinkClick} as prev
          from link_clicks c
          join tracked_links l on l.id = c.link_id
          left join identities ci on ci.id = c.identity_id
          where ${countableClick(sql`c`)} and ${linkFilter}
            ${inPeriod(sql`c.clicked_at`)}
            and (c.identity_id is null or ${community(sql`ci.member_id`)})
        ) c group by key
        union all
        select ${key}, sum(d.clicks)::int, sum(d.unique_visitors)::int,
          ${since ? sql`bool_or(d.day::timestamp < ${cutoffUtc})` : sql`false`}
        from link_click_days d join tracked_links l on l.id = d.link_id
        where d.clicks > 0 and ${linkFilter}
          ${since ? sql`and d.day >= ${cutoffUtc}::date` : sql``}
        group by 1`);
    return { conversions, clicks };
  });

  const rows = new Map<string, AttributionReportRow>();
  const row = (k: string | null): AttributionReportRow => {
    const id = JSON.stringify(k);
    let r = rows.get(id);
    if (!r) {
      r = {
        attributed: true,
        key: k,
        label: k,
        clicks: 0,
        uniqueClicks: 0,
        conversions: { click_token: 0, utm_link: 0, member_time: 0 },
        sources: [],
        unattributed: 0,
      };
      rows.set(id, r);
    }
    return r;
  };
  const unattributedRow: AttributionReportRow = {
    attributed: false,
    key: null,
    label: null,
    clicks: 0,
    uniqueClicks: 0,
    conversions: { click_token: 0, utm_link: 0, member_time: 0 },
    sources: [],
    unattributed: 0,
  };
  for (const c of clicks.rows) {
    if (c.partial_day)
      throw new RequestRefusedError(
        'USAGE',
        'The UTC day containing since has compacted anonymous clicks. Only the daily total is available.',
        'Set since to UTC midnight at the start of that day to include it, or the next day to exclude it.',
      );
    const r = row(c.key);
    r.clicks += c.clicks;
    r.uniqueClicks += c.unique_clicks;
  }
  const totals = {
    conversions: 0,
    click_token: 0,
    utm_link: 0,
    member_time: 0,
    unattributed: 0,
    reported: 0,
  };
  const addSource = (list: ConversionSources, source: string, n: number) => {
    const held = list.find((s) => s.source === source);
    if (held) held.conversions += n;
    else list.push({ source, conversions: n });
  };
  const reportedRows = new Map<string, ReportedSourceRow>();
  for (const c of conversions.rows) {
    totals.conversions += c.n;
    if (c.basis !== null) {
      const r = row(c.key);
      r.conversions[c.basis] += c.n;
      totals[c.basis] += c.n;
      addSource(r.sources, c.on_source, c.n);
      continue;
    }
    totals.unattributed += c.n;
    unattributedRow.unattributed += c.n;
    addSource(unattributedRow.sources, c.on_source, c.n);
    if (c.reported) totals.reported += c.n;
    // Null on the sources past the list's limit, which only the total counts.
    const reported = reportedOf(c);
    if (!reported) continue;
    const id = JSON.stringify([reported.adNetwork, reported.source, reported.campaign]);
    const held = reportedRows.get(id) ?? { ...reported, conversions: 0, sources: [] };
    held.conversions += c.n;
    addSource(held.sources, c.on_source, c.n);
    reportedRows.set(id, held);
  }
  const reported = [...reportedRows.entries()]
    .sort(([a, x], [b, y]) => y.conversions - x.conversions || (a < b ? -1 : 1))
    .map(([, r]) => r);
  for (const r of [...rows.values(), unattributedRow, ...reported])
    r.sources.sort((a, b) => b.conversions - a.conversions || a.source.localeCompare(b.source));
  if (by === 'link') {
    const ids = [...rows.values()].flatMap((r) => (r.key === null ? [] : [r.key]));
    const links = ids.length
      ? await tx.execute<{
          id: string;
          host: string;
          slug: string;
          channel: string;
          source: string;
          campaign: string | null;
          content: string | null;
        }>(sql`
          select id, host, slug, channel, source, campaign, content from tracked_links where id = any(${sql.param(ids)}::uuid[])`)
      : { rows: [] };
    const byId = new Map(links.rows.map((l) => [l.id, l]));
    for (const r of rows.values()) {
      const l = r.key === null ? undefined : byId.get(r.key);
      if (!l) continue;
      r.label = linkBase(settings, l.host, l.slug);
      r.link = { channel: l.channel, source: l.source, campaign: l.campaign, content: l.content };
    }
  }
  const converted = (r: AttributionReportRow) =>
    r.conversions.click_token + r.conversions.utm_link + r.conversions.member_time;
  const ordered = [...rows.values()].sort(
    (a, b) =>
      converted(b) - converted(a) ||
      b.clicks - a.clicks ||
      String(a.key ?? '').localeCompare(String(b.key ?? '')),
  );
  return {
    by,
    event_id: input.event_id ?? null,
    since: since ?? null,
    team,
    modelVersion: ATTRIBUTION_MODEL_VERSION,
    rows: [...ordered, unattributedRow],
    reported,
    totals,
  };
}

type StoredRow = {
  activity_id: string;
  type: string;
  occurred_at: string;
  member_id: string;
  community_event_id: string | null;
  link_id: string;
  host: string;
  slug: string;
  channel: string;
  source: string;
  campaign: string | null;
  content: string | null;
  basis: AttributionBasis;
  click_id: string | null;
  window_ms: number | null;
  model_version: number;
  resolved_at: string | Date;
};

const storedSelect = sql`
  select a.id as activity_id, a.type, ${instantKey(sql`a.occurred_at`)} as occurred_at, i.member_id,
    (select ce.id from community_events ce where ce.connection_id = a.connection_id and ce.thread_ref = a.thread_ref
      order by ce.starts_at desc limit 1) as community_event_id,
    ca.link_id, l.host, l.slug, l.channel, l.source, l.campaign, l.content,
    ca.basis, ca.click_id, ca.window_ms, ca.model_version, ca.resolved_at
  from conversion_attributions ca
  join activity_events a on a.id = ca.activity_event_id
  join identities i on i.id = a.identity_id
  join tracked_links l on l.id = ca.link_id`;

function storedView(settings: LinkSettings, r: StoredRow): ConversionAttributionView {
  return {
    activityId: r.activity_id,
    type: r.type,
    occurredAt: displayInstantText(r.occurred_at),
    memberId: r.member_id,
    communityEventId: r.community_event_id,
    linkId: r.link_id,
    linkUrl: linkBase(settings, r.host, r.slug),
    channel: r.channel,
    source: r.source,
    campaign: r.campaign,
    content: r.content,
    basis: r.basis,
    exact: r.basis !== 'member_time',
    clickId: r.click_id,
    windowMs: r.window_ms,
    modelVersion: r.model_version,
    resolvedAt: iso(r.resolved_at),
  };
}

/** Attributed conversions, newest (or oldest) first, with the link and the basis of each. */
export async function listConversionAttributions(
  tx: TenantTx,
  raw: z.input<typeof ListConversionAttributionsInput>,
  settings: LinkSettings,
): Promise<ListConversionAttributionsOutput> {
  requireOn(settings);
  const input = ListConversionAttributionsInput.parse(raw);
  const limit = input.limit ?? 50;
  const ws = await getWorkspaceSettings(tx);
  const eventFilter = await eventActivityFilter(tx, input.event_id);
  const order = input.sort ?? 'newest';
  const cursor = input.cursor === undefined ? null : decodeLinkCursor(input.cursor, order);
  const memberId = input.member_id ? await attributionMember(tx, input.member_id) : undefined;
  if (memberId === null) return { conversions: [], nextCursor: null };
  const inPeriod = attributionPeriod(
    input.since ? parseInstantBound('since', input.since) : null,
    input.event_id,
    new Date(),
  );
  const rows = await tx.execute<StoredRow>(sql`${storedSelect}
    where ${notErasedIdentitySql(sql`a.identity_id`)}
      ${input.team === true ? sql`` : sql`and not ${isOutsideCommunitySql(ws, sql`i.member_id`)}`}
      ${memberId ? sql`and i.member_id = ${memberId}::uuid` : sql``}
      ${eventFilter}
      ${input.link_id ? sql`and ca.link_id = ${input.link_id}::uuid` : sql``}
      ${input.basis ? sql`and ca.basis = ${input.basis}` : sql``}
      ${inPeriod(sql`a.occurred_at`)}
      ${
        cursor === null
          ? sql``
          : order === 'newest'
            ? sql`and (a.occurred_at, a.id) < (${cursor[0]}::timestamptz, ${cursor[1]}::uuid)`
            : sql`and (a.occurred_at, a.id) > (${cursor[0]}::timestamptz, ${cursor[1]}::uuid)`
      }
    order by ${order === 'newest' ? sql`a.occurred_at desc, a.id desc` : sql`a.occurred_at, a.id`}
    limit ${limit + 1}`);
  const page = rows.rows.slice(0, limit);
  const last = page.at(-1);
  return {
    conversions: page.map((r) => storedView(settings, r)),
    nextCursor:
      rows.rows.length > limit && last
        ? encodeLinkCursor(last.occurred_at, last.activity_id, order)
        : null,
  };
}

/**
 * Why one activity is, or is not, attributed: what its source reported, the
 * stored answer, and each basis in precedence order as the resolver would
 * decide it now. A stored answer that differs from today's means the graph
 * moved since it was resolved; the next sweep or a rebuild settles it.
 */
export async function explainAttribution(
  tx: TenantTx,
  input: ExplainAttributionInput,
  settings: LinkSettings,
): Promise<ExplainAttributionOutput> {
  requireOn(settings);
  const rows = await tx.execute<{
    id: string;
    type: string;
    occurred_at: string;
    member_id: string;
    community_event_id: string | null;
  }>(sql`
    select a.id, a.type, ${instantKey(sql`a.occurred_at`)} as occurred_at, i.member_id,
      (select ce.id from community_events ce where ce.connection_id = a.connection_id and ce.thread_ref = a.thread_ref
        order by ce.starts_at desc limit 1) as community_event_id
    from activity_events a join identities i on i.id = a.identity_id
    where a.id = ${input.id}::uuid and ${notErasedIdentitySql(sql`a.identity_id`)}`);
  const activity = rows.rows[0];
  if (!activity)
    throw new RequestRefusedError('NOT_FOUND', `No activity ${input.id} in this workspace.`);
  const [conversion] = await loadConversions(tx, [activity.id]);
  const [resolution] = conversion ? await resolve(tx, [conversion], { explain: true }) : [];
  const stored = await tx.execute<StoredRow>(
    sql`${storedSelect} where ca.activity_event_id = ${activity.id}::uuid`,
  );
  const reportedRows = await tx.execute<{
    utm_source: string | null;
    utm_medium: string | null;
    utm_campaign: string | null;
    utm_content: string | null;
    utm_term: string | null;
    click_token: string | null;
    referrer_host: string | null;
    ad_network: string | null;
  }>(sql`select utm_source, utm_medium, utm_campaign, utm_content, utm_term, click_token,
      referrer_host, ad_network from activity_attributions
    where activity_event_id = ${activity.id}::uuid and redacted_at is null`);
  const reported = reportedRows.rows[0];
  return {
    activityId: activity.id,
    type: activity.type,
    occurredAt: displayInstantText(activity.occurred_at),
    memberId: activity.member_id,
    conversion: conversion !== undefined,
    communityEventId: activity.community_event_id,
    reported: reported
      ? {
          utmSource: reported.utm_source,
          utmMedium: reported.utm_medium,
          utmCampaign: reported.utm_campaign,
          utmContent: reported.utm_content,
          utmTerm: reported.utm_term,
          clickToken: reported.click_token !== null,
          referrerHost: reported.referrer_host,
          // Written only from the closed vocabulary (`AdNetwork`).
          adNetwork: reported.ad_network as AdNetwork | null,
        }
      : null,
    stored: stored.rows[0] ? storedView(settings, stored.rows[0]) : null,
    steps: resolution?.steps ?? [],
    modelVersion: ATTRIBUTION_MODEL_VERSION,
  };
}
