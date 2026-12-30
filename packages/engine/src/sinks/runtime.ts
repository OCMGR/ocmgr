import { randomUUID } from 'node:crypto';
import type { Actor, Connector, ConnectorContext } from '@ocmgr/core';
import type { TenantDb, TenantTx } from '@ocmgr/db';
import { eventsIncludePersonalData } from '@ocmgr/events';
import {
  analyticsAdapter,
  applySinkFields,
  BigQueryConnectionConfig,
  dissolveSinkFields,
  invokeSinkAction,
  isSqlWarehouse,
  type PieceConfig,
  type PieceMapping,
  type PieceRuntime,
  pieceConfigSchema,
  redactSinkFields,
  retiredWarehouseFields,
  type SinkAction,
  type SinkInvocation,
  type SinkMapping,
  type SinkOutcome,
  type SinkSubjectKind,
  sinkMappingById,
  sinkSubjectFields,
  supportsWarehouseMergeMarker,
} from '@ocmgr/pieces-host';
import { eq, getTableColumns, sql } from 'drizzle-orm';
import { storedConnectorSettings } from '../connector-config.js';

import {
  failureSummary,
  OrganisationNotFoundError,
  SinkConnectionError,
  SinkNotVerifiedError,
} from '../errors.js';

import { resolveConnectionCredentials } from '../oauth.js';
import { resolvedOrganisationKeySql } from '../organisation-alias-resolution.js';
import { organisationReadySql } from '../organisation-erasure.js';

import {
  renderOrganisationSubjects,
  renderSinkSubjects,
  type SinkSubject,
} from '../sinks-render.js';
import { pieceFor, sinkRow } from './configuration.js';
import {
  auditEvents,
  connections,
  type DeliveryRow,
  organisations,
  type SinkActionName,
  type SinkRow,
} from './shared.js';

// ---------------------------------------------------------------------------
// Delivering one
// ---------------------------------------------------------------------------

/**
 * What the process supplies that the engine cannot work out.
 *
 * `connectorFor` is how a connection's stored credentials are resolved — the
 * same seam `pollPiece` uses — and `runtime` is the piece-invocation seam every
 * test drives instead of a real HubSpot. Neither has a default here on purpose:
 * a sink that silently fell back to the real network in a test would be found
 * out by somebody's CRM.
 */
export interface SinkRuntime extends PieceRuntime {
  idempotency_key?: string;
  event_id?: string;
  hosted?: boolean;
  connectorFor(row: { kind: string; config: Record<string, unknown> }): Connector | undefined;
  /** Swap the catalogue for a fixture mapping. */
  catalogue?(id: string): SinkMapping;
  /** Swap the piece catalogue, for the same reason. */
  pieceFor?(connector: string): PieceMapping;
  now?(): Date;
  log?(message: string, fields?: Record<string, unknown>): void;
  /**
   * Which workspaces have recorded an event lately, across every tenant.
   *
   * The one read this package cannot do for itself: `outbound_events` is RLS'd
   * on the workspace `sync.sweep` is trying to discover. The process supplies it
   * through `db.sweeper`, whose grant is four columns of that one table
   * (migration 0037, ADR 0004) — the same handle `events.sweep` uses, and for
   * the same reason.
   *
   * Absent on a process that only enqueues. The sweep then does nothing, which
   * is correct: a handle that cannot see the backlog must not report that there
   * isn't one.
   */
  workspacesWithEvents?(limit: number, after?: string): Promise<string[]>;
  /**
   * Who asked for the far-side call (ADR 0031).
   *
   * `verify`, `test` and `backfill` are the three calls that reach into a
   * customer's CRM — a schema change, a real record, a walk of the whole
   * filtered community — and `sinks.created_by_*` says who made the sink, not
   * who sent. Over the hosted MCP endpoint a write is attributed to the person
   * who connected the agent (ADR 0009), so "who put forty thousand contacts in
   * our HubSpot on Tuesday" is a question with an answer, and the delivery rows
   * name nobody. Defaults to `{type: 'user'}`, as routing's does.
   */
  actor?: Actor;
}

