/**
 * `outbound_events`: recording an event, and reading the log back.
 *
 * `recordEvent` is the half every hook calls, and it takes a `TenantTx` rather
 * than a `TenantDb` on purpose — the point of the table is that the row lands
 * in the *same* transaction as the change it describes (see the table's own
 * comment in `@ocmgr/db`). Anything that could take its own transaction
 * would be a hook that can announce a merge that rolled back.
 *
 * The read half is `GET /v1/events`: the same log, for people who would rather
 * poll than run Outpost. That is a deliberate second door — the compose
 * `events` profile is three more containers, and a customer who wants a nightly
 * pull into a warehouse should not have to run RabbitMQ for it.
 */
import {
  eventFilter,
  filterInstant,
  preciseIsoTimestamp,
  type SegmentDefinition,
  segmentDefinitionTree,
} from '@ocmgr/core';
import {
  displayInstant,
  inSet,
  instantKey,
  schema,
  type TenantDb,
  type TenantTx,
  type Tx,
  unnestRows,
} from '@ocmgr/db';
import {
  and,
  asc,
  eq,
  getTableColumns,
  getViewSelectedFields,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import { z } from 'zod';
import { recordingActor } from './actor.js';
import { automaticDeliveryEligible, eventsDeliverySinceIso } from './availability.js';
import { ORGANISATION_IDENTITY_TOPICS, parsePayload, SPEC_VERSION, TOPICS } from './catalogue.js';
import { eventCutoff } from './event-cutoff.js';
import { nextEventId } from './event-id.js';
import { lockPublicationBodies } from './publication-locks.js';
import { fixedPublicationTimestamp } from './publish-stamp.js';

const { outboundEvents, outboundPublications, outboundEventRead, publicationStateColumns } = schema;

/** Delivery adapters needing a Date can still read occurredAt; wire timestamps keep DB precision. */
export const recordedEventColumns = {
  ...getViewSelectedFields(outboundEventRead),
  createdAtIso: instantKey(outboundEventRead.createdAt),
  occurredAtIso: sql<string>`${outboundEventRead.occurredAt}::text`.mapWith((value: string) =>
    preciseIsoTimestamp(value),
  ),
};
const attemptEventColumns = {
  ...getTableColumns(outboundEvents),
  ...publicationStateColumns,
  createdAtIso: instantKey(outboundEvents.createdAt),
  occurredAtIso: sql<string>`${outboundEvents.occurredAt}::text`.mapWith((value: string) =>
    preciseIsoTimestamp(value),
  ),
};
const publicationJoin = and(
  eq(outboundEvents.workspaceId, outboundPublications.workspaceId),
  eq(outboundEvents.id, outboundPublications.id),
);
/** What a hook hands `recordEvent`: everything but the ids the table generates. */
export interface RecordEventInput {
  topic: string;
  /**
   * The payload *without* `specversion`, `event_id`, `workspace_id` and
   * `occurred_at` — those four are the envelope and are filled in here, so a
   * hook cannot get them wrong and a payload cannot claim a different workspace
   * from the transaction that wrote it.
   */
  data: Record<string, unknown>;
  /** UTC ISO text retains source precision on activity.created. */
  occurredAt?: Date | string;
  /**
   * Set by `recordOrganisationEvents` (`@ocmgr/engine`) and by nothing else:
   * that the one-person-organisation gate has been applied to this
   * `organisation.*` payload. The count it needs (staff left out, erased
   * people left out) is the engine's, so the gate cannot live here; what can
   * live here is the refusal of an organisation event that skipped it.
   */
  organisationPrivacy?: 'applied';
  /** Internal erasure evidence, separate from the public event payload. */
  organisationSubjectMemberId?: string;
}

/**
 * An `organisation.*` event recorded without the gate would carry a one-person
 * organisation's name and domain whatever the workspace's personal-data setting
 * says (ADR 0017's 2026-10-27 amendment). Thrown in the transaction making the
 * change, like a payload that does not parse.
 */
function assertOrganisationPrivacy(input: RecordEventInput): void {
  if (ORGANISATION_IDENTITY_TOPICS.includes(input.topic) && input.organisationPrivacy !== 'applied')
    throw new Error(
      `"${input.topic}" must be recorded through recordOrganisationEvents (@ocmgr/engine), which withholds a one-person organisation's name and domain`,
    );
}

export interface RecordedEvent {
  id: string;
  topic: string;
  occurredAt: string;
}

/**
 * Write one event. Returns the id, which is also Outpost's idempotency key.
 *
 * The payload is parsed against the catalogue before it is inserted. A hook
 * that builds the wrong shape fails here, in the transaction that is making the
 * change, rather than in a subscriber's parser next Tuesday — and since the
 * throw rolls the domain change back too, the loud failure is on us rather than
 * on a customer's integration.
 */
export async function recordEvent(tx: TenantTx, input: RecordEventInput): Promise<RecordedEvent> {
  const [recorded] = await recordEvents(tx, [input]);
  return recorded as RecordedEvent;
}

/**
 * Rows in one insert. A bound rather than a tuning knob.
 *
 * `segment.member_entered` is why there is one at all: a hook that hands
 * `evaluateSegmentsFor` two thousand members on a workspace with fifty filter
 * segments produces up to a hundred thousand transitions, and drizzle builds a
 * `values (…), (…)` fragment per row and merges them with a spread — so the
 * unbounded version did not answer "too many parameters", it threw
 * `RangeError: Maximum call stack size exceeded` out of the query builder,
 * inside somebody's ingest transaction, and rolled the ingest back with it.
 *
 * Keep the same five-hundred-row bound even with one array bind per column.
 */
export const EVENT_INSERT_ROWS = 500;

/**
 * Several events at once, in as few inserts as the row count allows.
 *
 * `activity.created` is why the batch exists: a backfill page is a thousand
 * rows, and a thousand round trips inside the transaction that is holding the
 * page would cost more than the ingest it is describing. `EVENT_INSERT_ROWS` is
 * why it is not literally one insert.
 */
export async function recordEvents(
  tx: TenantTx,
  inputs: readonly RecordEventInput[],
): Promise<RecordedEvent[]> {
  if (inputs.length === 0) return [];
  for (const input of inputs) assertOrganisationPrivacy(input);
  inputs = await withEventFilters(tx, inputs);
  const rows = inputs.map((input) => {
    // Without a time of its own, an event happens when it is written: the insert
    // below dates it, by the clock that dates the changes and that an erasure
    // compares it with. Until then the payload has this one, for the parser.
    const at = input.occurredAt;
    const occurredAt =
      at === undefined ? undefined : typeof at === 'string' ? at : at.toISOString();
    const id = nextEventId();
    const payload = parsePayload(input.topic, {
      ...input.data,
      specversion: SPEC_VERSION,
      event_id: id,
      workspace_id: tx.workspaceId,
      occurred_at: occurredAt ?? new Date().toISOString(),
    });
    const actor = recordingActor(input.topic);
    return {
      id,
      topic: input.topic,
      payload,
      occurredAt,
      organisationSubjectMemberId: input.organisationSubjectMemberId,
      actorType: actor.type,
      actorId: actor.id,
      actorClient: actor.clientId,
    };
  });
  const written = new Map<string, string>();
  for (let i = 0; i < rows.length; i += EVENT_INSERT_ROWS) {
    const result = await tx.execute<{
      id: string;
      occurred_at: string;
    }>(sql`insert into outbound_events
      (id, topic, payload, occurred_at, organisation_subject_member_id,
        actor_type, actor_id, actor_client)
      with clock as materialized (select date_trunc('milliseconds', clock_timestamp()) as at)
      select id, topic,
        case when occurred_at is null
          then payload::jsonb || jsonb_build_object('occurred_at', ${displayInstant(sql`clock.at`)})
          else payload::jsonb end,
        coalesce(occurred_at, clock.at), organisation_subject_member_id,
        actor_type, actor_id, actor_client
      from ${unnestRows(rows.slice(i, i + EVENT_INSERT_ROWS), [
        ['id', 'uuid', (row) => row.id],
        ['topic', 'text', (row) => row.topic],
        ['payload', 'text', (row) => JSON.stringify(row.payload)],
        ['occurred_at', 'timestamptz', (row) => row.occurredAt ?? null],
        [
          'organisation_subject_member_id',
          'uuid',
          (row) => row.organisationSubjectMemberId ?? null,
        ],
        ['actor_type', 'text', (row) => row.actorType],
        ['actor_id', 'text', (row) => row.actorId ?? null],
        ['actor_client', 'text', (row) => row.actorClient ?? null],
      ])} cross join clock
      returning id, payload->>'occurred_at' as occurred_at`);
    for (const row of result.rows) written.set(row.id, row.occurred_at);
  }
  return rows.map((r) => ({
    id: r.id,
    topic: r.topic,
    occurredAt: written.get(r.id) as string,
  }));
}

// ---------------------------------------------------------------------------
// Reading the log
// ---------------------------------------------------------------------------

export const EventStatus = z.enum(['pending', 'published', 'failed', 'unpublished']);
export type EventStatus = z.infer<typeof EventStatus>;

export interface OutboundEventView {
  id: string;
  topic: string;
  payload: Record<string, unknown>;
  occurredAt: string;
  /**
   * Where the event sits in the log: opaque, and ordered by when
   * the transaction that recorded it committed. Pass the last one you have
   * processed as `after` to read what was recorded since.
   */
  position: string;
  publishedAt?: string;
  attempts: number;
  lastError?: string;
  status: EventStatus;
}

export interface ListEventsOptions {
  topic_prefix?: string;
  topic?: string;
  status?: EventStatus;
  /** ISO timestamp; a filter: events that occurred after it. Not a cursor. */
  since?: string;
  limit?: number;
  /** Newest first, continuing from a previous page's `nextCursor`. */
  cursor?: string;
  /**
   * Oldest first, everything recorded after this position (an event's
   * `position`, a previous page's `nextCursor`, or `0` for the start of the
   * log). The polling read: it never skips a row and never repeats one.
   */
  after?: string;
}

export interface EventPage {
  eventsDeliverySince: string | null;
  events: OutboundEventView[];
  nextCursor?: string;
}

export const DEFAULT_EVENT_LIMIT = 50;
export const MAX_EVENT_LIMIT = 500;
/** One initial automatic publish and the queue's eight retries. */
export const EVENT_PUBLISH_MAX_ATTEMPTS = 9;
/** Two complete publication chunks per drain page, including owner recovery. */
export const EVENTS_PUBLISH_BATCH_SIZE = 32;

/**
 * A place in the log: `(seq, occurredAt, id)`, where `seq` is the number the
 * recording transaction's `event_commits` row drew at commit, and 0 for rows
 * recorded before migration 0161 (all committed long before anyone could
 * poll for them, so ordering them by time cannot skip one).
 *
 * Why not `occurred_at`: it is the change's time, not the
 * log's. An activity's is its source's timestamp and a merge's is read before
 * its transaction commits, so a poller that remembered the newest one skipped
 * every event recorded afterwards with an older one. `created_at` is no better:
 * a long transaction inserts early and commits late. `seq` is drawn at commit
 * under a per-workspace lock held until the commit is visible, so anything a
 * later read sees sits after everything an earlier read saw.
 *
 * The cursor is the same shape in both directions, so a `nextCursor` from
 * either is a position. A cursor from before 0161 (`<occurredAt>|<id>`) is
 * refused as not one this endpoint issued; the poll starts again from `0` or
 * from the newest event's position.
 */
export interface Position {
  seq: string;
  at: string;
  id: string;
}

const START: Position = {
  seq: '0',
  at: '-infinity',
  id: '00000000-0000-0000-0000-000000000000',
};

function encodePosition(p: Position): string {
  return Buffer.from(`p|${p.seq}|${p.at}|${p.id}`, 'utf8').toString('base64url');
}

const positionId = z.uuid();
const positionTime = z.iso.datetime({ offset: true });

export function decodePosition(cursor: string): Position {
  if (cursor === '0') return START;
  const [tag, seq, at, id, extra] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
  if (
    tag !== 'p' ||
    seq === undefined ||
    !/^(0|[1-9][0-9]{0,18})$/.test(seq) ||
    BigInt(seq) > 9_223_372_036_854_775_807n ||
    at === undefined ||
    id === undefined ||
    extra !== undefined ||
    !positionId.safeParse(id).success ||
    !positionTime.safeParse(at).success ||
    // Postgres has no year zero and rejects offsets beyond 15:59.
    at.startsWith('0000-') ||
    /[+-](?:1[6-9]|2\d):\d\d$/.test(at)
  ) {
    throw new InvalidEventCursorError(cursor);
  }
  // A short fraction or a different UTC offset must compare exactly as it
  // does in the SQL page predicate, including for positionAfter's string sort.
  const utc = filterInstant(at)?.text;
  if (!utc || !/^\d{4}-/.test(utc) || utc.startsWith('0000-') || /\.\d{7}/.test(utc))
    throw new InvalidEventCursorError(cursor);
  return { seq, at: fixedPublicationTimestamp(utc), id: id.toLowerCase() };
}

// Seek the last non-empty commit and just its last event. History (before
// commit tokens) forms a single commit numbered zero.
export async function newestEventPosition(tx: TenantTx) {
  const { rows } = await tx.execute<Position & Record<string, unknown>>(sql`
    select seq::text, id, ${instantKey(sql`occurred_at`)} as at from (
      (select c.seq, e.id, e.occurred_at from event_commits c
       cross join lateral (
         select id, occurred_at from outbound_events
         where workspace_id = c.workspace_id and commit_id = c.id
         order by occurred_at desc, id desc limit 1
       ) e order by c.seq desc limit 1)
      union all
      (select 0, id, occurred_at from outbound_events where commit_id is null
       order by occurred_at desc, id desc limit 1)
    ) latest order by latest.seq desc limit 1`);
  const row = rows[0];
  return row ? { position: encodePosition(row), seq: row.seq } : null;
}

/** Exact committed position, including PostgreSQL microseconds. */
export async function eventPosition(tx: TenantTx, id: string): Promise<string | undefined> {
  const result = await tx.execute<{ seq: string; at: string; id: string }>(sql`
    select coalesce(c.seq, 0)::text as seq,
      ${instantKey(sql`e.occurred_at`)} as at, e.id
    from outbound_events e left join event_commits c on c.workspace_id = e.workspace_id and c.id = e.commit_id
    where e.id = ${id}`);
  const row = result.rows[0];
  return row ? encodePosition(row) : undefined;
}
/** The same precise committed positions as eventPosition, in one read for MCP fan-out. */
export async function eventPositions(tx: TenantTx, ids: string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  const result = await tx.execute<{ seq: string; at: string; id: string }>(sql`
    select coalesce(c.seq, 0)::text as seq,
      ${instantKey(sql`e.occurred_at`)} as at, e.id
    from outbound_events e left join event_commits c on c.workspace_id = e.workspace_id and c.id = e.commit_id
    where e.id = any(${sql.param(ids)}::uuid[])`);
  return new Map(result.rows.map((row) => [row.id, encodePosition(row)]));
}
export function positionAfter(position: string, cursor: string): boolean {
  const a = decodePosition(position),
    b = decodePosition(cursor);
  if (BigInt(a.seq) !== BigInt(b.seq)) return BigInt(a.seq) > BigInt(b.seq);
  if (a.at !== b.at) return a.at > b.at;
  return a.id > b.id;
}

export class InvalidEventCursorError extends Error {
  constructor(
    readonly cursor: string,
    message = 'position is not one this endpoint issued',
  ) {
    super(message);
    this.name = 'InvalidEventCursorError';
  }
}

const ListSince = z.object({
  // Use the same calendar checks and UTC default as activity and segment filters.
  since: z.string().transform((value, ctx) => {
    const instant = filterInstant(value);
    if (instant) return instant.text;
    ctx.addIssue({ code: 'custom', message: 'not an ISO 8601 instant' });
    return z.NEVER;
  }),
});

type EventRow = typeof outboundEvents.$inferSelect & { seq: string; cursorAt: string };

/**
 * The log, newest first with `cursor`, or oldest first after a position with
 * `after`, with a cursor when there is more. Both orders are commit order
 * (`Position`); `since`, `topic` and `status` filter it.
 */
/**
 * The statements one page reads, in the order it reads them: each takes how
 * many rows it may still return. Exported so the plan test can EXPLAIN exactly
 * what `listEvents` runs.
 */
export function eventPageTiers(options: ListEventsOptions = {}): ((want: number) => SQL)[] {
  if (options.cursor !== undefined && options.after !== undefined)
    throw new InvalidEventCursorError(
      options.after,
      'cursor and after are two directions: newest first, or oldest first after a position; pass one',
    );
  if (options.topic !== undefined && options.topic_prefix !== undefined)
    throw new InvalidEventCursorError(
      '',
      'topic and topic_prefix are mutually exclusive; pass one',
    );
  const conditions: SQL[] = [];
  if (options.topic_prefix !== undefined) {
    // Equality is leakproof under RLS and can constrain the topic index;
    // LIKE stays a post-scan filter. The catalogue is the closed topic vocabulary.
    const topics = TOPICS.filter((topic) => topic.startsWith(options.topic_prefix ?? ''));
    conditions.push(
      topics.length
        ? sql`e.topic in (${sql.join(
            topics.map((topic) => sql`${topic}`),
            sql`, `,
          )})`
        : sql`false`,
    );
  }
  if (options.topic !== undefined) conditions.push(sql`e.topic = ${options.topic}`);
  if (options.since !== undefined) {
    // `new Date('yesterday')` is an Invalid Date, whose `toISOString()` throws
    // a RangeError inside the query builder — `INTERNAL`, "a bug in ocmgr",
    // for a caller's typo on all three surfaces. Refused as `USAGE` instead.
    const since = ListSince.parse({ since: options.since }).since;
    conditions.push(sql`e.occurred_at > ${eventCutoff(since, 'floor')}::timestamptz`);
  }
  if (options.status !== undefined) conditions.push(sql`e.status = ${options.status}`);
  const ascending = options.after !== undefined;
  const from =
    options.after !== undefined
      ? decodePosition(options.after)
      : options.cursor !== undefined
        ? decodePosition(options.cursor)
        : undefined;
  const dir = sql.raw(ascending ? 'asc' : 'desc');
  const op = sql.raw(ascending ? '>' : '<');
  const filters = conditions.length === 0 ? sql`true` : sql.join(conditions, sql` and `);
  // Page on the event ledger's own indexes, then read publication state for
  // the page's rows only. Joining the view first makes the planner join every
  // row of the workspace before the top-N sort. A status filter needs the
  // publication row to choose the page, so it reads the view throughout.
  const late = options.status === undefined;
  const source = late ? outboundEvents : outboundEventRead;
  // Preserve PostgreSQL microseconds for the cursor and occurrence time.
  const at = sql`${instantKey(sql`e.occurred_at`)}`;
  const committedPage = (where: SQL, want: number) => sql`
      select e.*, c.seq::text as seq, ${at} as cursor_at
      from event_commits c
      join ${source} e on e.workspace_id = c.workspace_id and e.commit_id = c.id
      where ${filters} ${where}
      order by c.seq ${dir}, e.occurred_at ${dir}, e.id ${dir}
      limit ${want}`;
  const committed = (want: number) =>
    from === undefined || from.seq === '0'
      ? committedPage(sql``, want)
      : /*
         * A position is the rest of its own commit, then every commit after it
         * (newest first: before it). Each half is an index range: the seq
         * bound on `event_commits_workspace_seq_key` (review B-H1), and,
         * inside the position's commit, `(occurred_at, id)` on
         * `outbound_events_commit_idx` after the commit's id (second review
         * L1). One row comparison over all three columns was a filter, and a
         * poller resting inside a 200k-event import scanned it every poll.
         */
        sql`select * from (
          (select e.*, ${from.seq}::text as seq, ${at} as cursor_at
            from ${source} e
            where e.commit_id = (select c.id from event_commits c where c.seq = ${from.seq}::bigint)
              and ${filters}
              and (e.occurred_at, e.id) ${op} (${from.at}::timestamptz, ${from.id}::uuid)
            order by e.occurred_at ${dir}, e.id ${dir}
            limit ${want})
          union all
          (${committedPage(sql`and c.seq ${op} ${from.seq}::bigint`, want)})
        ) page
        order by page.seq::bigint ${dir}, page.occurred_at ${dir}, page.id ${dir}
        limit ${want}`;
  const historical = (want: number) => sql`
      select e.*, '0' as seq, ${at} as cursor_at
      from ${source} e
      where e.commit_id is null and ${filters}
        ${
          from === undefined || from.seq !== '0'
            ? sql``
            : sql`and (e.occurred_at, e.id) ${op} (${from.at}::timestamptz, ${from.id}::uuid)`
        }
      order by e.occurred_at ${dir}, e.id ${dir}
      limit ${want}`;
  // Rows before 0161 sit before every committed one. Newest first reads the
  // committed tier and then the old one; oldest first the other way round. A
  // position in one tier excludes the tier it has already passed.
  // The historical tier is one seq ('0'): order by its own index keys, so
  // the planner keeps the index order and adds no sort.
  const withState =
    (tier: (want: number) => SQL, historicalTier = false) =>
    (want: number): SQL =>
      late
        ? sql`select ${pageWithState}, page.seq, page.cursor_at
            from (${tier(want)}) page
            join ${outboundPublications} p on p.workspace_id = page.workspace_id and p.id = page.id
            order by ${historicalTier ? sql`` : sql`page.seq::bigint ${dir}, `}page.occurred_at ${dir}, page.id ${dir}`
        : tier(want);
  return ascending
    ? [...(from?.seq === '0' ? [withState(historical, true)] : []), withState(committed)]
    : [
        ...(from === undefined || from.seq !== '0' ? [withState(committed)] : []),
        withState(historical, true),
      ];
}

export async function listEvents(
  tx: TenantTx,
  options: ListEventsOptions = {},
): Promise<EventPage> {
  const limit = Math.min(Math.max(options.limit ?? DEFAULT_EVENT_LIMIT, 1), MAX_EVENT_LIMIT);
  const tiers = eventPageTiers(options);
  const raw: Record<string, unknown>[] = [];
  for (const tier of tiers) {
    if (raw.length > limit) continue;
    raw.push(...(await tx.execute<Record<string, unknown>>(tier(limit + 1 - raw.length))).rows);
  }
  const rows = raw.map(toEventRow);
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    eventsDeliverySince: await eventsDeliverySinceIso(tx),
    events: page.map((row) => ({
      id: row.id,
      topic: row.topic,
      payload: row.payload as Record<string, unknown>,
      occurredAt: row.cursorAt.replace(/000Z$/, 'Z'),
      position: encodePosition({ seq: row.seq, at: row.cursorAt, id: row.id }),
      ...(row.publishedAt !== null ? { publishedAt: row.publishedAt.toISOString() } : {}),
      attempts: row.attempts,
      ...(row.lastError !== null ? { lastError: row.lastError } : {}),
      status: EventStatus.parse(row.status),
    })),
    ...(rows.length > limit && last !== undefined
      ? { nextCursor: encodePosition({ seq: last.seq, at: last.cursorAt, id: last.id }) }
      : {}),
  };
}

