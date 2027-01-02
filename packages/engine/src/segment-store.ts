import {
  type Actor,
  checkExpected,
  type Expected,
  legacyToFilter,
  parseSegmentFilter,
  publicSegmentDefinition,
  type SegmentFilter,
  SegmentFilterError,
} from '@ocmgr/core';
import { anyEstimateDisproved, lockSegmentRows, schema, type TenantTx } from '@ocmgr/db';
import { eq, inArray, isNull, sql } from 'drizzle-orm';
import { auditDecision } from './decision-audit.js';
import { RequestRefusedError, SegmentNotFoundError, SegmentStatusError } from './errors.js';
import { requireSegmentDefinitionWrite } from './ingest-transaction.js';
import { actorColumns, iso, UUID } from './label-helpers.js';
import { clampLimit, decodeCursor, encodeCursor, likeEscape } from './query-helpers.js';
import type { SegmentDefinition } from './segment-filter.js';
import { segmentPredicate, validateSegmentDefinition } from './segment-filter.js';
import {
  expectedFilterReferences,
  filterReferences,
  pinLegacyFilterReferences,
} from './segment-filter-references.js';
import {
  deferredEvaluation,
  isBrokenFilterAt,
  segmentMoveSql,
  weekBefore,
} from './segment-membership.js';
import { addSegmentOwners, type SegmentOwner } from './segment-owner.js';
import {
  readSegmentDetails,
  type SegmentDetailRow,
  type SegmentReadDetails,
  withSegmentReadDetails,
} from './segment-read-details.js';
import { type SegmentRefreshState, segmentRefreshState } from './segment-refresh-state.js';
import { compileAutomaticStatuses } from './segment-statuses.js';
import {
  getWorkspaceSettings,
  isOutsideCommunitySetSql,
  notInStaffSetsSql,
  staffSetCtes,
} from './team-state.js';

const { segmentMembers, segmentMemberships, segments } = schema;

// ---------------------------------------------------------------------------
// Segments
// ---------------------------------------------------------------------------

/** The four tones a status may take: the theme's own (ADR 0036, decision 6). */
export const SEGMENT_STATUS_TONES = ['accent', 'healthy', 'danger', 'muted'] as const;
export type SegmentStatusTone = (typeof SEGMENT_STATUS_TONES)[number];

export const MAX_SEGMENT_STATUSES = 8;

/** One status in a segment's vocabulary: the key a write names, the words, the colour. */
export interface SegmentStatusDef {
  key: string;
  label: string;
  tone: SegmentStatusTone;
  filter?: Record<string, unknown> | undefined;
}

const STATUS_KEY = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/**
 * A status vocabulary, checked on its way into `segments.statuses`.
 *
 * Small and closed on purpose: at most eight, keys a machine can match
 * (`contacted`, `needs-follow-up`), a label a person reads, and a tone that is
 * one of the theme's four so the chip's colour means what the rest of the
 * product means by it. Keys are unique; the order is kept, because it is the
 * order the menu offers them in.
 */
export function parseSegmentStatuses(raw: unknown): SegmentStatusDef[] {
  if (!Array.isArray(raw)) throw new SegmentStatusError('statuses must be a list');
  if (raw.length > MAX_SEGMENT_STATUSES) {
    throw new SegmentStatusError(
      `a segment has at most ${MAX_SEGMENT_STATUSES} statuses; this vocabulary has ${raw.length}`,
    );
  }
  const seen = new Set<string>();
  return raw.map((entry, n) => {
    const e = (entry ?? {}) as Record<string, unknown>;
    const key = typeof e.key === 'string' ? e.key.trim() : '';
    const label = typeof e.label === 'string' ? e.label.trim() : '';
    const tone = e.tone;
    if (!STATUS_KEY.test(key)) {
      throw new SegmentStatusError(
        `statuses[${n}].key: "${key}" is not a key — lower case letters, digits, - and _, starting with a letter or digit, at most 32`,
      );
    }
    if (seen.has(key)) throw new SegmentStatusError(`statuses[${n}].key: "${key}" appears twice`);
    seen.add(key);
    if (label === '' || label.length > 40) {
      throw new SegmentStatusError(`statuses[${n}].label: a label is 1 to 40 characters`);
    }
    if (!(SEGMENT_STATUS_TONES as readonly unknown[]).includes(tone)) {
      throw new SegmentStatusError(
        `statuses[${n}].tone: "${String(tone)}" is not one of ${SEGMENT_STATUS_TONES.join(', ')}`,
      );
    }
    for (const k of Object.keys(e)) {
      if (k !== 'key' && k !== 'label' && k !== 'tone' && k !== 'filter') {
        throw new SegmentStatusError(
          `statuses[${n}].${k}: a status has a key, a label, a tone and an optional filter for automatic assignment`,
        );
      }
    }
    let filter: ReturnType<typeof parseSegmentFilter> | undefined;
    try {
      filter = e.filter === undefined ? undefined : parseSegmentFilter(e.filter);
    } catch (error) {
      throw new SegmentStatusError(
        `statuses[${n}].filter: ${error instanceof Error ? error.message : 'invalid filter'}`,
      );
    }
    return {
      key,
      label,
      tone: tone as SegmentStatusTone,
      ...(filter === undefined ? {} : { filter: filter as unknown as Record<string, unknown> }),
    };
  });
}