/**
 * One audit row per far-side call, written **after** it returns.
 *
 * The shape and the ordering are `routing.ts`'s, deliberately: an audit trail
 * of messages that were never sent is worse than none, and the same is true of
 * records never written. A failed `verify` is still recorded — "somebody tried
 * to add a property to our Salesforce and was refused" is exactly the sort of
 * thing an admin wants to see — with the outcome in `after`.
 *
 * It is never the thing that fails the call. A sink that wrote into a CRM and
 * then threw because the audit insert lost a race would be a worse outcome than
 * a missing row, and the far side cannot be un-written.
 */
export async function recordSinkAudit(
  db: TenantDb,
  workspaceId: string,
  input: {
    action:
      | 'sink.verified'
      | 'sink.test_sent'
      | 'sink.send_requested'
      | 'sink.backfill_started'
      | 'sink.live_checked'
      | 'sink.delivery_interrupted'
      | 'sink.delivery_requeued'
      | 'sink.erasure_closed'
      | 'sink.erasure_confirmed'
      | 'sink.hubspot_email_preserved'
      | 'sink.hubspot_conflict_resolved';
    actor: Actor | undefined;
    subjects: Record<string, unknown>;
    after: Record<string, unknown>;
    now: Date;
  },
  log?: (message: string, fields?: Record<string, unknown>) => void,
): Promise<void> {
  try {
    await db.tenant(workspaceId, (tx) =>
      sinkAuditRow(tx, { ...input, actor: input.actor ?? { type: 'user' } }),
    );
  } catch (err) {
    log?.('sink audit row could not be written', {
      action: input.action,
      failure: failureSummary(err),
    });
  }
}

/** The insert itself, so a caller already inside a transaction can reuse it. */
export async function sinkAuditRow(
  tx: TenantTx,
  input: {
    action:
      | 'sink.verified'
      | 'sink.test_sent'
      | 'sink.send_requested'
      | 'sink.backfill_started'
      | 'sink.live_checked'
      | 'sink.delivery_interrupted'
      | 'sink.delivery_requeued'
      | 'sink.erasure_closed'
      | 'sink.erasure_confirmed'
      | 'sink.hubspot_email_preserved'
      | 'sink.hubspot_conflict_resolved';
    actor: Actor;
    subjects: Record<string, unknown>;
    after: Record<string, unknown>;
    now: Date;
  },
): Promise<void> {
  await tx.insert(auditEvents).values({
    actorType: input.actor.type,
    actorId: input.actor.id ?? null,
    action: input.action,
    subjects: input.subjects as never,
    after: input.after as never,
    createdAt: input.now,
  });
}

export interface LoadedSink {
  sink: SinkRow;
  mapping: SinkMapping;
  piece: PieceMapping;
  connection: typeof connections.$inferSelect & { rowVersion: string };
}

export async function loadSink(
  tx: TenantTx,
  sinkId: string,
  runtime: SinkRuntime,
): Promise<LoadedSink> {
  const sink = await sinkRow(tx, sinkId, true);
  const mapping = (runtime.catalogue ?? sinkMappingById)(sink.mapping);
  const [connection] = await tx
    .select({ ...getTableColumns(connections), rowVersion: sql<string>`xmin::text` })
    .from(connections)
    .where(eq(connections.id, sink.connectionId))
    .limit(1);
  if (connection === undefined) {
    throw new SinkConnectionError(
      `sink \`${sinkId}\` points at a connection that is no longer here`,
    );
  }
  const piece =
    runtime.pieceFor === undefined
      ? pieceFor(String(connection.config.connector), mapping)
      : runtime.pieceFor(String(connection.config.connector));
  return { sink, mapping, piece, connection };
}

/**
 * The property object for one delivery.
 *
 * Exported because `sink test` and the backfill build the same thing, and
 * because "what exactly would this send?" is a question worth being able to ask
 * without sending it.
 *
 * The `redact` case is the one that is not just the mapping: `{fields}` is
 * **every** property the mapping writes, blanked, plus the key — built here so
 * that a mapping which grew a field last week cannot leave it behind in
 * somebody's CRM after an erasure.
 */