/**
 * The event page's columns, with publication state from the narrow table: the
 * same shape as `outbound_event_read`, without reading the ledger row twice.
 */
const pageWithState = sql.join(
  Object.entries(getTableColumns(outboundEvents)).map(([key, column]) => {
    const state = publicationStateColumns[key as keyof typeof publicationStateColumns];
    return state ? sql`p.${sql.identifier(state.name)}` : sql`page.${sql.identifier(column.name)}`;
  }),
  sql`, `,
);

/** A raw `select e.*` row in the shape the read needs; snake_case from the driver. */
function toEventRow(r: Record<string, unknown>): EventRow {
  const date = (v: unknown) => (v === null || v === undefined ? null : new Date(v as string));
  return {
    ...(r as object),
    id: r.id as string,
    topic: r.topic as string,
    payload: r.payload,
    occurredAt: date(r.occurred_at) as Date,
    publishedAt: date(r.published_at),
    attempts: Number(r.attempts),
    lastError: (r.last_error as string | null) ?? null,
    status: r.status as string,
    seq: String(r.seq),
    cursorAt: r.cursor_at as string,
  } as EventRow;
}

interface EventReadOptions {
  lockForDelivery?: boolean;
  throughSeq?: string;
  /** Named recovery without an explicit history cutoff. */
  defaultRecovery?: boolean;
  previewSince?: string | undefined;
}