export interface SegmentView {
  brokenReason?: string;
  filterEquivalent?: SegmentFilter;
  owner: SegmentOwner | null;
  refresh: SegmentRefreshState;
  referenceLabels: Record<string, string>;
  pinned: boolean;
  automatic_statuses: number;
  id: string;
  name: string;
  description?: string;
  entityType: string;
  definition: SegmentDefinition;
  /** The segment's status vocabulary; empty when it has none (the default). */
  statuses: SegmentStatusDef[];
  /** Members added explicitly. */
  explicitCount: number;
  createdAt: string;
}

/**
 * The four numbers a person reads a segment *list* for.
 *
 * They come off `segment_memberships` and `segments.evaluated_at` — the
 * materialised membership, not a re-run of anybody's filter — so
 * a page of two hundred segments costs one grouped scan rather than two hundred
 * queries over the whole community. `segmentStatus` reports the same four for
 * one segment, out of the same table, which is why a row and the segment it
 * opens cannot disagree.
 *
 * `evaluatedAt` absent means pending or broken, even when incremental hooks
 * have already populated memberships. `refresh` reports durable walk progress.
 */
export interface SegmentCounts extends SegmentReadDetails {
  teamExcluded: number;
  memberCount: number;
  /**
   * Present, and `true`, when the saved filter no longer compiles (a chain of
   * segments past the expansion bound, a name that resolves nowhere): its
   * membership is not being kept and the hourly sweep has stopped asking until
   * the filter is found to compile again (a save of it or of what it names, a
   * hook, or `segments refresh`). `segments refresh` names what is wrong.
   */
  broken?: true;
  evaluatedAt?: string;
  enteredLast7d: number;
  leftLast7d: number;
}

export interface SegmentListEntry extends SegmentView, SegmentCounts {}

export interface SegmentRow {
  brokenReason?: string;
  created_by: Actor | null;
  owner?: SegmentOwner | null;
  referenceLabels?: Record<string, string>;
  pinned: boolean;
  [column: string]: unknown;
  id: string;
  name: string;
  description: string | null;
  entity_type: string;
  definition: SegmentDefinition;
  explicit_count: number;
  statuses: SegmentStatusDef[] | null;
  created_at: Date | string;
  /** Evaluation metadata is shared by get/status/list; counts are list-only. */
  evaluated_at?: Date | string | null;
  refresh_queued_at?: Date | string | null;
  refresh_pages_done?: number;
  member_count?: number;
  team_excluded?: number;
  entered_7d?: number;
  left_7d?: number;
}

export function segmentView(row: SegmentRow): SegmentView {
  const legacy = legacyToFilter(row.definition);
  return {
    ...(legacy
      ? {
          filterEquivalent: row.definition.filter
            ? { all: [legacy, row.definition.filter] }
            : legacy,
        }
      : {}),
    ...(row.brokenReason ? { brokenReason: row.brokenReason } : {}),
    owner: row.owner ?? null,
    refresh: segmentRefreshState(row),
    referenceLabels: row.referenceLabels ?? {},
    id: row.id,
    name: row.name,
    ...(row.description !== null ? { description: row.description } : {}),
    entityType: row.entity_type,
    definition: row.definition ?? {},
    statuses: row.statuses ?? [],
    automatic_statuses: (row.statuses ?? []).filter((s) => s.filter !== undefined).length,
    pinned: row.pinned,
    explicitCount: row.explicit_count,
    createdAt: iso(row.created_at),
  };
}