export async function sinkProperties(
  tx: TenantTx,
  loaded: Pick<LoadedSink, 'sink' | 'mapping'>,
  /** The subject's id: a member's, or a derived organisation's. */
  subjectId: string,
  action: SinkActionName,
  options: {
    includePersonalData?: boolean;
    previous?: Record<string, unknown>;
    /** The event id, stamped onto a warehouse row as its `version`. */
    version?: string;
    /**
     * A `dissolve` only: the organisation was a one-person one when it was
     * last sent (`lastSentOrganisationWasPersonal`), so its name, domain, key
     * and GitHub login are blanked with the key.
     */
    personalOrganisation?: boolean;
  } = {},
): Promise<{
  properties: Record<string, unknown>;
  subject?: SinkSubject;
  /** Why an upsert has nothing to send, when the reason is a gate rather than a gone row. */
  withheld?: 'personal_organisation';
  /**
   * An organisation upsert only: the community headcount it writes, which the
   * delivery records for a later dissolution to read.
   */
  organisationHeadcount?: number;
  /** A CRM member upsert only: permitted fields left out because the graph has no value for them. */
  empty?: string[];
}> {
  /*
   * The organisation half, dispatched on the mapping's own subject rather than
   * on anything the caller passes: the mapping decides which vocabulary its
   * pointers name, and it decided that at load.
   */
  if (loaded.mapping.subject === 'activity' && loaded.mapping.sink.kind === 'warehouse')
    throw new SinkConnectionError(
      'Activity warehouse sinks use activity deliveries. Preview a sink backfill, then run it and inspect the sink deliveries.',
    );
  if (loaded.mapping.subject === 'organisation') {
    if (action === 'dissolve') {
      return {
        properties: stampOrganisationWarehouse(
          loaded.mapping,
          dissolveSinkFields(loaded.mapping, subjectId, {
            personal: options.personalOrganisation === true,
          }),
          options.version,
          true,
        ),
      };
    }
    const withheld = new Set<string>();
    const subject = (await renderOrganisationSubjects(tx, [subjectId], { withheld })).get(
      subjectId,
    );
    // The organisations row is gone — dissolved between the sweep and the
    // delivery, or an alias now (ADR 0037) — or it is a one-person
    // organisation the personal-data setting holds back. There is nothing to
    // upsert and `deliverSink` records the empty property object as a skip,
    // never a vendor call; the dissolution behind a gone row is what corrects
    // the far record, and a second person (or the setting) is what sends a
    // withheld one.
    if (subject === undefined)
      return withheld.has(subjectId)
        ? { properties: {}, withheld: 'personal_organisation' }
        : { properties: {} };
    return {
      properties: stampOrganisationWarehouse(
        loaded.mapping,
        // No field-level gate: the personal-data setting decides whether a
        // one-person organisation renders at all (above), never which of a
        // rendered one's fields travel. The mapping's own samples check that
        // the properties are the same with the workspace flag either way.
        applySinkFields(loaded.mapping, subject, {
          includePersonalData: true,
          allow: loaded.sink.fields,
          clearEmpty: isSqlWarehouse(loaded.mapping),
          ...(options.previous !== undefined ? { previous: options.previous } : {}),
        }),
        options.version,
        false,
      ),
      organisationHeadcount: Number(subject.members),
    };
  }
  const markMerges =
    supportsWarehouseMergeMarker(loaded.mapping) && loaded.sink.config.mark_merges === true;
  if (action === 'merge' && supportsWarehouseMergeMarker(loaded.mapping)) {
    if (!markMerges) return { properties: {} };
    return {
      properties: stampWarehouse(
        loaded.mapping,
        retiredWarehouseFields(loaded.mapping, subjectId),
        options.version,
        false,
      ),
    };
  }
  if (action === 'redact') {
    /*
     * `redactSinkFields` rather than a loop of our own, because the recorded
     * samples in the catalogue are evaluated with the same function: "what does
     * an erasure send?" has one answer, and a person can read it without a
     * database. It also matches the key property case-insensitively:
     * Salesforce's key is `ocmgr_member_id__c` and its field's `to` is
     * `OCMGR_Member_Id__c`. Blanking the latter would wipe the external id
     * and leave a Contact we could not find.
     */
    const blanked = redactSinkFields(loaded.mapping, subjectId);
    // SQL erasure must work even if a previously verified table has lost
    // its optional column. Leave that bit untouched: redacted takes priority.
    // S3 writes a complete new line and has no schema dependency.
    return {
      properties: stampWarehouse(
        loaded.mapping,
        blanked,
        options.version,
        true,
        markMerges && loaded.mapping.id === 's3',
      ),
    };
  }
  const includePersonalData = options.includePersonalData ?? (await eventsIncludePersonalData(tx));
  const subject = (await renderSinkSubjects(tx, [subjectId], { includePersonalData })).get(
    subjectId,
  );
  if (subject === undefined) return { properties: {} };
  const apply = (clearEmpty: boolean) =>
    applySinkFields(loaded.mapping, subject, {
      includePersonalData,
      allow: loaded.sink.fields,
      clearEmpty,
      ...(options.previous !== undefined ? { previous: options.previous } : {}),
    });
  const properties = apply(isSqlWarehouse(loaded.mapping));
  return {
    properties: stampWarehouse(loaded.mapping, properties, options.version, false, markMerges),
    subject,
    ...(loaded.mapping.sink.kind === 'crm'
      ? {
          empty: Object.entries(apply(true))
            .filter(([name, value]) => value === null && !Object.hasOwn(properties, name))
            .map(([name]) => name),
        }
      : {}),
  };
}