/** One event, or `undefined`. The publish job's read. */
export async function getEvent(
  tx: TenantTx,
  id: string,
  options: EventReadOptions = {},
): Promise<
  | {
      id: string;
      topic: string;
      payload: Record<string, unknown>;
      occurredAt: Date;
      occurredAtIso: string;
      createdAt: Date;
      createdAtIso: string;
      publishedAt: Date | null;
      redactedAt: Date | null;
      attempts: number;
      unpublishedAt: Date | null;
      actorType: string;
      actorId: string | null;
      actorClient: string | null;
    }
  | undefined
> {
  // An id that is not a uuid names no row — and compared with the uuid column
  // it is Postgres's `22P02`, which reads as `DATABASE` ("Postgres is
  // unreachable") for `events publish --id <typo>` on every surface.
  if (!z.guid().safeParse(id).success) return undefined;
  return (await getEventRows(tx, [id], options))[0];
}

/** Read a bounded set of ledger rows with a single ordered lock acquisition. */
export async function getEventRows(
  tx: TenantTx,
  ids: string[],
  { lockForDelivery, throughSeq, defaultRecovery, previewSince }: EventReadOptions = {},
) {
  if (!ids.length) return [];
  // Lock first, then read in a fresh READ COMMITTED statement: the joined
  // publication marker must reflect an erasure we waited for on the body.
  // All delivery paths lock bodies in ascending ID order.
  if (lockForDelivery)
    await tx.execute(sql`select id from outbound_events
      where id = any(${sql.param(ids)}::uuid[]) order by id for share`);
  const rows = await tx
    .select({ ...attemptEventColumns, createdAt: outboundEvents.createdAt })
    .from(outboundEvents)
    .innerJoin(outboundPublications, publicationJoin)
    .where(
      and(
        inArray(outboundEvents.id, ids),
        // A named request also reports events that were already published.
        defaultRecovery
          ? or(
              isNotNull(outboundPublications.publishedAt),
              automaticDeliveryEligible(tx, 'range', previewSince),
            )
          : undefined,
        throughSeq === undefined
          ? undefined
          : sql`coalesce((select seq from event_commits c where c.id = ${outboundEvents.commitId}), 0) <= ${throughSeq}::bigint`,
      ),
    );
  return rows.map((row) => ({
    id: row.id,
    topic: row.topic,
    payload: row.payload as Record<string, unknown>,
    occurredAt: row.occurredAt,
    occurredAtIso: row.occurredAtIso,
    createdAt: row.createdAt,
    createdAtIso: row.createdAtIso,
    publishedAt: row.publishedAt,
    redactedAt: row.redactedAt,
    attempts: row.attempts,
    unpublishedAt: row.unpublishedAt,
    actorType: row.actorType,
    actorId: row.actorId,
    actorClient: row.actorClient,
  }));
}