async function describeBrokenSegment(tx: TenantTx, row: SegmentRow): Promise<void> {
  if (!isBrokenFilterAt(row.evaluated_at)) return;
  try {
    await validateSegmentDefinition(tx, row.definition, { id: row.id, name: row.name });
    // Shape/cycle validation does not resolve tags or custom fields; compile them too.
    await segmentPredicate(tx, row.definition);
    await compileAutomaticStatuses(tx, row.statuses ?? []);
  } catch (error) {
    if (!(error instanceof SegmentFilterError)) throw error;
    row.brokenReason = error.message;
  }
}

export async function findSegmentRow(
  tx: TenantTx,
  segment: string,
): Promise<SegmentRow | undefined> {
  const settings = await getWorkspaceSettings(tx);
  /*
   * A uuid-shaped string is an id first and a name second, as `findTagRow`
   * reads one. Imports may use another system's ids as names. Trying only the
   * id would miss those names and attempt a duplicate insert on the next page,
   * which the name index would refuse as CONFLICT.
   */
  const byId = UUID.test(segment);
  const match = byId
    ? sql`(s.id = ${segment}::uuid or lower(s.name) = lower(${segment}::text))`
    : sql`lower(s.name) = lower(${segment}::text)`;
  const [row] = (
    await tx.execute<SegmentRow>(sql`
      select s.id, s.name, s.description, s.entity_type, s.definition, s.statuses, s.pinned, s.created_by, s.created_at, s.evaluated_at, s.refresh_queued_at, s.refresh_pages_done,
             (select count(*)::int from ${segmentMembers} sm where sm.segment_id = s.id and not ${isOutsideCommunitySetSql(settings, sql`sm.member_id`)}) as explicit_count
      from ${segments} s
      where ${match} and s.deleted_at is null
      ${byId ? sql`order by (s.id = ${segment}::uuid) desc` : sql``}
      limit 1
    `)
  ).rows;
  if (!row) return row;
  await addSegmentOwners(tx, [row]);
  await describeBrokenSegment(tx, row);
  const referenceLabels: Record<string, string> = {};
  const resolve = filterReferences(tx, 'legacy', referenceLabels);
  return {
    ...row,
    definition: await resolve(row.definition),
    statuses: await resolve(row.statuses),
    referenceLabels,
  };
}

export interface ListSegmentsResult {
  segments: SegmentListEntry[];
  total: number;
  limit: number;
  nextCursor?: string;
}

/**
 * The workspace's segments, with their membership already counted.
 *
 * Page-scoped aggregates over `segment_memberships` answer the whole page
 * in one statement, avoiding a separate `GET /v1/segments/{id}` per row to
 * fill the table's count columns. The numbers match `segmentStatus` because
 * they come from the same table.
 */
interface ListSegmentsOptions {
  query?: string;
  limit?: number;
  cursor?: string;
  now?: Date;
  pinned?: boolean;
  /** Compatibility reads omit detailed history and usage and must not pay for them. */
  details?: boolean;
}

type SegmentPageWithoutDetails = Omit<ListSegmentsResult, 'segments'> & {
  segments: Omit<SegmentListEntry, keyof SegmentReadDetails>[];
};

