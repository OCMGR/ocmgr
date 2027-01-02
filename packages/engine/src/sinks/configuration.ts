import {
  type Actor,
  checkExpected,
  type DeliveryStats,
  type Expected,
  parseOrganisationFilter,
  SegmentFilterError,
} from '@ocmgr/core';
import { lockWorkspace as lockGraph, type TenantTx } from '@ocmgr/db';
import { eventsIncludePersonalData } from '@ocmgr/events';
import {
  AnalyticsSinkConfig,
  analyticsAdapter,
  assertPieceEgress,
  mixpanelReservedField,
  type PieceMapping,
  pieceMapping,
  type SinkMapping,
  type SinkSubjectKind,
  sinkMappingById,
  sinkPieceMapping,
  supportsWarehouseMergeMarker,
  validateWarehouseSinkConfig,
  WarehouseActivityConfig,
  WarehouseMemberConfig,
} from '@ocmgr/pieces-host';
import { lockWorkspace } from '@ocmgr/vault';
import {
  and,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  notExists,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { auditDecision } from '../decision-audit.js';
import { deliveryStats } from '../delivery-stats.js';
import {
  RequestRefusedError,
  SinkConnectionError,
  SinkFieldError,
  SinkNotFoundError,
  SinkNotVerifiedError,
  SinkTopicError,
} from '../errors.js';
import {
  communityOrganisationsRelation,
  staffOnlyOrganisationSql,
} from '../organisation-community.js';
import { excludedOrganisationSql } from '../organisation-exclusion-state.js';
import { organisationFilterIsStatic, organisationPredicate } from '../organisation-filter.js';
import { decodeCursor, encodeCursor } from '../query-helpers.js';
import { type SegmentDefinition, segmentPredicate } from '../segment-filter.js';
import {
  expectedFilterReferences,
  filterReferences,
  filterReferenceView,
} from '../segment-filter-references.js';
import { getSegment } from '../segment-store.js';
import { sinkSegmentReference } from '../segment-usage.js';
import { getWorkspaceSettings } from '../team-state.js';
import { possibleSinkCopy } from './copy-evidence.js';
import {
  connections,
  DEFAULT_SINK_TOPICS,
  members,
  organisations,
  SINK_SWITCHED_OFF_ERROR,
  SinkFilter,
  type SinkRow,
  type SinkView,
  segments,
  sinkDeliveries,
  sinkReadColumns,
  sinks,
  sinkTopicsFor,
  sinkView,
} from './shared.js';

// ---------------------------------------------------------------------------
// The sink itself
// ---------------------------------------------------------------------------

export interface CreateSinkInput {
  name: string;
  /** A catalogue sink mapping id, e.g. `hubspot`. */
  mapping: string;
  connectionId: string;
  topics?: readonly string[];
  filter?: SinkFilter;
  fields?: readonly string[];
  config?: Record<string, unknown>;
  /** A sink starts switched off: `verify` is what turns it on. */
  enabled?: boolean;
  actor?: { type: 'user' | 'api' | 'system' | 'operator'; id?: string };
}

/**
 * Create a sink, refusing everything that could not work rather than storing it.
 *
 * Three refusals, in the order they bite:
 *
 * 1. **An unknown mapping.** The id names a file in the catalogue; anything else
 *    is a typo that would otherwise surface as a delivery that never left.
 * 2. **A connection that is not this mapping's piece.** The credential is about
 *    to be handed to code the mapping names, and "which code?" is not a question
 *    to answer from a row somebody wrote last month.
 * 3. **A topic the catalogue does not carry**, for `RoutingFilter`'s reason: a
 *    subscription to `member.update` (singular — the plausible typo) would match
 *    nothing for a fortnight.
 */
/**
 * What the sinks on a connection write, `own` (the sink being checked)
 * included: the subjects `validateWarehouseSinkConfig` needs to refuse a
 * warehouse connection that would send members and organisations to one
 * table, where every organisation upsert fails on its key.
 * Archived sinks write nothing new, so they are left out.
 */
export async function sinkSubjectsOnConnection(
  tx: TenantTx,
  connectionId: string,
  own: string,
): Promise<('member' | 'organisation' | 'activity')[]> {
  const rows = await tx
    .selectDistinct({ subject: sinks.subject })
    .from(sinks)
    .where(and(eq(sinks.connectionId, connectionId), isNull(sinks.deletedAt)));
  return [...new Set([own, ...rows.map((r) => r.subject)])].filter(
    (subject): subject is 'member' | 'organisation' | 'activity' =>
      subject === 'member' || subject === 'organisation' || subject === 'activity',
  );
}

/**
 * The subjects to check a sink's own connection against before it writes:
 * those on the connection for an organisation sink, none for a members sink.
 *
 * A shared table is wrong for the organisation rows only. A member row goes to
 * `table` whatever else shares the connection. An organisation sink without
 * `organisations_table`, even a switched-off one, must not stop member upserts
 * to that table.
 */
export async function sharedTableSubjects(
  tx: TenantTx,
  connectionId: string,
  own: string,
): Promise<('member' | 'organisation' | 'activity')[] | undefined> {
  return own !== 'member' ? sinkSubjectsOnConnection(tx, connectionId, own) : undefined;
}

// A marker needs the merge subscription for both live delivery and backfill.
// Validate the resulting pair even when a patch only changes one of them.
function checkMergeSubscription(config: Record<string, unknown>, topics: readonly string[]) {
  if (config.mark_merges === true && !topics.includes('member.merged'))
    throw new SinkConnectionError('Include member.merged in topics or turn off mark_merges.');
}

export async function createSink(
  tx: TenantTx,
  input: CreateSinkInput,
  options: { catalogue?: (id: string) => SinkMapping } = {},
): Promise<SinkView> {
  if (input.enabled === true) {
    throw new SinkNotVerifiedError(
      'Create the sink switched off, then run `ocmgr sink verify` before enabling it.',
    );
  }
  const mapping = (options.catalogue ?? sinkMappingById)(input.mapping);
  const subject = mapping.subject;
  const config = await validateAnalyticsConfig(tx, mapping, input.config ?? {}, 'descriptive');
  const carried = await assertConnectionCarriesPiece(tx, input.connectionId, mapping);
  /*
   * A second subject on a warehouse connection whose one table both would
   * share is refused here, at the call that makes the mix, with the repair
   * (`organisations_table`), rather than at the first delivery. Only then: a
   * connection's other configuration is `sink verify`'s to check.
   */
  const subjects = await sinkSubjectsOnConnection(tx, input.connectionId, subject);
  if (subjects.length > 1)
    validateWarehouseSinkConfig(
      mapping.sink.piece,
      carried.row.config,
      input.connectionId,
      subjects,
      // A spreadsheet is `verify`'s to create.
      { provisionable: mapping.sink.provision !== undefined },
    );
  /*
   * An organisation mapping names the topics it acts on and the loader has
   * already refused one that names an event nothing publishes, so the mapping's
   * own list is the default. A member mapping has none — the member family is
   * what a sink subscribes to — and defaults to all five.
   */
  const allowed =
    subject === 'activity' && mapping.sink.kind === 'warehouse'
      ? ['activity.created', 'member.redacted']
      : sinkTopicsFor(subject);
  const topics = [...new Set(input.topics ?? mapping.sink.topics ?? DEFAULT_SINK_TOPICS)];
  for (const topic of topics) {
    if (!allowed.includes(topic)) throw new SinkTopicError(topic, subject);
  }
  checkMergeSubscription(config, topics);
  const parsedFilter = SinkFilter.parse(input.filter ?? {});
  if (subject === 'organisation' && parsedFilter.filter !== undefined)
    parseOrganisationFilter(parsedFilter.filter);
  const filter = await filterReferences(tx, 'save')(parsedFilter);
  await assertFilterResolves(tx, filter, subject);
  const fields = [...new Set(input.fields ?? [])];
  const declared = new Set(mapping.fields.map((f) => f.to));
  for (const field of fields) {
    if (!declared.has(field)) throw new SinkFieldError(field, mapping.id, [...declared]);
  }
  const [row] = await tx
    .insert(sinks)
    .values({
      name: input.name,
      kind: mapping.sink.kind,
      subject,
      mapping: mapping.id,
      mappingVersion: mapping.version,
      connectionId: input.connectionId,
      topics,
      filter,
      fields,
      config,
      // Off until somebody has proved the key property exists. An enabled sink
      // with no `ocmgr_member_id` on the far side writes a contact per event.
      enabled: input.enabled ?? false,
      createdByType: input.actor?.type ?? 'user',
      createdById: input.actor?.id ?? null,
    })
    .returning(sinkReadColumns);
  if (row === undefined) throw new Error('the sink was not created');
  await auditDecision(
    tx,
    'sink.created',
    { sinkId: row.id, name: row.name },
    input.actor !== undefined ? { actor: input.actor } : {},
  );
  return filterReferenceView(tx, sinkView(row));
}

export interface ListSinksOptions {
  includeArchived?: boolean;
  segment?: string;
  windowDays?: number;
  enabled?: boolean;
  mapping?: string;
  limit?: number;
  /** The `nextCursor` of the previous page. */
  cursor?: string;
}

/**
 * The live sinks, newest first, a page at a time. Without a cursor a workspace
 * past one page of 200 could not see, switch off or archive the rest from any
 * surface. The id breaks a tie on `created_at`, so two sinks made in one
 * transaction are neither repeated nor skipped across a page boundary.
 */
export async function listSinks(
  tx: TenantTx,
  options: ListSinksOptions = {},
): Promise<{ sinks: (SinkView & { deliveryStats: DeliveryStats })[]; nextCursor?: string }> {
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
  const offset = decodeCursor(options.cursor);
  const conditions = options.includeArchived ? [] : [isNull(sinks.deletedAt)];
  if (options.enabled !== undefined) conditions.push(eq(sinks.enabled, options.enabled));
  if (options.mapping !== undefined) conditions.push(eq(sinks.mapping, options.mapping));
  if (options.segment !== undefined) {
    const segment = await getSegment(tx, options.segment);
    conditions.push(
      sinkSegmentReference(sql`${sinks.filter}`, {
        id: sql`${segment.id}`,
        name: sql`${segment.name}`,
      }),
    );
  }
  // One row past the page says whether another page exists without a count.
  const rows = await tx
    .select(sinkReadColumns)
    .from(sinks)
    .where(and(...conditions))
    .orderBy(desc(sinks.createdAt), desc(sinks.id))
    .limit(limit + 1)
    .offset(offset);
  const page = rows.slice(0, limit);
  const views = [];
  const stats = await deliveryStats(
    tx,
    'sink',
    page.map((row) => row.id),
    options.windowDays,
  );
  for (const row of page) {
    const deliveryStats = stats.get(row.id);
    if (!deliveryStats) throw new Error('Missing sink delivery statistics');
    views.push({ ...(await filterReferenceView(tx, sinkView(row))), deliveryStats });
  }
  return {
    sinks: views,
    ...(rows.length > limit ? { nextCursor: encodeCursor(offset + limit) } : {}),
  };
}

/**
 * One sink by id.
 *
 * `includeArchived` is the delivery path's, and it is not a convenience: a
 * `member.redacted` for a sink somebody deleted this morning still has to be
 * delivered (erasure is owed to a third party, not to the customer who switched
 * the sink off), so the row has to be *loadable* and the decision about whether
 * to send is made where the action is known. Detail reads also include archived
 * rows; ordinary mutation paths retain the live-only default.
 */
export async function sinkRow(
  tx: TenantTx,
  sink: string,
  includeArchived = false,
  lock = false,
): Promise<SinkRow & { backfillRun: string | null }> {
  const id = await resolveSinkRef(tx, sink, includeArchived);
  const query = tx
    .select(sinkReadColumns)
    .from(sinks)
    .where(includeArchived ? eq(sinks.id, id) : and(eq(sinks.id, id), isNull(sinks.deletedAt)))
    .limit(1);
  const [row] = await (lock ? query.for('update') : query);
  if (row === undefined) throw new SinkNotFoundError(sink);
  return { ...row, filter: await filterReferences(tx, 'legacy')(row.filter) };
}

/** A uuid looks like this and a name does not; nothing else distinguishes them. */
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A sink by id, or by the name a person gave it.
 *
 * A uuid is never looked up by name: an id somebody pasted that is not here has
 * to answer `NOT_FOUND` rather than searching, or a typo in an id becomes a
 * match on a name. Two live sinks with one name is a refusal rather than a
 * guess — picking the newer would be picking which CRM to write into.
 */
export async function resolveSinkRef(
  tx: TenantTx,
  ref: string,
  includeArchived = false,
): Promise<string> {
  if (UUID.test(ref)) return ref;
  const named = (archived: boolean) =>
    tx
      .select({ id: sinks.id })
      .from(sinks)
      .where(
        and(
          eq(sinks.name, ref),
          archived ? sql`${sinks.deletedAt} is not null` : isNull(sinks.deletedAt),
        ),
      )
      .limit(2);
  /*
   * A live sink first, even where archived ones are loadable. An archived sink
   * keeps its name, so deleting "Champions → HubSpot" and making it again leaves
   * two rows called that. Without the live-first lookup, `sink verify`, which
   * loads archived rows for the delivery path's reason, would refuse the name
   * as ambiguous. An archived sink is reached by name only when no live one
   * has it.
   */
  let rows = await named(false);
  if (rows.length === 0 && includeArchived) rows = await named(true);
  if (rows.length === 0) throw new SinkNotFoundError(ref);
  if (rows.length > 1) {
    throw new SinkConnectionError(
      `two sinks in this workspace are called \`${ref}\`. Name one by its id: ` +
        '`ocmgr sink list --json` prints both.',
    );
  }
  return rows[0]?.id as string;
}

export async function getSink(tx: TenantTx, sink: string): Promise<SinkView> {
  return filterReferenceView(tx, sinkView(await sinkRow(tx, sink, true)));
}

export interface UpdateSinkInput {
  expected?: Expected | undefined;
  name?: string;
  topics?: readonly string[];
  filter?: SinkFilter;
  fields?: readonly string[];
  config?: Record<string, unknown>;
  enabled?: boolean;
  /** Who changed it, for the audit row. */
  actor?: Actor;
}

/**
 * Change a sink.
 *
 * Enabling one that has never verified is refused, and that is the only place
 * the two are coupled: the key property is what makes an upsert an upsert, and
 * without it every delivery creates a new contact. A person who really means it
 * runs `verify` first, which is one command and says what it found.
 */
export async function updateSink(
  tx: TenantTx,
  sink: string,
  input: UpdateSinkInput,
  options: { catalogue?: (id: string) => SinkMapping } = {},
): Promise<SinkView> {
  // Vault fence shared: only excludes erasure and rotation; the row locks below
  // serialise sink edits and enabling against credential invalidation (ADR 0053).
  await lockWorkspace(tx, 'shared');
  const current = await sinkRow(tx, sink);
  const mapping = (options.catalogue ?? sinkMappingById)(current.mapping);
  // The graph fence comes before row locks; take it whenever a group change is possible.
  if (input.config !== undefined && mapping.sink.kind === 'analytics')
    await lockGraph(tx, 'exclusive', 'sink.update');
  // Credential invalidation holds the connection row, then updates its sinks.
  // Take the same two rows in the same order, so enabling sees a committed
  // invalidation and an invalidation waits for this edit to commit.
  await tx
    .select({ id: connections.id })
    .from(connections)
    .where(eq(connections.id, current.connectionId))
    .for('share');
  const row = await sinkRow(tx, current.id, false, true);
  if (input.expected) {
    const view = await filterReferenceView(tx, sinkView(row));
    checkExpected(
      await expectedFilterReferences(tx, input.expected),
      view,
      ['topics', 'fields'],
      (key, v) => {
        if (key === 'filter' && v && typeof v === 'object' && 'segment_id' in v)
          return { segmentId: v.segment_id };
        if (key === 'config' && v && mapping.sink.kind === 'analytics')
          return { event_format: 'classic', ...AnalyticsSinkConfig.parse(v) };
        return v;
      },
    );
  }
  const patch: Partial<typeof sinks.$inferInsert> = { updatedAt: new Date(), filter: row.filter };
  if (input.name !== undefined) patch.name = input.name;
  const subject = mapping.subject;
  if (input.enabled !== false && input.config === undefined)
    await validateAnalyticsConfig(tx, mapping, row.config);
  if (input.config !== undefined) {
    patch.config = await validateAnalyticsConfig(
      tx,
      mapping,
      input.config,
      row.config.event_format === 'descriptive' ? 'descriptive' : 'classic',
    );
    if (
      supportsWarehouseMergeMarker(mapping) &&
      (patch.config.mark_merges === true) !== (row.config.mark_merges === true)
    ) {
      patch.verifiedAt = null;
    }
    if (
      mapping.sink.kind === 'analytics' &&
      patch.config.group_type !== AnalyticsSinkConfig.parse(row.config).group_type
    ) {
      // Group updates and their eventual cleanup must address the same vendor
      // group. Serialize the check with delivery claims, including ambiguous writes.
      const copy = await tx.execute(sql`select 1 from sink_deliveries
        where sink_id = ${row.id}::uuid and organisation_id is not null and ${possibleSinkCopy()} limit 1`);
      if (copy.rows.length)
        throw new RequestRefusedError(
          'CONFLICT',
          'This sink has attempted a group delivery. Create a new sink to use a different group_type.',
        );
    }
  }
  if (input.topics !== undefined) {
    const topics = [...new Set(input.topics)];
    const allowed =
      subject === 'activity' && mapping.sink.kind === 'warehouse'
        ? ['activity.created', 'member.redacted']
        : sinkTopicsFor(subject);
    for (const topic of topics) {
      if (!allowed.includes(topic)) throw new SinkTopicError(topic, subject);
    }
    patch.topics = topics;
  }
  if (input.topics !== undefined || input.config !== undefined)
    checkMergeSubscription(patch.config ?? row.config, patch.topics ?? row.topics);
  if (input.filter !== undefined) {
    const parsedFilter = SinkFilter.parse(input.filter);
    if (subject === 'organisation' && parsedFilter.filter !== undefined)
      parseOrganisationFilter(parsedFilter.filter);
    const filter = await filterReferences(tx, 'save')(parsedFilter);
    await assertFilterResolves(tx, filter, subject);
    patch.filter = filter;
  }
  if (input.fields !== undefined) {
    const declared = new Set(mapping.fields.map((f) => f.to));
    for (const field of input.fields) {
      if (!declared.has(field)) throw new SinkFieldError(field, mapping.id, [...declared]);
    }
    patch.fields = [...new Set(input.fields)];
  }
  if (input.enabled !== undefined) {
    if (input.enabled && (row.verifiedAt === null || patch.verifiedAt === null)) {
      throw new SinkNotVerifiedError(
        'this sink has not been verified. Run `ocmgr sink verify` first: without the key ' +
          `property \`${mapping.sink.key_property}\` on the far side, every delivery creates a ` +
          'new record instead of updating one.',
      );
    }
    // An enabled sink this process's egress policy refuses would only queue
    // deliveries to skip. Switching one off is always allowed.
    if (input.enabled) {
      const { piece } = await assertConnectionCarriesPiece(tx, row.connectionId, mapping);
      assertPieceEgress(piece.piece);
    }
    patch.enabled = input.enabled;
  }
  const [updated] = await tx
    .update(sinks)
    .set(patch)
    .where(eq(sinks.id, row.id))
    .returning(sinkReadColumns);
  if (updated === undefined) throw new SinkNotFoundError(sink);
  // Being off delays a write; it does not lose one. The sweep delivers what was
  // recorded while the sink was off, so what a worker had already queued goes
  // back too. A row stays skipped behind a later erasure of the same record, or
  // behind a later write of it that was sent: that write carried this change.
  // The claim rechecks the filter and the subject. The sink row lock taken
  // above makes a claim that is skipping a row now commit first.
  if (!row.enabled && updated.enabled) {
    const later = alias(sinkDeliveries, 'later');
    // Each activity is a warehouse row of its own; its member only holds it.
    const separateRows = subject === 'activity';
    const recordKey = (row: typeof sinkDeliveries | typeof later) =>
      sql`coalesce(${row.activityId}::text, ${row.farId})`;
    await tx
      .update(sinkDeliveries)
      .set({
        status: 'pending',
        lastError: null,
        leasedUntil: null,
        nextAttemptAt: null,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(sinkDeliveries.sinkId, row.id),
          eq(sinkDeliveries.status, 'skipped'),
          eq(sinkDeliveries.lastError, SINK_SWITCHED_OFF_ERROR),
          notExists(
            tx
              .select({ one: sql`1` })
              .from(later)
              .where(
                and(
                  eq(later.sinkId, sinkDeliveries.sinkId),
                  gt(later.sequence, sinkDeliveries.sequence),
                  separateRows
                    ? or(
                        eq(later.action, 'redact'),
                        // Clearing a member's name leaves what they did.
                        and(
                          eq(later.action, 'dissolve'),
                          or(
                            isNotNull(later.organisationId),
                            and(
                              isNull(sinkDeliveries.activityId),
                              isNull(sinkDeliveries.analyticsEvent),
                            ),
                          ),
                        ),
                      )
                    : or(
                        inArray(later.action, ['redact', 'dissolve']),
                        // A partial refresh carries only the activity fields.
                        and(
                          eq(later.action, 'upsert'),
                          eq(later.status, 'sent'),
                          eq(later.activityRefresh, false),
                        ),
                      ),
                  separateRows && mapping.sink.kind === 'warehouse'
                    ? sql`${recordKey(later)} = ${recordKey(sinkDeliveries)}`
                    : undefined,
                  or(
                    eq(later.memberId, sinkDeliveries.memberId),
                    eq(later.organisationId, sinkDeliveries.organisationId),
                  ),
                ),
              ),
          ),
        ),
      );
  }
  await auditDecision(
    tx,
    'sink.updated',
    { sinkId: updated.id, name: updated.name },
    input.actor !== undefined ? { actor: input.actor } : {},
  );
  return filterReferenceView(tx, sinkView(updated));
}

/**
 * Archive a sink. Soft, for `deliveries`' reason: the record that a copy of a
 * member reached somebody else's system has to stay legible afterwards.
 */
export async function deleteSink(
  tx: TenantTx,
  sink: string,
  actor?: Actor,
): Promise<{ id: string; archived: true; archivedAt: string }> {
  const row = await sinkRow(tx, sink, true, true);
  if (row.deletedAt !== null)
    return { id: row.id, archived: true, archivedAt: row.deletedAt.toISOString() };
  const now = new Date();
  await tx
    .update(sinks)
    .set({ enabled: false, deletedAt: now, updatedAt: now })
    .where(eq(sinks.id, row.id));
  await auditDecision(
    tx,
    'sink.deleted',
    { sinkId: row.id, name: row.name },
    actor !== undefined ? { actor } : {},
  );
  return { id: row.id, archived: true, archivedAt: now.toISOString() };
}

export async function assertConnectionCarriesPiece(
  tx: TenantTx,
  connectionId: string,
  mapping: SinkMapping,
): Promise<{ row: typeof connections.$inferSelect; piece: PieceMapping }> {
  const kind = sinkConnectorName(mapping);
  const hint = `Use list_connections to find ${kind}. If none exists, describe_connector with kind ${kind} lists availability and inputs; create_connection with that kind creates it. For HubSpot, connect_connection with scopes: "sinks" requests write access.`;
  const [row] = await tx
    .select()
    .from(connections)
    .where(eq(connections.id, connectionId))
    .limit(1);
  if (row === undefined)
    throw new SinkConnectionError(
      `no connection \`${connectionId}\` in this workspace`,
      hint,
      'NOT_FOUND',
    );
  const connector = String(row.config.connector ?? '');
  if (
    !connector.startsWith('piece:') &&
    !(mapping.sink.adapter && connector === sinkConnectorName(mapping))
  ) {
    throw new SinkConnectionError(
      `a sink writes through a reviewed piece, and connection \`${connectionId}\` is a ${connector || 'native'} source`,
      hint,
    );
  }
  const piece = pieceFor(connector, mapping);
  if (piece.piece.name !== mapping.sink.piece) {
    throw new SinkConnectionError(
      `the \`${mapping.id}\` sink writes through ${mapping.sink.piece}, but connection ` +
        `\`${connectionId}\` is ${piece.piece.name}`,
      hint,
    );
  }
  return { row, piece };
}

/**
 * The pinned piece behind a connector name, for a sink.
 *
 * The ingest catalogue first, because an ingest mapping's pin is authoritative
 * where one exists (HubSpot). Where none does — Salesforce, Snowflake, Postgres
 * and S3 are write-only, and nothing reads from them — the sink header carries
 * the pin itself, and `sinkPieceMapping` turns it into the same shape
 * `locatePiece` and `callPiece` take. A sink naming a piece with neither is
 * refused, which is what "a piece with no digest is a piece with no pin" means
 * in practice.
 */
export function pieceFor(connector: string, mapping: SinkMapping): PieceMapping {
  try {
    return pieceMapping(connector);
  } catch {
    /*
     * The fallback has to be *named*, not merely reached.
     *
     * `sinkPieceMapping` builds a `PieceMapping` out of the sink header, so it
     * always answers with the mapping's own piece. Without checking the
     * connector name, a `piece:snowflake` connection would satisfy a
     * `salesforce` sink, injecting the Snowflake credential into a Salesforce
     * call. The connector name must match before the header stands in for it:
     * a call gets the credentials its mapping declares and no others.
     */
    if (connector !== sinkConnectorName(mapping)) {
      throw new SinkConnectionError(
        `the \`${mapping.id}\` sink writes through ${mapping.sink.piece}, but this connection is ` +
          `\`${connector}\``,
      );
    }
    return sinkPieceMapping(mapping);
  }
}

/** `@activepieces/piece-salesforce` → `piece:salesforce`, the connector a connection names. */
export function sinkConnectorName(mapping: SinkMapping): string {
  // The published package name differs from the connection kind on all three S3 mappings.
  if (mapping.sink.piece === '@activepieces/piece-amazon-s3') return 'piece:s3';
  return mapping.sink.adapter === 'bigquery'
    ? 'bigquery'
    : mapping.sink.adapter
      ? analyticsAdapter(mapping.sink.adapter).connectionKind
      : `piece:${mapping.sink.piece.replace('@activepieces/piece-', '')}`;
}

/**
 * A segment named by a sink has to exist, or the sink selects nobody in
 * silence — and a filter has to compile in the language of its own subject.
 *
 * A **segment is a list of people**, so an organisation sink cannot have one:
 * a company is not in a segment, and quietly interpreting one as "companies
 * somebody in that segment works for" would be a second definition of an
 * audience nobody wrote. The refusal names the filter that does work.
 */
export async function assertFilterResolves(
  tx: TenantTx,
  filter: SinkFilter,
  subject: SinkSubjectKind = 'member',
): Promise<void> {
  if (subject === 'organisation') {
    if (filter.segmentId !== undefined) {
      throw new SinkConnectionError(
        'a segment is a list of people, and this sink writes organisations. Use `filter` with ' +
          'the organisation vocabulary instead — `{"field":"organisation.members","op":"gte",' +
          '"value":3}` is "accounts with three or more people in this community".',
      );
    }
    if (filter.filter !== undefined) await organisationPredicate(tx, filter.filter);
    return;
  }
  if (filter.filter !== undefined) await sinkPredicate(tx, filter);
  if (filter.segmentId === undefined) return;
  const [row] = await tx
    .select({ id: segments.id })
    .from(segments)
    .where(and(eq(segments.id, filter.segmentId), isNull(segments.deletedAt)))
    .limit(1);
  if (row === undefined)
    throw new SinkConnectionError(`no segment \`${filter.segmentId}\` in this workspace`);
}

// ---------------------------------------------------------------------------
// Who a sink is about
// ---------------------------------------------------------------------------

/**
 * The sink's filter as one predicate over `m` and `p`, or `null` for everybody.
 *
 * `null` is "the whole community" here and *not* in `segmentPredicate`, where it
 * means "explicit membership only" — the difference is deliberate and is why
 * this wrapper exists rather than callers reading the jsonb themselves. A sink
 * with no filter is a customer who said "send everyone", which is a thing people
 * mean; a segment with no filter is a list somebody curates by hand.
 */
export async function sinkPredicate(tx: TenantTx, filter: SinkFilter) {
  if (filter.segmentId !== undefined) {
    await assertFilterResolves(tx, filter, 'member');
    return sql`exists (select 1 from segment_memberships sm where sm.member_id = m.id and sm.segment_id = ${filter.segmentId}::uuid and sm.left_at is null)`;
  }
  if (filter.filter === undefined) return null;
  return segmentPredicate(tx, { filter: filter.filter } as SegmentDefinition);
}

/**
 * Does this sink's filter name something that is gone, such as a deleted tag?
 * Nobody can say then who it selects. Its cleanup is still owed, and no other
 * sink waits for it.
 */
export async function sinkFilterBroken(
  tx: TenantTx,
  sink: Pick<SinkRow, 'filter' | 'subject'>,
): Promise<boolean> {
  const filter = SinkFilter.parse(sink.filter ?? {});
  if (filter.filter === undefined) return false;
  try {
    if (sink.subject === 'organisation') await organisationPredicate(tx, filter.filter);
    else await sinkPredicate(tx, filter);
    return false;
  } catch (error) {
    if (error instanceof SegmentFilterError) return true;
    throw error;
  }
}

export async function sinkSelects(
  tx: TenantTx,
  filter: SinkFilter,
  memberId: string,
): Promise<boolean> {
  const predicate = await sinkPredicate(tx, filter);
  if (predicate === null) return true;
  const rows = await tx.execute<{ ok: number }>(sql`
    select 1 as ok from ${members} m
    left join member_profiles p on p.member_id = m.id
    where m.id = ${memberId}::uuid and ${predicate}
    limit 1
  `);
  return rows.rows.length > 0;
}

/**
 * The organisation twin, over `organisations o`.
 *
 * `{}` is every organisation this workspace has derived, which is what a sink
 * with no filter means; a `segmentId` never reaches here, because
 * `assertFilterResolves` refuses one on an organisation sink.
 *
 * Never `null`, unlike the member predicate: an aliased organisation keeps its
 * row for reversal and was dissolved downstream when it was aliased (ADR 0037),
 * so it is left out whatever the filter says. Every read and the renderer
 * already leave it out; a sweep, a backfill or a delivery that did not would
 * send an upsert with nothing to render, which still reaches the far side as a
 * blank record keyed on the alias's id.
 *
 * And it is the community's organisations (ADR 0036):
 * count/activity filters use `communityOrganisationsRelation`, so
 * `organisation.members >= 5` counts five people who are not staff — the
 * number the mapping then sends — and a company only staff work at is never
 * selected. Static filters only need that staff-only exclusion. The counted
 * relation uses an inner `o` so both paths compile the same filter vocabulary.
 */
export async function organisationSinkPredicate(
  tx: TenantTx,
  filter: SinkFilter,
  only?: readonly string[],
): Promise<SQL> {
  const notAnAlias = sql`not ${excludedOrganisationSql(sql`o.key`)} and not exists (select 1 from organisation_aliases a
    where a.alias_key = o.key and a.removed_at is null)`;
  const chosen =
    filter.filter === undefined ? null : await organisationPredicate(tx, filter.filter);
  const settings = await getWorkspaceSettings(tx);
  // These fields do not depend on recounted community sizes/activity. Still
  // exclude staff-only companies, including with an empty filter, but avoid
  // aggregating columns that this selection never consumes.
  if (
    organisationFilterIsStatic(
      filter.filter == null ? null : parseOrganisationFilter(filter.filter),
    )
  )
    return sql`(${notAnAlias} and not ${staffOnlyOrganisationSql(settings)} and ${chosen ?? sql`true`})`;
  const community = await communityOrganisationsRelation(tx, settings, only);
  return sql`(${notAnAlias} and o.id in (select o.id from ${community} o where ${chosen ?? sql`true`}))`;
}

export async function organisationSinkSelects(
  tx: TenantTx,
  filter: SinkFilter,
  organisationId: string,
): Promise<boolean> {
  const predicate = await organisationSinkPredicate(tx, filter, [organisationId]);
  const rows = await tx.execute<{ ok: number }>(sql`
    select 1 as ok from ${organisations} o
    where o.id = ${organisationId}::uuid and ${predicate}
    limit 1
  `);
  return rows.rows.length > 0;
}

// Only activity events carry organisation groups. Reserve even optional
// dimensions: a group must remain usable when a later activity has a title.
const mixpanelActivityFields = {
  classic: new Set(['source', 'tags', 'ref', 'url', 'container', 'title']),
  descriptive: new Set([
    'Community Source',
    'Community Activity Category',
    'Community Is Contribution',
    'Community Activity Tags',
    'Community Repository',
    'Community Channel',
    'Community Channel ID',
    'Community Container',
    'Community Is Reply',
    'Community Reference',
    'Community URL',
    'Community Title',
  ]),
};
const activityIds = new Set(['connection_id', 'ocmgr_member_id', 'ocmgr_activity_id']);

export async function validateAnalyticsConfig(
  tx: TenantTx,
  mapping: SinkMapping,
  value: Record<string, unknown>,
  // New sinks default to descriptive. Stored sinks without a format predate it.
  defaultFormat: 'classic' | 'descriptive' = 'classic',
): Promise<Record<string, unknown>> {
  if (mapping.subject === 'activity' && mapping.sink.kind === 'warehouse')
    return WarehouseActivityConfig.parse(value);
  if (supportsWarehouseMergeMarker(mapping)) return WarehouseMemberConfig.parse(value);
  if (mapping.sink.kind !== 'analytics') {
    if (Object.keys(value).length)
      throw new SinkConnectionError('This sink mapping does not accept config settings');
    return {};
  }
  const config = AnalyticsSinkConfig.parse(value);
  config.event_format ??= defaultFormat;
  if (
    mapping.sink.adapter === 'mixpanel' &&
    config.groups &&
    (mixpanelReservedField(config.group_type) ||
      activityIds.has(config.group_type) ||
      mixpanelActivityFields[config.event_format].has(config.group_type))
  )
    throw new RequestRefusedError(
      'USAGE',
      'Mixpanel group_type conflicts with an event property.',
      'Choose a distinct group type such as ocmgr_organisation, or turn off groups.',
    );

  if (
    (config.user_key === 'verified_email' || config.include_titles) &&
    !(await eventsIncludePersonalData(tx))
  )
    throw new RequestRefusedError(
      'USAGE',
      'Analytics email keys and activity titles require events_include_personal_data.',
      'Turn on Include personal data in events, or choose member_id and turn titles off.',
    );
  return config;
}