/**
 * The ids of events not yet published, oldest first.
 *
 * Two callers: the enqueue-only handle a writing process holds, which flushes
 * what its own transaction just committed, and `ocmgr events publish`,
 * which is the recovery path for anything a crash lost between the commit and
 * the enqueue. Ordered oldest-first because a subscriber reading a backlog
 * wants it in the order it happened.
 *
 * `erasuresFirst` puts every pending `member.redacted` ahead of the rest, as
 * a separate pass (so each pass keeps the `created_at` index order). Explicit
 * publication asks for it: while the hosted subscription is paused it defers every non-erasure
 * row it selects, and a batch of `limit` deferred rows in front of an erasure
 * would otherwise be the same batch on every call, so the erasure owed to the
 * person downstream would never be reached. An earlier event
 * about that member is redacted in place by the erasure, so sending the
 * erasure first reveals nothing the later row would.
 */
export async function pendingEventIds(
  tx: TenantTx,
  limit = 500,
  since?: string,
  options: { erasuresFirst?: boolean; throughSeq?: string; previewSince?: string | undefined } = {},
): Promise<string[]> {
  const select = async (n: number, topic?: SQL) =>
    (
      await tx.execute<{ id: string }>(
        pendingReplayQuery(tx, since, options.throughSeq, n, {
          topic,
          previewSince: options.previewSince,
        }),
      )
    ).rows.map((row) => row.id);
  if (!options.erasuresFirst) return select(limit);
  const erasures = await select(limit, eq(outboundPublications.topic, 'member.redacted'));
  if (erasures.length === limit) return erasures;
  return [
    ...erasures,
    ...(await select(limit - erasures.length, ne(outboundPublications.topic, 'member.redacted'))),
  ];
}

/**
 * How many rows `pendingEventIds` would select with no limit: the whole of what
 * one `since` (or the default boundary) reaches, across every batch. A dry run
 * reports it beside the bounded batch, so previewing weeks of history is one
 * call rather than repeated dry runs that all count the same first page.
 */
export async function countPendingEvents(
  tx: TenantTx,
  since?: string,
  throughSeq?: string,
  previewSince?: string,
): Promise<number> {
  const { rows } = await tx.execute<{ n: number }>(
    pendingReplayQuery(tx, since, throughSeq, undefined, { previewSince }),
  );
  return rows[0]?.n ?? 0;
}

// Start with waiting publications and exclude only newer commits. This also
// keeps historical rows with no commit, without walking delivered history.
export function pendingReplayQuery(
  tx: TenantTx,
  since?: string,
  throughSeq?: string,
  limit?: number,
  { topic, previewSince }: { topic?: SQL | undefined; previewSince?: string | undefined } = {},
) {
  const pending = and(
    isNull(outboundPublications.publishedAt),
    since === undefined
      ? automaticDeliveryEligible(tx, 'range', previewSince)
      : sql`${outboundPublications.occurredAt} >= ${eventCutoff(since, 'ceil')}::timestamptz`,
    // With since, either pending or deliberately unpublished rows qualify.
    // Spell out both partial-index predicates for a bitmap OR over a sparse tail.
    since !== undefined && throughSeq !== undefined
      ? sql`(${outboundPublications.unpublishedAt} is null or ${outboundPublications.unpublishedAt} is not null)`
      : undefined,
    topic,
    throughSeq === undefined
      ? undefined
      : sql`not exists (
      select 1 from event_commits c
      join outbound_events e on e.workspace_id = c.workspace_id and e.commit_id = c.id
      where c.workspace_id = ${tx.workspaceId}::uuid and c.seq > ${throughSeq}::bigint
        and e.id = ${outboundPublications.id}
    )`,
  );
  const page = limit === undefined ? sql`` : sql`order by created_at, id limit ${limit}`;
  const columns = limit === undefined ? sql`count(*)::int as n` : sql`id`;
  return sql`select ${columns} from outbound_publications where ${pending} ${page}`;
}

// The remaining count spans the whole pending tail, even on a bounded
// replay. Avoid aggregating already published history just for this field.
export async function remainingPublications(tx: TenantTx) {
  const [row] = await tx
    .select({ pending: sql<number>`count(*)::int` })
    .from(outboundPublications)
    .where(
      and(isNull(outboundPublications.publishedAt), isNull(outboundPublications.unpublishedAt)),
    );
  return row?.pending ?? 0;
}

const automaticReleaseEligible = sql`(outbound_publications.attempts = 0 or outbound_publications.publish_claimed_at is not null)`;

/**
 * A row automatic publishing may claim now: unpublished, not relabelled, not
 * stopped, owned by no job, with attempts left, and either never attempted or
 * released by stale-owner recovery, which keeps the claim time (turning
 * delivery off clears it, and that row stays with explicit recovery).
 *
 * This is the predicate of the partial `outbound_publications_claimable_idx`, word
 * for word and with its constants written into the statement rather than
 * bound, so the planner can prove the index applies whatever plan it caches.
 * Without that index these reads go through `outbound_publications_pending_idx`,
 * which also holds every stopped, exhausted and owned row, and read each one
 * before the first claimable row behind it. The delivery boundary
 * (`automaticDeliveryEligible`) is still each tenant read's own filter: it
 * depends on a setting, and an index predicate cannot.
 */
export const automaticClaimable = sql`outbound_publications.published_at is null and outbound_publications.unpublished_at is null
  and outbound_publications.publish_stopped_at is null and outbound_publications.publish_job_id is null
  and outbound_publications.attempts < ${sql.raw(String(EVENT_PUBLISH_MAX_ATTEMPTS))}
  and ${automaticReleaseEligible}`;