export function listSegments(
  tx: TenantTx,
  options: ListSegmentsOptions & { details: false },
): Promise<SegmentPageWithoutDetails>;
export function listSegments(
  tx: TenantTx,
  options?: ListSegmentsOptions & { details?: true },
): Promise<ListSegmentsResult>;
export async function listSegments(
  tx: TenantTx,
  options: ListSegmentsOptions = {},
): Promise<SegmentPageWithoutDetails> {
  const limit = clampLimit(options.limit);
  const offset = decodeCursor(options.cursor);
  const since = weekBefore(options.now);
  const settings = await getWorkspaceSettings(tx);
  const community = notInStaffSetsSql(settings, sql`m.member_id`);
  // Written as a negation so it stays a hashed subplan: a bare IN in a WHERE becomes a
  // semi-join, which on unseen statistics rescans `staff` for every membership.
  const staffMember = sql`not (m.member_id not in (select member_id from staff))`;
  const parts = [sql`s.deleted_at is null`];
  if (options.pinned !== undefined) parts.push(sql`s.pinned = ${options.pinned}`);
  const q = options.query?.trim();
  if (q !== undefined && q !== '') parts.push(sql`s.name ilike ${`%${likeEscape(q)}%`}`);
  const where = sql.join(parts, sql` and `);
  const [count] = (
    await tx.execute<{ n: number }>(
      sql`select count(*)::int as n from ${segments} s where ${where}`,
    )
  ).rows;
  // A current tenant can have most membership rows in one segment: scalar
  // subqueries then price (and repeat) whole-relation scans for every page row.
  // Group page-scoped sets once. Underestimated tenants instead choose poor
  // range indexes for the ANY-array shape, so retain indexed scalar probes
  // only after disproving one of the membership relation estimates (ADR 0039).
  const scalarCounts = await anyEstimateDisproved(tx, [
    { select: sql`select workspace_id from ${segmentMembers}`, label: 'segment_list_explicit' },
    {
      select: sql`select workspace_id from ${segmentMemberships}`,
      label: 'segment_list_memberships',
    },
  ]);
  const fields = sql`s.id, s.workspace_id, s.name, s.description, s.entity_type, s.definition, s.statuses,
    s.pinned, s.created_by, s.created_at, s.evaluated_at, s.refresh_queued_at, s.refresh_pages_done`;
  // Four counters use the same staff set. Build it once from tag/email IDs;
  // scanning members first adds avoidable work to selective, no-team pages.
  const query = scalarCounts
    ? sql`
      select s.id, s.workspace_id, s.name, s.description, s.entity_type, s.definition, s.statuses, s.pinned, s.created_by, s.created_at,
             s.evaluated_at, s.refresh_queued_at, s.refresh_pages_done,
             (select count(*)::int from ${segmentMembers} sm where sm.segment_id = s.id and ${notInStaffSetsSql(settings, sql`sm.member_id`)}) as explicit_count,
             (select count(*)::int from ${segmentMemberships} m
               where m.segment_id = s.id and ${community} and m.left_at is null) as member_count,
             (select count(*)::int from ${segmentMemberships} m
               where m.segment_id = s.id and ${staffMember} and m.left_at is null) as team_excluded,
             (select count(*)::int from ${segmentMemberships} m
               where m.segment_id = s.id and ${community} and m.entered_at >= ${since}::timestamptz
                 and ${segmentMoveSql.entered('m', sql`p.segment_id = s.id`, since)}) as entered_7d,
             (select count(*)::int from ${segmentMemberships} m
               where m.segment_id = s.id and ${community} and m.left_at >= ${since}::timestamptz
                 and ${segmentMoveSql.left('m')}) as left_7d
      from ${segments} s
      where ${where}
      order by lower(s.name), s.id
      limit ${limit} offset ${offset}
    `
    : sql`
    with picked as materialized (
      select ${fields} from ${segments} s where ${where}
      order by lower(s.name), s.id limit ${limit} offset ${offset}
    ), explicit_counts as materialized (
      select sm.segment_id, count(*)::int as explicit_count
      from ${segmentMembers} sm
      where sm.segment_id = any(array(select id from picked))
        and ${notInStaffSetsSql(settings, sql`sm.member_id`)}
      group by sm.segment_id
    ), membership_counts as materialized (
      -- Read the selected memberships once for all four counters. Separate
      -- open/entered/left aggregates repeat the same broad community rows.
      select m.segment_id,
        count(*) filter (where m.left_at is null and ${community})::int as member_count,
        count(*) filter (where m.left_at is null and ${staffMember})::int as team_excluded,
        count(*) filter (where ${community} and m.entered_at >= ${since}::timestamptz
          and ${segmentMoveSql.entered('m', sql`p.segment_id = any(array(select id from picked))`, since)})::int as entered_7d,
        count(*) filter (where ${community} and m.left_at >= ${since}::timestamptz
          and ${segmentMoveSql.left('m')})::int as left_7d
      from ${segmentMemberships} m
      where m.segment_id = any(array(select id from picked))
        and (m.left_at is null or m.entered_at >= ${since}::timestamptz
          or m.left_at >= ${since}::timestamptz)
      group by m.segment_id
    )
    select ${fields}, coalesce(e.explicit_count, 0) as explicit_count,
      coalesce(o.member_count, 0) as member_count, coalesce(o.team_excluded, 0) as team_excluded, coalesce(o.entered_7d, 0) as entered_7d,
      coalesce(o.left_7d, 0) as left_7d
    from picked s
    left join explicit_counts e on e.segment_id = s.id
    left join membership_counts o on o.segment_id = s.id
    order by lower(s.name), s.id
  `;
  const rows = (
    await tx.execute<SegmentRow & SegmentDetailRow>(
      options.details === false
        ? sql`with ${staffSetCtes(settings)}
            select * from (${query}) page order by lower(page.name), page.id`
        : withSegmentReadDetails(query, settings, scalarCounts),
    )
  ).rows;
  await addSegmentOwners(tx, rows);
  const render = filterReferences(tx, 'legacy');
  for (const row of rows) {
    await describeBrokenSegment(tx, row);
    row.referenceLabels = {};
    row.definition = await render(row.definition, '', row.referenceLabels);
    row.statuses = await render(row.statuses, '', row.referenceLabels);
  }
  const total = count?.n ?? 0;
  const result: SegmentPageWithoutDetails = {
    segments: rows.map((row) => {
      const view = segmentView(row);
      const detail =
        options.details === false
          ? {}
          : readSegmentDetails({ ...view, memberCount: row.member_count ?? 0 }, row);
      return {
        ...view,
        ...detail,
        teamExcluded: row.team_excluded ?? 0,
        memberCount: row.member_count ?? 0,
        ...(isBrokenFilterAt(row.evaluated_at) ? { broken: true as const } : {}),
        ...(row.evaluated_at != null &&
        row.refresh_queued_at == null &&
        !isBrokenFilterAt(row.evaluated_at)
          ? { evaluatedAt: iso(row.evaluated_at) }
          : {}),
        enteredLast7d: row.entered_7d ?? 0,
        leftLast7d: row.left_7d ?? 0,
      };
    }),
    total,
    limit,
  };
  if (offset + rows.length < total && rows.length > 0) {
    result.nextCursor = encodeCursor(offset + rows.length);
  }
  return result;
}