/**
 * The two columns a warehouse row has that a CRM record does not.
 *
 * ADR 0031 decision 2: a warehouse row carries `member_id` **and** `version`,
 * so a store that can only append still lets its reader take the latest row per
 * member. The version is the event id, which is not an attribute of a person and
 * so has no place in `SINK_SUBJECT_FIELDS` — the engine stamps it rather than a
 * mapping naming it, which is also why a mapping cannot forget to.
 *
 * `redacted` beside it is the tombstone: a blanked row that did not say why
 * could not be told from a row that never arrived, and telling those apart is
 * the whole reason an erasure is delivered rather than the row being deleted.
 *
 * Neither is stamped on a `crm` mapping: a CRM record's version is the record.
 */
export const SINK_VERSION_COLUMN = 'version';

export const SINK_REDACTED_COLUMN = 'redacted';

/**
 * The organisation table's tombstone column, and it is not `redacted`.
 *
 * A member row's `redacted` says "this person asked to be forgotten; drop them
 * from whatever you materialise". A company was never a person and never asked
 * anything: it stopped being derived. Writing that into a column called
 * `redacted` would tell a warehouse reader an erasure had happened, which is a
 * legal claim rather than a fact about a domain going quiet.
 */
export const SINK_DISSOLVED_COLUMN = 'dissolved';

export function stampOrganisationWarehouse(
  mapping: SinkMapping,
  properties: Record<string, unknown>,
  version: string | undefined,
  dissolved: boolean,
): Record<string, unknown> {
  if (mapping.sink.kind !== 'warehouse') return properties;
  return {
    ...properties,
    ...(version === undefined ? {} : { [SINK_VERSION_COLUMN]: version }),
    [SINK_DISSOLVED_COLUMN]: dissolved,
  };
}

export function stampWarehouse(
  mapping: SinkMapping,
  properties: Record<string, unknown>,
  version: string | undefined,
  redacted: boolean,
  markMerges = false,
): Record<string, unknown> {
  if (mapping.sink.kind !== 'warehouse') return properties;
  return {
    ...properties,
    ...(version === undefined ? {} : { [SINK_VERSION_COLUMN]: version }),
    [SINK_REDACTED_COLUMN]: redacted,
    ...(markMerges ? { merged: false } : {}),
  };
}

export function actionFor(mapping: SinkMapping, action: SinkActionName): SinkAction | undefined {
  return mapping.sink.actions[action];
}