/**
 * Legacy bounded event-ID read across workspaces, retained for inspection and
 * compatibility. Production sweeps use `pendingEventWorkspaces` and drain lanes.
 *
 * A `Tx` rather than a `TenantTx` because there is no tenant: this runs inside
 * `db.eventSweep()`, as `ocmgr_sweeper`, whose SELECT grant is
 * ids, ordering and publish eligibility columns, never payload or error text.
 * Selecting `payload` here would not leak anything — it would fail, and
 * that is the point of the grant being column-scoped rather than a promise
 * about this function.
 *
 * Oldest first, and only before a job claims it. Once a job owns the event,
 * pg-boss owns its pause deferrals, retries and backoff; sweeping it again would
 * enqueue a fresh job while that retry is waiting. Explicit publishing remains the
 * recovery path for exhausted or cancelled jobs.
 */
export async function pendingEventsAcrossWorkspaces(
  tx: Tx,
  limit = 1000,
): Promise<{ workspaceId: string; eventId: string }[]> {
  const rows = await tx
    .select({ workspaceId: outboundPublications.workspaceId, eventId: outboundPublications.id })
    .from(outboundPublications)
    .where(and(automaticClaimable, automaticDeliveryEligible()))
    .orderBy(asc(outboundPublications.createdAt), asc(outboundPublications.id))
    .limit(limit);
  return rows;
}

/**
 * Loose index scan: one seek per workspace in the partial claimable index,
 * never DISTINCT over its backlog. The index holds only what a drain lane
 * could claim, so a workspace whose unpublished rows are all stopped,
 * exhausted or owned costs nothing here and gets no lanes. A dead owner's
 * rows are not lost by that: the sweep reclaims stale owners before it calls
 * this, by its own read, and a released row is claimable again. The one
 * thing the index cannot know is the delivery boundary, so a workspace whose
 * remaining rows predate it is still named until they are relabelled, and its
 * lanes find no work. Only existing sweeper-granted columns are read.
 */
export async function pendingEventWorkspaces(tx: Tx): Promise<{ workspaceId: string }[]> {
  const result = await tx.execute<{ workspace_id: string }>(sql`
    with recursive pending_workspaces(workspace_id) as (
      (select workspace_id from outbound_publications
       where ${automaticClaimable}
       order by workspace_id limit 1)
      union all
      select next.workspace_id from pending_workspaces previous
      cross join lateral (
        select workspace_id from outbound_publications
        where ${automaticClaimable}
          and workspace_id > previous.workspace_id
        order by workspace_id limit 1
      ) next
    ) select workspace_id from pending_workspaces`);
  return result.rows.map((row) => ({ workspaceId: row.workspace_id }));
}

/** Keep Postgres timestamp precision: a JS Date truncates the keyset's microseconds. */
export interface PublishDrainCursor {
  createdAt: string;
  id: string;
}

/** Shared query builder so opt-in EXPLAIN runs the exact production select. */
export function selectPublishDrain(
  tx: TenantTx,
  limit = EVENTS_PUBLISH_BATCH_SIZE,
  after?: PublishDrainCursor,
) {
  return tx
    .select({
      id: outboundPublications.id,
      createdAt: sql<string>`${outboundPublications.createdAt}::text`.as('created_at'),
    })
    .from(outboundPublications)
    .innerJoin(outboundEvents, publicationJoin)
    .where(
      and(
        // Configuration-off releases stay manual; stale-owner releases retain provenance.
        automaticClaimable,
        automaticDeliveryEligible(tx, 'drain'),
        after
          ? sql`(${outboundPublications.createdAt}, ${outboundPublications.id}) > (${after.createdAt}::timestamptz, ${after.id}::uuid)`
          : undefined,
      ),
    )
    .orderBy(asc(outboundPublications.createdAt), asc(outboundPublications.id))
    .limit(limit)
    .for('update', { of: outboundEvents, skipLocked: true });
}

/** Select and claim a fresh drain page atomically; other lanes skip its locks. */
export async function claimPublishDrain(
  tx: TenantTx,
  ownerJobId: string,
  limit = EVENTS_PUBLISH_BATCH_SIZE,
  after?: PublishDrainCursor,
) {
  const candidates = await selectPublishDrain(tx, limit, after);
  const rows = await claimPublishBatch(
    tx,
    candidates.map((row) => row.id),
    ownerJobId,
  );
  const claimed = new Map(rows.map((row) => [row.id, row]));
  return candidates.flatMap((candidate) => {
    const row = claimed.get(candidate.id);
    return row ? [{ ...row, createdAt: candidate.createdAt }] : [];
  });
}

/** Retry the same drain's handoffs before taking new work. Keyset past acknowledged pages. */
export function selectOwnedPublishDrain(tx: TenantTx, ownerJobId: string, after?: string) {
  return tx
    .select({
      id: outboundPublications.id,
      topic: outboundPublications.topic,
      attempts: outboundPublications.attempts,
      claimedAt: outboundPublications.publishClaimedAt,
    })
    .from(outboundPublications)
    .innerJoin(outboundEvents, publicationJoin)
    .where(
      and(
        eq(outboundPublications.publishJobId, ownerJobId),
        isNull(outboundPublications.publishedAt),
        isNull(outboundPublications.publishStoppedAt),
        automaticDeliveryEligible(tx),
        lt(outboundPublications.attempts, EVENT_PUBLISH_MAX_ATTEMPTS),
        after ? sql`${outboundPublications.id} > ${after}::uuid` : undefined,
      ),
    )
    .orderBy(asc(outboundPublications.id))
    .limit(EVENTS_PUBLISH_BATCH_SIZE)
    .for('update', { of: outboundEvents });
}

export async function ownedPublishDrain(tx: TenantTx, ownerJobId: string, after?: string) {
  const candidates = await selectOwnedPublishDrain(tx, ownerJobId, after);
  // Hold the selected page through its refresh: concurrent child adoption must
  // not turn a full page into an empty result and end recovery prematurely.
  // Refresh the original owner's liveness as the explicit-ID path does.
  const rows = await claimPublishBatch(
    tx,
    candidates.map((row) => row.id),
    ownerJobId,
  );
  return rows.sort((a, b) => a.id.localeCompare(b.id));
}

/** A live drain yielding its lane releases only unattempted work, never retry provenance. */
export async function releaseUnattemptedDrain(tx: TenantTx, ids: string[], ownerJobId: string) {
  if (!ids.length) return;
  await lockPublicationBodies(tx, ids);
  await tx
    .update(outboundPublications)
    .set({ publishJobId: null, publishClaimedAt: null })
    .where(
      and(
        inSet(outboundPublications.id, ids, 'uuid'),
        eq(outboundPublications.publishJobId, ownerJobId),
        eq(outboundPublications.attempts, 0),
        isNull(outboundPublications.publishedAt),
      ),
    );
}

function canClaimForOwner(ownerJobId: string) {
  return or(
    eq(outboundPublications.publishJobId, ownerJobId),
    and(isNull(outboundPublications.publishJobId), automaticReleaseEligible),
  );
}

/** Own queue deferrals without spending a vendor attempt. A stale duplicate gets no claim. */
export async function claimAutomaticPublish(tx: TenantTx, id: string, ownerJobId: string) {
  await lockPublicationBodies(tx, [id]);
  const [row] = await tx
    .update(outboundPublications)
    // Every run of the owner — first, pause deferral, retry — refreshes the
    // claim, which is what tells a live owner from a dead one.
    .set({ publishJobId: ownerJobId, publishClaimedAt: sql`now()` })
    .where(
      and(
        eq(outboundPublications.id, id),
        isNull(outboundPublications.publishedAt),
        automaticDeliveryEligible(tx),
        isNull(outboundPublications.publishStoppedAt),
        lt(outboundPublications.attempts, EVENT_PUBLISH_MAX_ATTEMPTS),
        canClaimForOwner(ownerJobId),
      ),
    )
    .returning({ topic: outboundPublications.topic, attempts: outboundPublications.attempts });
  return row;
}