export async function getSegment(tx: TenantTx, segment: string): Promise<SegmentView> {
  const row = await findSegmentRow(tx, segment);
  if (row === undefined) throw new SegmentNotFoundError(segment);
  return segmentView(row);
}

/**
 * JSON with every object's keys in one order, for comparing two definitions.
 *
 * `JSON.stringify` writes keys in insertion order, so `{field, op, value}` and
 * `{op, field, value}` — the same condition, selecting the same people —
 * compare unequal. A builder that rebuilds the definition from a form does
 * exactly that, and the cost of the false positive is not cosmetic:
 * `definition_version` is bumped and the whole community re-materialised for a
 * change that is not one.
 *
 * **Array order is preserved**, deliberately: `{all: [a, b]}` and `{all: [b, a]}`
 * do select the same people, but the order is what the builder renders and what
 * a person reads back, and re-ordering it under them is a change.
 */
export function canonicalJson(value: unknown): string {
  const canonical = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(canonical);
    if (typeof node !== 'object' || node === null) return node;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(node as Record<string, unknown>).sort()) {
      const child = (node as Record<string, unknown>)[key];
      // `{a: undefined}` is not a key over the wire and must not be one here.
      if (child === undefined) continue;
      out[key] = canonical(child);
    }
    return out;
  };
  return JSON.stringify(canonical(value));
}

export interface CreateSegmentInput {
  name: string;
  description?: string;
  entityType?: string;
  definition?: SegmentDefinition;
  /** A status vocabulary. None by default: statuses are opt-in per segment. */
  statuses?: readonly SegmentStatusDef[];
  actor?: Actor;
}