export async function pieceContext(
  db: TenantDb,
  workspaceId: string,
  loaded: LoadedSink,
  runtime: SinkRuntime,
  now: () => Date,
  options: {
    requireVerified?: boolean;
    onSnapshot?: (stored: Record<string, string>) => void;
    rejectedCredentials?: Record<string, string>;
    /** The job's: a stopping worker starts no refresh for this delivery. */
    signal?: AbortSignal;
  } = {},
): Promise<ConnectorContext<PieceConfig>> {
  const assertVerified = async () => {
    if (!options.requireVerified) return;
    const current = await db.tenant(workspaceId, (tx) => sinkRow(tx, loaded.sink.id, true));
    // An edit and a subsequent verify can both commit after the claim. A
    // verified new projection cannot authorize the old one.
    if (
      current.verifiedAt === null ||
      (supportsWarehouseMergeMarker(loaded.mapping) &&
        (current.config.mark_merges === true) !== (loaded.sink.config.mark_merges === true))
    )
      throw new SinkNotVerifiedError('The sink connection changed; run sink verify again.');
  };
  await assertVerified();
  const credentials = await resolveConnectionCredentials(
    (fn) => db.tenant(workspaceId, fn),
    loaded.connection,
    runtime.connectorFor,
    {
      ...(options.onSnapshot ? { onSnapshot: options.onSnapshot } : {}),
      ...(options.rejectedCredentials ? { rejectedCredentials: options.rejectedCredentials } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    },
  );
  // Read after the credentials, so it sees any replacement they came from, and a
  // refresh that found a changed account endpoint: that commits its new token and
  // invalidation first, then the delivery is refused here.
  await assertVerified();
  return {
    connectionId: loaded.connection.id,
    ingestRunId: randomUUID(),
    config:
      loaded.mapping.sink.adapter === 'bigquery'
        ? {
            ...BigQueryConnectionConfig.parse(storedConnectorSettings(loaded.connection.config)),
            enabled: true,
          }
        : loaded.mapping.sink.adapter
          ? {
              ...analyticsAdapter(loaded.mapping.sink.adapter).connectionConfig.parse(
                storedConnectorSettings(loaded.connection.config),
              ),
              enabled: true,
            }
          : pieceConfigSchema(loaded.piece).parse(
              storedConnectorSettings(loaded.connection.config),
            ),
    credentials,
    now: () => now().toISOString(),
    pieceStore: {},
  };
}

/** A definitive 401 did not perform the write. Retry it once with a locked refresh. */
export async function invokeSinkWithRefresh(
  ctx: ConnectorContext<PieceConfig>,
  input: SinkInvocation,
  refresh: (rejected: Record<string, string>) => Promise<ConnectorContext<PieceConfig>>,
): Promise<SinkOutcome> {
  const outcome = await invokeSinkAction(ctx, input);
  if (
    input.piece.piece.name !== '@activepieces/piece-salesforce' ||
    outcome.status !== 'skipped' ||
    outcome.code !== 401 ||
    !ctx.credentials.access_token
  )
    return outcome;
  const refreshed = await refresh({ ...ctx.credentials });
  if (ctx.credentials.instance_url !== refreshed.credentials.instance_url)
    throw new SinkNotVerifiedError('The Salesforce instance changed; run sink verify again.');
  // Verification's later schema probes must use the refreshed snapshot too.
  ctx.credentials = refreshed.credentials;
  return invokeSinkAction(ctx, input);
}

/**
 * The subject a delivery row is about, whichever kind it is.
 *
 * One place, because six things in `deliverSink` need it — the advisory lock's
 * key, the ordering scan, the eligibility check, the renderer, the `{key}`
 * token and the log line — and a row that answered differently in two of them
 * would be a delivery serialised against one subject and rendered for another.
 */
export function deliverySubject(row: DeliveryRow): { kind: SinkSubjectKind; id: string } {
  return row.subjectKind === 'organisation'
    ? { kind: 'organisation', id: row.organisationId ?? '' }
    : { kind: 'member', id: row.memberId ?? '' };
}

/** The half of a property set a delivery row may remember. See above. */
export function publicSinkFields(
  mapping: SinkMapping,
  properties: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const vocabulary = sinkSubjectFields(mapping.subject, mapping.sink.kind);
  for (const field of mapping.fields) {
    if (!(field.to in properties)) continue;
    if (vocabulary[field.from.replace(/^\//, '')]?.personal === true) continue;
    out[field.to] = properties[field.to];
  }
  return out;
}

/**
 * The organisation a `sink test` names, by id or by key.
 *
 * The same two spellings `get_organisation` takes, because somebody testing an
 * Account sink has an organisation from `ocmgr organisations list` in front of
 * them and `domain:acme.io` is what it reads like there. A live alias resolves
 * to its canonical organisation (ADR 0037), as it does on every other surface
 * that takes one: testing an alias sends the record the sweep would. A ref that resolves to
 * nothing is `NOT_FOUND` and not a delivery: a test whose subject does not
 * exist must not reach anybody's CRM.
 */
export async function resolveOrganisationRef(tx: TenantTx, ref: string): Promise<string> {
  const [row] = (
    await tx.execute<{ id: string }>(sql`
      select o.id from ${organisations} o
      where o.key = ${resolvedOrganisationKeySql(ref)} and ${organisationReadySql(sql`o.id`)}
      limit 1
    `)
  ).rows;
  if (row === undefined) throw new OrganisationNotFoundError(ref);
  return row.id;
}