/** A retry child takes the batch's claim exactly once; competing children lose. */
export async function adoptPublishOwner(
  tx: TenantTx,
  id: string,
  batchOwnerId: string,
  childOwnerId: string,
) {
  await lockPublicationBodies(tx, [id]);
  const [row] = await tx
    .update(outboundPublications)
    .set({ publishJobId: childOwnerId, publishClaimedAt: sql`now()` })
    .where(
      and(
        eq(outboundPublications.id, id),
        or(
          eq(outboundPublications.publishJobId, batchOwnerId),
          eq(outboundPublications.publishJobId, childOwnerId),
        ),
        isNull(outboundPublications.publishedAt),
        isNull(outboundPublications.publishStoppedAt),
        automaticDeliveryEligible(tx),
        lt(outboundPublications.attempts, EVENT_PUBLISH_MAX_ATTEMPTS),
      ),
    )
    .returning({ id: outboundPublications.id });
  return row !== undefined;
}

/** One guarded claim for a workspace page; return identifiers/accounting, never payloads. */
export async function claimPublishBatch(tx: TenantTx, ids: string[], ownerJobId: string) {
  if (!ids.length) return [];
  await lockPublicationBodies(tx, ids);
  return tx
    .update(outboundPublications)
    .set({ publishJobId: ownerJobId, publishClaimedAt: sql`now()` })
    .where(
      and(
        inSet(outboundPublications.id, ids, 'uuid'),
        canClaimForOwner(ownerJobId),
        isNull(outboundPublications.publishedAt),
        isNull(outboundPublications.publishStoppedAt),
        automaticDeliveryEligible(tx),
        lt(outboundPublications.attempts, EVENT_PUBLISH_MAX_ATTEMPTS),
      ),
    )
    .returning({
      id: outboundPublications.id,
      topic: outboundPublications.topic,
      attempts: outboundPublications.attempts,
      claimedAt: outboundPublications.publishClaimedAt,
    });
}

export async function ownedPublishState(tx: TenantTx, id: string, ownerJobId: string) {
  const [row] = await tx
    .select({
      attempts: outboundPublications.attempts,
      claimedAt: outboundPublications.publishClaimedAt,
    })
    .from(outboundPublications)
    .where(
      and(
        eq(outboundPublications.id, id),
        eq(outboundPublications.publishJobId, ownerJobId),
        isNull(outboundPublications.publishedAt),
        isNull(outboundPublications.publishStoppedAt),
        lt(outboundPublications.attempts, EVENT_PUBLISH_MAX_ATTEMPTS),
      ),
    );
  return row;
}

/**
 * The owner's job is ending without a delivery service and will not run again,
 * so it lets go of its event. Turning delivery off must not strand a claimed
 * event that has never been attempted: with no owner and no attempt, the sweep
 * offers it again when delivery returns. An attempted event is not swept again
 * (release clears the claim timestamp used to recognize stale-owner recovery) and keeps
 * explicit recovery — which must not then be told that a live automatic job
 * still owns it (`ownedByLivePublishJob`), for up to three hours, when that job
 * has completed.
 */
export async function releasePublishOwner(tx: TenantTx, id: string, ownerJobId: string) {
  await lockPublicationBodies(tx, [id]);
  await tx
    .update(outboundPublications)
    .set({ publishJobId: null, publishClaimedAt: null })
    .where(
      and(
        eq(outboundPublications.id, id),
        eq(outboundPublications.publishJobId, ownerJobId),
        isNull(outboundPublications.publishedAt),
      ),
    );
}

/**
 * How long an owner may go without claiming its row before it is presumed
 * dead. Every run of the owning publish or batch job refreshes the claim: its
 * pause deferrals come back within fifteen minutes, and its retries within the
 * backoff https://ocmgr.com/docs/events/operations quotes — 42–85 minutes for all eight together, the
 * longest single wait under 45. Three hours is safely beyond any of them.
 */
export const PUBLISH_OWNER_STALE_MINUTES = 180;

/**
 * Owned, nonterminal, below the attempt limit, and unclaimed for longer than any
 * live owner goes between runs, including a batch that exhausted its handoff
 * retries. Before migration 0126 a claim had no
 * timestamp, and `created_at` stands in for it.
 *
 * `unpublished_at is null` changes nothing about which rows match — marking a
 * row unpublished drops its owner, and an attempt clears the label — but it is
 * what lets `events.sweep`'s every-minute read use the partial
 * `outbound_publications_pending_idx` instead of walking the whole event history.
 */
export const staleUnattemptedOwner = and(
  isNull(outboundPublications.publishedAt),
  isNull(outboundPublications.unpublishedAt),
  isNotNull(outboundPublications.publishJobId),
  isNull(outboundPublications.publishStoppedAt),
  lt(outboundPublications.attempts, EVENT_PUBLISH_MAX_ATTEMPTS),
  sql`coalesce(${outboundPublications.publishClaimedAt}, ${outboundPublications.createdAt})
    < now() - make_interval(mins => ${PUBLISH_OWNER_STALE_MINUTES})`,
);

/**
 * Owned by an automatic `events.publish` job that can still attempt it: not
 * stopped, not out of attempts, and claimed within the stale bound. Explicit
 * recovery leaves such a row to its owner rather than attempting it beside the
 * owner's own retry. An owner past the bound, stopped or
 * exhausted is exactly what explicit recovery exists for.
 */
export const ownedByLivePublishJob = sql`(${outboundPublications.publishJobId} is not null
  and ${outboundPublications.publishStoppedAt} is null
  and ${outboundPublications.attempts} < ${EVENT_PUBLISH_MAX_ATTEMPTS}
  and coalesce(${outboundPublications.publishClaimedAt}, ${outboundPublications.createdAt})
    >= now() - make_interval(mins => ${PUBLISH_OWNER_STALE_MINUTES}))`;

/** Whether {@link ownedByLivePublishJob} holds for one row now. */
export async function isOwnedByLivePublishJob(tx: TenantTx, id: string): Promise<boolean> {
  const [row] = await tx
    .select({ owned: sql<boolean>`${ownedByLivePublishJob}` })
    .from(outboundPublications)
    .where(eq(outboundPublications.id, id))
    .limit(1);
  return row?.owned === true;
}

/** The workspaces holding such rows, for `events.sweep`'s restricted role. Ids only. */
export async function workspacesWithStalePublishOwners(tx: Tx, limit = 100): Promise<string[]> {
  const rows = await tx
    .selectDistinct({ workspaceId: outboundPublications.workspaceId })
    .from(outboundPublications)
    .where(staleUnattemptedOwner)
    .limit(limit);
  return rows.map((r) => r.workspaceId);
}

/**
 * Release a dead owner's unfinished rows so the sweep offers them again.
 * Nothing is attempted here. A presumed-dead owner that was only late (every
 * worker down for hours) is harmless: a claim is exclusive, so it and the
 * sweep's new job cannot both own the row, and one of them publishes it.
 */
export async function reclaimStalePublishOwners(tx: TenantTx, limit = 1000): Promise<number> {
  const candidates = await tx
    .select({ id: outboundPublications.id })
    .from(outboundPublications)
    .where(staleUnattemptedOwner)
    .orderBy(asc(outboundPublications.createdAt), asc(outboundPublications.id))
    .limit(limit);
  const ids = candidates.map((row) => row.id);
  if (!ids.length) return 0;
  await lockPublicationBodies(tx, ids);
  const rows = await tx
    .update(outboundPublications)
    .set({
      publishJobId: null,
      publishClaimedAt: sql`case when ${outboundPublications.attempts} = 0 then null else coalesce(${outboundPublications.publishClaimedAt}, ${outboundPublications.createdAt}) end`,
    })
    .where(and(staleUnattemptedOwner, inSet(outboundPublications.id, ids, 'uuid')))
    .returning({ id: outboundPublications.id });
  return rows.length;
}

/**
 * Give the sweep back what a dead owner was holding: unfinished rows an
 * automatic job claimed, whose owner has not claimed
 * them for {@link PUBLISH_OWNER_STALE_MINUTES}. The restricted role finds the
 * workspaces; the release runs in each workspace's own transaction. Returns how
 * many rows were released.
 */
export async function reclaimStalePublishOwnersAcrossWorkspaces(db: TenantDb): Promise<number> {
  let released = 0;
  for (const id of await db.sweeper((tx) => workspacesWithStalePublishOwners(tx))) {
    released += await db.tenant(id, (tx) => reclaimStalePublishOwners(tx));
  }
  return released;
}