/** Create a segment, or return the one that already has the name. */
export async function storeSegment(
  tx: TenantTx,
  input: CreateSegmentInput,
  mode: 'exclusive' | 'held' = 'exclusive',
): Promise<{ id: string; existing?: SegmentView }> {
  const name = input.name.trim();
  if (UUID.test(name)) throw new RequestRefusedError('USAGE', 'a segment name cannot be a UUID');
  // `USAGE`, as a blank tag name is: the schemas accept "  ", and a bare
  // `TypeError` would answer it INTERNAL — "a bug in ocmgr".
  if (name.length === 0) throw new RequestRefusedError('USAGE', 'a segment needs a name');
  await lockSegmentRows(tx, mode);
  const existing = await findSegmentRow(tx, name);
  if (existing !== undefined) return { id: existing.id, existing: segmentView(existing) };
  // Creation changes the workspace's filter namespace. Its before/after
  // referrer validation needs a stable definition set, and inserting names in
  // page order would otherwise invert unique-index locks across shared pages.
  await requireSegmentDefinitionWrite(tx);
  /*
   * The filter parses, and cannot reach back to this segment (ADR 0025).
   * Before the row is written, because `segments.definition` is jsonb and a
   * definition that only fails when somebody opens the segment is a segment
   * that is broken for everybody but the person who saved it.
   */
  await validateSegmentDefinition(tx, input.definition, { name });
  const parsedStatuses =
    input.statuses === undefined ? undefined : parseSegmentStatuses(input.statuses);
  await validateStatusFilters(tx, parsedStatuses, { name });
  const resolve = filterReferences(tx, 'save');
  const definition = await resolve(input.definition ?? {}, 'definition');
  const statuses = await resolve(parsedStatuses, 'statuses');
  // A filter elsewhere may already name this segment, before it exists.
  const before = await uncompilableReferrers(tx);
  const [row] = await tx
    .insert(segments)
    .values({
      name,
      description: input.description ?? null,
      ...(statuses !== undefined ? { statuses } : {}),
      ...(input.entityType !== undefined ? { entityType: input.entityType } : {}),
      definition: definition as Record<string, unknown>,
      ...actorColumns(input.actor),
      createdBy: input.actor ?? { type: 'system' },
    })
    .onConflictDoNothing()
    .returning({ id: segments.id });
  if (row === undefined) {
    const raced = await findSegmentRow(tx, name);
    if (raced) return { id: raced.id, existing: segmentView(raced) };
    throw new RequestRefusedError('CONFLICT', 'An archived segment already holds this name.');
  }
  await refuseNewlyUncompilable(tx, before, row.id);
  await auditDecision(
    tx,
    'segment.created',
    { segmentId: row.id, name },
    input.actor !== undefined ? { actor: input.actor } : {},
  );
  return { id: row.id };
}