/** Outpost accepted it. Idempotent: publishing twice does not move the timestamp. */
export async function markPublished(tx: TenantTx, id: string, now: Date) {
  const locked = publicationLocks(tx, [id]);
  const [row] = await tx
    .with(locked)
    .update(outboundPublications)
    .set(publishedUpdate(now))
    .where(
      and(
        inArray(outboundPublications.id, tx.select({ id: locked.id }).from(locked)),
        isNull(outboundPublications.publishedAt),
      ),
    )
    .returning({
      redactedAt: sql<Date | null>`(select ${locked.redactedAt} from ${locked}
      where ${locked.id} = ${outboundPublications.id})`,
    });
  return row;
}

function publishedUpdate(now: Date | SQL) {
  return {
    publishedAt: now,
    lastError: null,
    publishStoppedAt: null,
    publishJobId: null,
    publishClaimedAt: null,
    unpublishedAt: null,
  };
}

/** Same markPublished fields and publishedAt guard, paired timestamps via unnest. */
export async function markPublishedChunk(
  tx: TenantTx,
  rows: { id: string; at: Date }[],
  lockIds = rows.map((row) => row.id),
) {
  if (!rows.length) return [];
  // Lock failures too before any result is written: the old result loop held
  // the whole chunk in id order. Splitting successes/failures must not invert
  // that order against another result writer or erasure.
  const locked = publicationLocks(tx, lockIds);
  return tx
    .with(locked)
    .update(outboundPublications)
    .set(publishedUpdate(sql`settled.at`))
    .from(sql`unnest(${sql.param(rows.map((r) => r.id))}::uuid[],
      ${sql.param(rows.map((r) => r.at.toISOString()))}::timestamptz[]) as settled(id, at)`)
    .where(
      and(
        inArray(outboundPublications.id, tx.select({ id: locked.id }).from(locked)),
        sql`${outboundPublications.id} = settled.id`,
        isNull(outboundPublications.publishedAt),
      ),
    )
    .returning({
      id: outboundPublications.id,
      redactedAt: sql<Date | null>`(select ${locked.redactedAt} from ${locked}
      where ${locked.id} = ${outboundPublications.id})`,
    });
}

/** Retryable errors preserve a previous stop timestamp, just like markFailed. */
export async function markFailedChunk(
  tx: TenantTx,
  rows: { id: string; error: string; stoppedAt?: Date }[],
) {
  if (!rows.length) return [];
  const locked = publicationLocks(
    tx,
    rows.map((row) => row.id),
  );
  return tx
    .with(locked)
    .update(outboundPublications)
    .set({
      lastError: sql`failed.error`,
      publishStoppedAt: sql`coalesce(failed.stopped_at, ${outboundPublications.publishStoppedAt})`,
    })
    .from(sql`unnest(${sql.param(rows.map((r) => r.id))}::uuid[],
      ${sql.param(rows.map((r) => r.error.slice(0, 2000)))}::text[],
      ${sql.param(rows.map((r) => r.stoppedAt?.toISOString() ?? null))}::timestamptz[]) as failed(id, error, stopped_at)`)
    .where(
      and(
        inArray(outboundPublications.id, tx.select({ id: locked.id }).from(locked)),
        sql`${outboundPublications.id} = failed.id`,
        isNull(outboundPublications.publishedAt),
      ),
    )
    .returning({ id: outboundPublications.id });
}

/**
 * It did not work. The reason only — `markAttempted` has already counted the
 * try, because it runs *before* the network call and this runs after one that
 * may never have returned.
 */
export async function markFailed(tx: TenantTx, id: string, error: string, stoppedAt?: Date) {
  await lockPublicationBodies(tx, [id]);
  const [row] = await tx
    .update(outboundPublications)
    .set({ lastError: error.slice(0, 2000), ...(stoppedAt ? { publishStoppedAt: stoppedAt } : {}) })
    .where(and(eq(outboundPublications.id, id), isNull(outboundPublications.publishedAt)))
    .returning({ id: outboundPublications.id });
  return row !== undefined;
}

/** Atomically reserve an attempt before calling; zero means no longer eligible. */
export async function markAttempted(
  tx: TenantTx,
  id: string,
  automaticJobId?: string,
  since?: string,
  firstAttemptOnly = false,
): Promise<number> {
  const locked = publicationLocks(tx, [id]);
  const [row] = await tx
    .with(locked)
    .update(outboundPublications)
    .set(attemptUpdate(tx, automaticJobId))
    .where(
      attemptPredicate(
        tx,
        inArray(outboundPublications.id, tx.select({ id: locked.id }).from(locked)),
        automaticJobId,
        since,
        firstAttemptOnly,
      ),
    )
    .returning({ attempts: outboundPublications.attempts });
  return row?.attempts ?? 0;
}

function attemptUpdate(tx: TenantTx, automaticJobId?: string) {
  return {
    attempts: sql`${outboundPublications.attempts} + 1`,
    unpublishedAt: null,
    // The unpublished label's reason goes with the label: a process that
    // dies mid-call must not leave a failed row whose error describes the
    // label rather than an attempt. A real failure's reason is
    // kept until this attempt's outcome replaces it.
    lastError: sql`case when ${outboundPublications.unpublishedAt} is null then ${outboundPublications.lastError} end`,
    ...(automaticJobId === undefined
      ? {
          // A person's try at an event automatic publishing still had to send
          // must not take it away: spent and unowned, it would never be offered
          // again if this call failed. The claim time keeps it claimable, as
          // stale-owner recovery does. Stopped and replayed rows stay manual,
          // and so do events from before delivery was set up, once it is
          // known when that was.
          publishClaimedAt: sql`case when ${automaticClaimable} and (${automaticDeliveryEligible(tx)}) is not false
            then coalesce(${outboundPublications.publishClaimedAt}, now())
            else ${outboundPublications.publishClaimedAt} end`,
        }
      : { publishJobId: automaticJobId, publishClaimedAt: sql`now()` }),
  };
}

function attemptPredicate(
  tx: TenantTx,
  ids: SQL,
  automaticJobId?: string,
  since?: string,
  firstAttemptOnly = false,
) {
  return and(
    ids,
    isNull(outboundPublications.publishedAt),
    ...(firstAttemptOnly ? [eq(outboundPublications.attempts, 0)] : []),
    ...(automaticJobId !== undefined
      ? [
          automaticDeliveryEligible(tx),
          isNull(outboundPublications.publishStoppedAt),
          lt(outboundPublications.attempts, EVENT_PUBLISH_MAX_ATTEMPTS),
          or(
            isNull(outboundPublications.publishJobId),
            eq(outboundPublications.publishJobId, automaticJobId),
          ),
        ]
      : [
          since === undefined
            ? automaticDeliveryEligible(tx)
            : sql`${outboundPublications.occurredAt} >= ${eventCutoff(since, 'ceil')}::timestamptz`,
          // Rechecked under the row lock: a job that claimed the row after
          // recovery looked at it keeps it.
          sql`not ${ownedByLivePublishJob}`,
        ]),
  );
}

function publicationLocks(tx: TenantTx, ids: string[]) {
  return tx.$with('publication_locked').as(
    tx
      .select({ id: outboundEvents.id, redactedAt: outboundEvents.redactedAt })
      .from(outboundEvents)
      .where(sql`${outboundEvents.id} = any(${sql.param(ids)}::uuid[])`)
      .orderBy(asc(outboundEvents.id))
      .for('update'),
  );
}

/** One statement reserves first attempts and reads only the rows it updated. */
export async function attemptPublishChunk(tx: TenantTx, ids: string[], owner: string) {
  if (!ids.length) return [];
  // Only body fields: no legacy publication columns in the locking read.
  const bodyColumns = {
    id: outboundEvents.id,
    workspaceId: outboundEvents.workspaceId,
    topic: outboundEvents.topic,
    actorType: outboundEvents.actorType,
    actorClient: outboundEvents.actorClient,
    actorId: outboundEvents.actorId,
    payload: outboundEvents.payload,
    organisationSubjectMemberId: outboundEvents.organisationSubjectMemberId,
    creationIdentityId: outboundEvents.creationIdentityId,
    activityId: outboundEvents.activityId,
    redactedAt: outboundEvents.redactedAt,
    occurredAt: outboundEvents.occurredAt,
    createdAt: outboundEvents.createdAt,
    commitId: outboundEvents.commitId,
  };
  const locked = tx.$with('publication_locked').as(
    tx
      .select(bodyColumns)
      .from(outboundEvents)
      .where(sql`${outboundEvents.id} = any(${sql.param(ids)}::uuid[])`)
      .orderBy(asc(outboundEvents.id))
      .for('update'),
  );
  // Read the body FROM the locking CTE. A separate join to outbound_events
  // could read the pre-erasure snapshot even after the CTE waited for erasure.
  const lockedColumns = Object.fromEntries(
    Object.keys(bodyColumns).map((key) => [key, locked[key as keyof typeof bodyColumns]]),
  ) as { [K in keyof typeof bodyColumns]: (typeof locked)[K] };
  // The CTE locks in the same id order as the old loop (including ineligible
  // rows). The UPDATE shares markAttempted's fields and predicates, with
  // automatic owner, no since, firstAttemptOnly=true. RETURNING sees the row
  // after any erasure we waited for, not a payload from the statement snapshot.
  // Its UPDATE lock is stronger than getEvent(lockForDelivery)'s SHARE lock.
  // publishedAt IS NULL is in the shared predicate; no returned row means continue.
  const rows = await tx
    .with(locked)
    .update(outboundPublications)
    .set(attemptUpdate(tx, owner))
    .from(locked)
    .where(
      and(
        // Expose both primary-key bounds on the UPDATE target itself. RLS
        // still applies; the join still requires a body locked by this CTE.
        eq(outboundPublications.workspaceId, tx.workspaceId),
        eq(locked.workspaceId, outboundPublications.workspaceId),
        eq(locked.id, outboundPublications.id),
        attemptPredicate(
          tx,
          // FROM already proves locked membership; avoid a second CTE semijoin.
          sql`${outboundPublications.id} = any(${sql.param(ids)}::uuid[])`,
          owner,
          undefined,
          true,
        ),
      ),
    )
    .returning({
      ...lockedColumns,
      ...publicationStateColumns,
      createdAtIso: instantKey(locked.createdAt),
      occurredAtIso: sql<string>`${locked.occurredAt}::text`.mapWith((value: string) =>
        preciseIsoTimestamp(value),
      ),
    });
  return rows.map((row) => ({ ...row, payload: row.payload as Record<string, unknown> }));
}

/** Compact publication state, independent of event-list filters and payloads. */
export const EventBacklog = z.object({
  pending: z
    .number()
    .int()
    .nonnegative()
    .describe(
      'All events awaiting service acceptance, including failures and stopped publication; excludes unpublished history.',
    ),
  failedRetrying: z
    .number()
    .int()
    .nonnegative()
    .describe('Failed events still owned by a live automatic publication job.'),
  stopped: z
    .number()
    .int()
    .nonnegative()
    .describe(
      'Events needing explicit recovery: permanent refusals, exhausted attempts or attempted events without a live owner.',
    ),
  unpublished: z
    .number()
    .int()
    .nonnegative()
    .describe('Retained history requiring explicit since replay.'),
  oldestPendingSeconds: z
    .number()
    .int()
    .nonnegative()
    .nullable()
    .describe(
      'Age since recording of the oldest pending event, not its source occurrence time. Null when none.',
    ),
});

/**
 * Only the outstanding tail is visited via outbound_publications_pending_idx; history
 * uses outbound_publications_unpublished_idx. Never scan published payload history.
 * Keep the partial-index predicates literal so PostgreSQL can prove eligibility.
 * One statement gives both aggregates the same snapshot, under tenant RLS.
 */
export async function eventBacklog(tx: TenantTx): Promise<z.infer<typeof EventBacklog>> {
  const [row] = await tx
    .select({
      pending: sql<number>`count(*)::int`,
      failedRetrying: sql<number>`count(*) filter (where last_error is not null and attempts > 0 and ${ownedByLivePublishJob})::int`,
      stopped: sql<number>`count(*) filter (where publish_stopped_at is not null
      or attempts >= ${EVENT_PUBLISH_MAX_ATTEMPTS}
      or (attempts > 0 and not ${ownedByLivePublishJob}))::int`,
      oldestPendingSeconds: sql<
        number | null
      >`greatest(0, extract(epoch from (now() - min(created_at)))::int)`,
      unpublished: sql<number>`(select count(*)::int from outbound_publications
      where workspace_id = ${tx.workspaceId} and published_at is null and unpublished_at is not null)`,
    })
    .from(outboundPublications)
    .where(
      and(
        eq(outboundPublications.workspaceId, tx.workspaceId),
        sql`published_at is null and unpublished_at is null`,
      ),
    );
  // PostgreSQL greatest ignores null; an empty tail must still report no age.
  if (!row) throw new Error('Publication backlog aggregate returned no row');
  return { ...row, oldestPendingSeconds: row.pending ? row.oldestPendingSeconds : null };
}

export interface EventCounts {
  unpublished: number;
  oldestWaitingSeconds: number | null;
  /** Earliest occurrence of any event still waiting, including failures and held history. */
  oldestWaitingOccurredAt: string | null;
  total: number;
  pending: number;
  failed: number;
  /** Oldest pending event's recorded age, excluding history held for replay. */
  oldestPendingSeconds: number | null;
}

/** What `/v1/ops` reports: is anything stuck, and for how long. */
export async function eventCounts(tx: TenantTx): Promise<EventCounts> {
  const [row] = await tx
    .select({
      total: sql<number>`count(*)::int`,
      unpublished: sql<number>`count(*) filter (where published_at is null and unpublished_at is not null)::int`,
      oldestWaitingOccurredAt: displayInstant(
        sql`min(occurred_at) filter (where published_at is null)`,
      ),
      oldestWaiting: sql<
        number | null
      >`extract(epoch from (now() - min(created_at) filter (where published_at is null)))::int`,
      pending: sql<number>`count(*) filter (where published_at is null and unpublished_at is null)::int`,
      failed: sql<number>`count(*) filter (where published_at is null and unpublished_at is null and last_error is not null)::int`,
      oldest: sql<
        number | null
      >`extract(epoch from (now() - min(created_at) filter (where published_at is null and unpublished_at is null)))::int`,
    })
    .from(outboundPublications);
  return {
    total: row?.total ?? 0,
    unpublished: row?.unpublished ?? 0,
    oldestWaitingSeconds: row?.oldestWaiting ?? null,
    oldestWaitingOccurredAt: row?.oldestWaitingOccurredAt ?? null,
    pending: row?.pending ?? 0,
    failed: row?.failed ?? 0,
    oldestPendingSeconds: row?.oldest ?? null,
  };
}

/** Batch saved context once per event batch, including merge and explicit transitions. */
export async function withEventFilters(
  tx: TenantTx,
  inputs: readonly RecordEventInput[],
): Promise<RecordEventInput[]> {
  const filters = new Map<string, unknown>();
  for (const organisation of [false, true]) {
    const topics = organisation
      ? ['organisation_set.entered', 'organisation_set.left']
      : ['segment.member_entered', 'segment.member_left'];
    const key = organisation ? 'organisation_set_id' : 'segment_id';
    const table = organisation ? schema.organisationSets : schema.segments;
    const ids = [
      ...new Set(inputs.filter((i) => topics.includes(i.topic)).map((i) => String(i.data[key]))),
    ];
    for (let offset = 0; offset < ids.length; offset += EVENT_INSERT_ROWS) {
      const rows = await tx
        .select({
          id: table.id,
          definition: organisation ? schema.organisationSets.filter : schema.segments.definition,
        })
        .from(table)
        .where(inArray(table.id, ids.slice(offset, offset + EVENT_INSERT_ROWS)));
      for (const row of rows)
        filters.set(
          row.id,
          eventFilter(
            organisation
              ? row.definition
              : segmentDefinitionTree(row.definition as SegmentDefinition | null),
            organisation,
          ),
        );
    }
  }
  return inputs.map((input) => {
    const org = input.topic.startsWith('organisation_set.');
    const id = input.data[org ? 'organisation_set_id' : 'segment_id'];
    if (
      ![
        'organisation_set.entered',
        'organisation_set.left',
        'segment.member_entered',
        'segment.member_left',
      ].includes(input.topic) ||
      !filters.has(String(id))
    )
      return input;
    return {
      ...input,
      data: {
        ...input.data,
        [org ? 'organisation_set_filter' : 'segment_filter']: filters.get(String(id)),
      },
    };
  });
}