export async function storeSegmentUpdate(
  tx: TenantTx,
  input: {
    expected?: Expected | undefined;
    segment: string;
    name?: string;
    description?: string;
    definition?: SegmentDefinition;
    /** Replaces the vocabulary whole; `[]` clears it. Statuses already set are kept. */
    statuses?: readonly SegmentStatusDef[];
    appendStatus?: SegmentStatusDef;
    pinned?: boolean;
    actor?: Actor;
  },
): Promise<{ id: string; changedDefinition: boolean }> {
  // Apply `storeSegment`'s blank-name rule to renames too.
  if (input.name !== undefined && UUID.test(input.name.trim()))
    throw new RequestRefusedError('USAGE', 'a segment name cannot be a UUID');
  if (input.name !== undefined && input.name.trim().length === 0) {
    throw new RequestRefusedError('USAGE', 'a segment needs a name');
  }
  await lockSegmentRows(tx);
  const row = await findSegmentRow(tx, input.segment);
  if (row === undefined) throw new SegmentNotFoundError(input.segment);
  if (input.expected) {
    const definition = publicSegmentDefinition(row.definition);
    checkExpected(
      await expectedFilterReferences(tx, input.expected),
      {
        ...row,
        definition,
        filter: definition.filter,
        statuses: row.statuses ?? [],
      },
      ['definition.tags'],
      (key, v) => (key === 'name' && typeof v === 'string' ? v.trim() : v),
    );
  }
  if (input.pinned === true && !row.pinned) {
    const pins = await listSegments(tx, { pinned: true, limit: 6 });
    if (pins.total >= 6) throw new SegmentStatusError('Home allows at most six pinned segments');
  }
  /*
   * The definition the segment will have, under the name it will have: the
   * stored one when only the name moves. `contact.segments` resolves names when
   * it compiles, so a rename alone can close a cycle — a segment whose filter
   * names "Churned", while no segment is called that, renamed to "Churned" — and
   * a cycle saved is not one segment refused but every evaluation in the
   * workspace thrown, because `liveSegments` compiles them all on every hook.
   */
  const renamed = input.name !== undefined && input.name.trim() !== row.name;
  if (renamed) await pinLegacyFilterReferences(tx);
  await validateSegmentDefinition(tx, input.definition ?? (renamed ? row.definition : undefined), {
    id: row.id,
    name: input.name?.trim() ?? row.name,
  });
  /*
   * A changed definition bumps `definition_version` and nulls `evaluated_at`.
   *
   * The version is what a membership row's `entered_reason` names, so "why is
   * this person in here?" still has an answer after the filter is rewritten.
   * Nulling `evaluated_at` is how the segment asks to be re-materialised: the
   * mark commits with the new definition, so `segment.refresh` — enqueued by
   * whoever holds a queue handle, or found by the hourly sweep an hour later —
   * cannot be lost by a process that died between the two. Comparing the JSON
   * rather than trusting the caller is deliberate: a surface that PUTs the
   * whole segment on every keystroke would otherwise re-materialise the
   * community for a renamed segment.
   */
  const currentDefinition = await filterReferences(tx, 'legacy')(row.definition ?? {});
  const definition =
    input.definition === undefined
      ? currentDefinition
      : await filterReferences(tx, 'save')(input.definition, 'definition');
  const changedDefinition = canonicalJson(definition) !== canonicalJson(currentDefinition);
  if (input.appendStatus !== undefined && input.statuses !== undefined)
    throw new SegmentStatusError('Use statuses or append_status, not both.');
  const suppliedStatuses =
    input.appendStatus === undefined
      ? input.statuses
      : [...(row.statuses ?? []), input.appendStatus];
  const parsedStatuses =
    suppliedStatuses === undefined ? undefined : parseSegmentStatuses(suppliedStatuses);
  await validateStatusFilters(tx, parsedStatuses ?? row.statuses ?? [], {
    id: row.id,
    name: input.name?.trim() ?? row.name,
  });
  const currentStatuses = await filterReferences(tx, 'legacy')(row.statuses ?? []);
  const statuses =
    parsedStatuses === undefined
      ? currentStatuses
      : await filterReferences(tx, 'save')(parsedStatuses, 'statuses');
  const changedStatuses = canonicalJson(statuses) !== canonicalJson(currentStatuses);
  // What another segment's `contact.segments` sees of this one: its name and
  // its definition. Its statuses are compiled for itself only.
  const before = renamed || changedDefinition ? await uncompilableReferrers(tx) : undefined;

  await tx
    .update(segments)
    .set({
      ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
      ...(statuses !== undefined ? { statuses } : {}),
      ...(input.name !== undefined ? { name: input.name.trim() } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      definition: definition as Record<string, unknown>,
      ...(changedDefinition ? { definitionVersion: sql`${segments.definitionVersion} + 1` } : {}),
      ...(changedDefinition || changedStatuses
        ? {
            evaluatedAt: changedDefinition ? null : deferredEvaluation,
            refreshCursor: null,
            refreshPagesDone: 0,
            refreshQueuedAt: sql`now()`,
          }
        : {}),
      updatedAt: new Date(),
    })
    .where(eq(segments.id, row.id));
  if (before !== undefined) await refuseNewlyUncompilable(tx, before, row.id);
  if (changedDefinition) await invalidateSegmentReferrers(tx, row.id);
  await auditDecision(
    tx,
    'segment.updated',
    { segmentId: row.id, name: input.name?.trim() ?? row.name },
    input.actor !== undefined ? { actor: input.actor } : {},
  );
  return { id: row.id, changedDefinition: changedDefinition || changedStatuses };
}

/**
 * The segments that name another segment and do not compile now, with why.
 *
 * `validateSegmentDefinition` walks *down* from the segment being saved, which
 * is where a cycle through it shows; it cannot see a segment further *up* that
 * names this one. Editing a leaf to pull in more segments — or giving a segment
 * the name a filter elsewhere was waiting for — can take that ancestor past
 * the expansion bound, and the ancestor is then a filter that fails every time
 * it is evaluated, saved by nobody. Reading the referrers before and after the
 * write and refusing only what the write broke keeps a filter that was already
 * broken for another reason from blocking every unrelated save.
 */
async function uncompilableReferrers(tx: TenantTx): Promise<Map<string, string>> {
  const rows = (
    await tx.execute<{
      id: string;
      name: string;
      definition: SegmentDefinition | null;
      statuses: SegmentStatusDef[] | null;
    }>(sql`
      select s.id, s.name, s.definition, s.statuses from ${segments} s
      where s.deleted_at is null
        and (s.definition::text like '%"contact.segments"%'
          or s.statuses::text like '%"contact.segments"%')
    `)
  ).rows;
  const out = new Map<string, string>();
  for (const row of rows) {
    try {
      await segmentPredicate(tx, row.definition);
      await compileAutomaticStatuses(tx, row.statuses ?? []);
    } catch (error) {
      if (!(error instanceof SegmentFilterError)) throw error;
      out.set(
        row.id,
        `segment "${row.name}" names this one and would stop compiling: ${error.message}`,
      );
    }
  }
  return out;
}

async function refuseNewlyUncompilable(
  tx: TenantTx,
  before: ReadonlyMap<string, string>,
  self: string,
): Promise<void> {
  const problems = [...(await uncompilableReferrers(tx))]
    .filter(([id]) => id !== self && !before.has(id))
    .map(([, message]) => ({ path: 'contact.segments', message }));
  if (problems.length > 0) throw new SegmentFilterError(problems);
}

async function validateStatusFilters(
  tx: TenantTx,
  statuses: readonly SegmentStatusDef[] | undefined,
  self: { id?: string; name: string },
) {
  for (const [index, status] of (statuses ?? []).entries()) {
    if (status.filter === undefined) continue;
    try {
      await validateSegmentDefinition(tx, { filter: parseSegmentFilter(status.filter) }, self);
    } catch (error) {
      throw new SegmentStatusError(
        `statuses[${index}].filter: ${error instanceof Error ? error.message : 'invalid filter'}`,
      );
    }
  }
}

/**
 * A page compiles referenced definitions again, so an edit must invalidate
 * every walk that could have used the old definition, under the graph lock
 * held by storeSegmentUpdate. Status filters consume definitions too, but a
 * status-only dependency does not change what another segment inlines.
 */
async function invalidateSegmentReferrers(tx: TenantTx, segmentId: string): Promise<void> {
  const rows = await tx
    .select({
      id: segments.id,
      definition: segments.definition,
      statuses: segments.statuses,
      evaluatedAt: segments.evaluatedAt,
    })
    .from(segments)
    .where(isNull(segments.deletedAt));
  const resolve = filterReferences(tx, 'legacy');
  const references = (node: unknown, out = new Set<string>()): Set<string> => {
    if (Array.isArray(node)) for (const child of node) references(child, out);
    else if (node !== null && typeof node === 'object') {
      const record = node as Record<string, unknown>;
      if (record.field === 'contact.segments' && Array.isArray(record.value)) {
        for (const value of record.value) if (typeof value === 'string') out.add(value);
      }
      for (const child of Object.values(record)) references(child, out);
    }
    return out;
  };
  const definitions = new Map<string, Set<string>>();
  const statuses = new Map<string, Set<string>>();
  for (const row of rows) {
    definitions.set(row.id, references(await resolve(row.definition)));
    statuses.set(row.id, references(await resolve(row.statuses)));
  }
  const affected = new Set([segmentId]);
  // Set iteration visits newly added ids, closing the transitive graph without
  // recursion; the set also makes legacy cycles safe.
  for (const id of affected) {
    for (const [referrer, refs] of definitions) if (refs.has(id)) affected.add(referrer);
  }
  const invalidated = new Set(affected);
  for (const [referrer, refs] of statuses) {
    if ([...refs].some((id) => affected.has(id))) invalidated.add(referrer);
  }
  invalidated.delete(segmentId); // The edited segment is reset by its own save.
  // The trigger sees only the edited segment's version. Inlining its new
  // filter also invalidates transfers in dependent membership filters,
  // including paused ones. A status-only dependency leaves membership alone.
  affected.delete(segmentId);
  if (affected.size)
    // A later undo must not recreate these marks. The referring segment's
    // own version is unchanged, so retire the proof on its merge closes too.
    await tx.execute(sql`update segment_memberships set pending_for = null,
        left_reason = case when left_reason->>'by' = 'merged'
          then left_reason - 'definition_version' else left_reason end
      where segment_id = any(${sql.param([...affected])}::uuid[])
        and (pending_for is not null or
          (left_reason->>'by' = 'merged' and left_reason ? 'definition_version'))`);
  // A save's recoverBrokenSegments pass requeues only filters that compile
  // again. Keep the broken sentinel for those still broken after this edit.
  for (const row of rows) if (isBrokenFilterAt(row.evaluatedAt)) invalidated.delete(row.id);
  if (invalidated.size === 0) return;
  await tx
    .update(segments)
    .set({
      evaluatedAt: sql`case when ${segments.id} = any(${sql.param([...affected])}::uuid[])
        then null else ${deferredEvaluation} end`,
      refreshCursor: null,
      refreshPagesDone: 0,
      refreshQueuedAt: sql`now()`,
    })
    .where(inArray(segments.id, [...invalidated]));
}
