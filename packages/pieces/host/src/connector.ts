import { createHash } from 'node:crypto';
import {
  applyJson,
  configureMapping,
  datetime,
  jsonPointer,
  lastSegment,
  type Mapping,
  type PieceHeader,
  reviewedPattern,
} from '@ocmgr/connector-catalogue';
import {
  authenticatesByUrlSecret,
  type BackfillPage,
  type CommunityEvent,
  type Connector,
  ConnectorCheckpointError,
  type ConnectorContext,
  ConnectorRateLimitError,
  CRM_CLEAR_MODE_KEY,
  CrmClearMode,
  DATABASE_REFUSED_MESSAGE,
  filterInstant,
  IngestValidationError,
  PIECE_GATEWAY_SECRET_MIN_LENGTH,
  PieceCredentialError,
  SHORT_URL_SECRET_MESSAGE,
  urlSecretTooShort,
  type VerifyResult,
  verificationFailure,
  verificationGuidance,
} from '@ocmgr/core';
import { z } from 'zod';
import { currentCalendlyEvent, listedCalendlyEventId } from './calendly-events.js';
import { requireCalendlyAccount, resolveCalendlySetup } from './calendly-setup.js';
import { PIECE_READ_DEADLINE_MS, PIECE_WEBHOOK_ADMISSION_MS } from './capacity.js';
import type { PieceMapping } from './catalogue.js';
import { HubSpotPropertyMap, hubSpotBackfill, hubSpotWebhook } from './hubspot.js';
import { redditTreePage } from './reddit.js';
import {
  callPiece,
  isPieceCapacityError,
  PIECE_BUSY_MESSAGE,
  type PieceConfig,
  PieceHttpError,
  PieceReadError,
  type PieceRuntime,
  pieceFailureDetails,
  readRetryAfterSeconds,
  substitute,
} from './runtime.js';
import { s3Destination } from './s3.js';
import {
  TypeformOverrides,
  typeformAllBackfill,
  typeformAllWebhook,
  typeformCoverage,
  typeformRequest,
} from './typeform-all.js';
import { discoverTypeform } from './typeform-discovery.js';
import { SIGNING_KEY_MIN_LENGTH, verifyWebhookSignature } from './webhook-signature.js';
import { zoomEventsPage } from './zoom-events.js';
import {
  historicalWebinars,
  requireWebinarInstanceScope,
  zoomWebinarInstancesPage,
} from './zoom-webinar-instances.js';

export const PieceCursor = z.strictObject({
  step: z.number().int().min(0),
  cursor: z.unknown().optional(),
  scope: z.string().optional(),
  proof: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});
type Cursor = z.infer<typeof PieceCursor>;
type Recipe = PieceHeader['backfill'][number];

/** Object property order is not an import setting; array/recipe order is. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, child]) => [key, canonical(child)]),
    );
  return value;
}

/** The connector scope covers settings and recipe. The workspace proof also covers position. */
export function pieceCursorMessage(
  connectionId: string,
  generation: number,
  position: Cursor,
): string {
  const { proof: _proof, ...cursor } = position;
  return JSON.stringify(canonical([connectionId.toLowerCase(), generation, cursor]));
}

function backfillScope(mapping: PieceMapping, config: PieceConfig): string {
  // Requests, auth and record interpretation read placeholders from declared
  // props. Subscription-only inputs (e.g. Calendly scope) do not change a walk.
  const inputs = new Set(
    [
      ...JSON.stringify({
        backfill: mapping.piece.backfill,
        auth: mapping.piece.auth_props,
        streams: mapping.streams,
      }).matchAll(/\{([A-Za-z][A-Za-z0-9_]*)\}/g),
    ].map((match) => match[1]),
  );
  const settings = Object.fromEntries(
    Object.keys(mapping.piece.props)
      .filter((name) => inputs.has(name))
      .map((name) => [name, config[name]]),
  );
  if (mapping.id === 'zoom') {
    settings.product = config.product ?? 'webinars';
    settings.webinar_attendance = config.webinar_attendance ?? 'latest';
  }
  if (mapping.id === 'hubspot') settings.hubspotProperties = config.hubspotProperties;
  if (mapping.id === 'typeform') {
    settings.form_mode = config.form_mode ?? 'single';
    settings.form_overrides = config.form_overrides;
  }
  return createHash('sha256')
    .update(
      JSON.stringify(
        canonical({
          config: settings,
          id: mapping.id,
          version: mapping.version,
          streams: mapping.streams,
          piece: {
            name: mapping.piece.name,
            version: mapping.piece.version,
            backfill: mapping.piece.backfill,
            events: mapping.piece.events,
          },
        }),
      ),
    )
    .digest('hex');
}

/**
 * Every reviewed pattern (config props, fan-out ids, subscription ids) is
 * matched against the whole value, compiled as `^(?:…)$` by the catalogue's
 * own reviewedPattern. The wrap makes an alternation such as
 * `^[0-9]+|me$` anchored; it cannot narrow an alternative that matches
 * anything alone (`^[0-9]+|.*$`), which the loader refuses instead
 * (refusesDotSegments).
 */
export { reviewedPattern };
export function pieceConfigSchema(mapping: PieceMapping) {
  const shape: Record<string, z.ZodType> = {
    connector: z.literal(`piece:${mapping.id}`).optional(),
    enabled: z.boolean().default(true),
  };
  if (mapping.id === 'hubspot') {
    shape.hubspotProperties = HubSpotPropertyMap.prefault({});
    shape.hubspotPortalId = z.string().regex(/^\d+$/).optional();
    // How reads project, not what they read: not part of the mapping fingerprint.
    shape[CRM_CLEAR_MODE_KEY] = CrmClearMode.optional();
  }
  // Whose OAuth app connects it: the instance's (ADR 0026) or the customer's own.
  if (mapping.id === 'calendly') shape.app = z.literal('instance').optional();
  if (mapping.id === 'hubspot' || mapping.id === 'typeform' || mapping.id === 'google-sheets')
    shape.app = z.enum(['instance', 'customer']).optional();
  if (mapping.id === 'posthog') {
    shape.presenceEnabled = z.boolean().default(false);
    shape.presenceHost = z.string().min(1).max(253).optional();
  }
  for (const [name, input] of Object.entries(mapping.piece.props)) {
    const field = mapping.piece.setup.inputs.find((setup) => setup.name === name);
    const expected = field?.description ?? field?.label;
    let value: z.ZodType = z
      .string()
      .min(1)
      .max(256)
      .refine(
        (v) =>
          (!input.pattern || reviewedPattern(input.pattern).test(v)) &&
          (!input.values || input.values.includes(v)),
        expected === undefined
          ? 'This value is not accepted.'
          : `This value is not accepted. Expected: ${expected}`,
      );
    if (input.default !== undefined) value = value.default(input.default);
    else if (
      !input.required ||
      (mapping.id === 'calendly' && ['user', 'organization'].includes(name))
    )
      value = value.optional();
    shape[name] = value;
  }
  if (mapping.id === 'typeform') shape.form_overrides = TypeformOverrides.optional();
  return z.strictObject(shape).superRefine((config, ctx) => {
    if (mapping.id === 's3') {
      const target = s3Destination.safeParse(config);
      if (!target.success)
        for (const { path, message } of target.error.issues)
          ctx.addIssue({ code: 'custom', path, message });
    }
    // An instance connection exists before consent supplies these IDs. Personal
    // tokens still resolve them before creation or require explicit values.
    if (mapping.id === 'calendly' && config.app !== 'instance')
      for (const name of ['user', 'organization'])
        if (config[name] === undefined)
          ctx.addIssue({
            code: 'custom',
            path: [name],
            message: `Calendly ${name} is required; resolve it with a personal token or supply its URI.`,
          });
    if (
      mapping.id === 'snowflake' &&
      typeof config.organisations_table === 'string' &&
      config.organisations_table.toUpperCase() ===
        String(config.table ?? 'OCMGR_MEMBERS').toUpperCase()
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['organisations_table'],
        message:
          'organisations_table must differ from the members table. Use a separate table with an organisation_id key.',
      });
    }
    if (
      mapping.id === 'typeform' &&
      config.form_mode === 'all' &&
      (config.form_id !== undefined ||
        config.email_field_ref !== undefined ||
        config.identity_field !== undefined)
    )
      ctx.addIssue({
        code: 'custom',
        message: 'All-form sources use form_overrides, not single-form identity settings.',
      });
  }) as unknown as z.ZodType<PieceConfig>;
}
const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/** A signed response can outlive the subscription to the previously selected form. */
export function matchesTypeformSelection(
  config: Record<string, unknown>,
  payload: unknown,
): boolean {
  const response = record(record(payload).form_response);
  const definitionId = record(response.definition).id;
  const form = response.form_id ?? definitionId;
  return (
    typeof form === 'string' &&
    /^[A-Za-z0-9]{6,32}$/.test(form) &&
    (definitionId === undefined || definitionId === form) &&
    (config.form_mode === 'all' || form === config.form_id)
  );
}

/**
 * Whether a piece mapping is one of these — write-only, with nothing to read.
 *
 * `backfill` is empty for exactly one reason and it is worth being able to ask
 * about rather than inferring: a sink mapping carries no ingest recipe, because
 * nothing ingests from Salesforce, Snowflake, Postgres or S3. The connector
 * built from it answers `verify` without reading a page and refuses a backfill
 * saying why, rather than failing on `mapping.piece.backfill[0]` being absent.
 */
export function isSinkOnlyPiece(mapping: PieceMapping): boolean {
  return mapping.piece.backfill.length === 0;
}
const eventValue = (
  spec: NonNullable<PieceHeader['events'][string]['platform']>,
  record: unknown,
): string | null => {
  if (spec.value !== undefined) return spec.value;
  const raw = jsonPointer(record, spec.from ?? '');
  const word = typeof raw === 'string' || typeof raw === 'number' ? String(raw) : null;
  if (spec.map === undefined) return word ?? spec.default ?? null;
  if (word !== null && Object.hasOwn(spec.map, word)) return spec.map[word] ?? null;
  return spec.default ?? null;
};

// Recording the event and walking its invitees must agree on the parent ID.
function parentResourceId(mapping: PieceMapping, uri: string): string | null {
  return mapping.id === 'calendly' ? listedCalendlyEventId(uri) : lastSegment(uri);
}

/**
 * The community events a page of a mapped event stream describes, written
 * by a piece mapping instead of a native connector.
 *
 * Only the reviewed fields: an id, a title, a start, an end, a timezone, where,
 * on what and whether it is cancelled. A record missing its id, title or a
 * parseable start is not an event this table can hold, and is skipped.
 */
export function pieceEvents(m: PieceMapping, stream: string, records: unknown): CommunityEvent[] {
  const spec = m.piece.events[stream];
  if (spec === undefined) return [];
  const out = new Map<string, CommunityEvent>();
  for (const record of Array.isArray(records) ? records : [records]) {
    const rawId = jsonPointer(record, spec.id);
    let id = typeof rawId === 'string' || typeof rawId === 'number' ? String(rawId) : null;
    if (id !== null && spec.id_transform === 'last_segment') id = parentResourceId(m, id);
    const title = jsonPointer(record, spec.title);
    const start = jsonPointer(record, spec.starts_at);
    if (id === null || !/^[A-Za-z0-9._~-]{1,128}$/.test(id) || typeof title !== 'string') continue;
    // A time with no zone is UTC, whatever zone this process runs in.
    const startsAt = filterInstant(start)?.at;
    if (startsAt === undefined) continue;
    const end = spec.ends_at === undefined ? undefined : jsonPointer(record, spec.ends_at);
    const endsAt = filterInstant(end)?.at;
    const zone = spec.timezone === undefined ? undefined : jsonPointer(record, spec.timezone);
    const venue = eventValue(spec.venue, record);
    const status = spec.status === undefined ? 'scheduled' : eventValue(spec.status, record);
    out.set(id, {
      externalId: id,
      threadRef: `${spec.thread_prefix}${id}`,
      title: title.slice(0, 512),
      startsAt: startsAt.toISOString(),
      endsAt: endsAt?.toISOString() ?? null,
      timezone: typeof zone === 'string' && zone.length <= 64 ? zone : null,
      venue: venue === 'in_person' || venue === 'online' ? venue : 'unknown',
      platform:
        spec.platform === undefined
          ? null
          : (eventValue(spec.platform, record)?.slice(0, 64) ?? null),
      // No join link: a meeting URL can carry its passcode, and the table's
      // `url` is a public page, which none of these sources has.
      url: null,
      status: status === 'cancelled' ? 'cancelled' : 'scheduled',
      ...(spec.cancellation_known ? {} : { cancellationKnown: false }),
    });
  }
  return [...out.values()];
}

// Calendly dates the envelope separately from the invitee action. Use
// the same clock as backfill, falling back to the envelope for older
// deliveries. Preserve the raw value for sub-millisecond precision.
function calendlyInviteeRecord(input: unknown): unknown {
  const envelope = record(input);
  const event = typeof envelope.event === 'string' ? envelope.event.trim() : '';
  if (event !== 'invitee.created' && event !== 'invitee.canceled') return input;
  const time = jsonPointer(
    input,
    event === 'invitee.canceled' ? '/payload/cancellation/created_at' : '/payload/created_at',
  );
  return typeof time === 'string' && datetime(time) !== null
    ? { ...envelope, created_at: time }
    : input;
}

export function mapPieceResult(
  m: PieceMapping,
  stream: string,
  result: unknown,
  ctx: ConnectorContext<PieceConfig>,
): BackfillPage {
  const events = pieceEvents(m, stream, result);
  const s = m.streams[stream];
  if (!s) {
    if (m.piece.events[stream] === undefined) throw new Error('Unknown piece stream');
    // An events-only stream: Zoom's webinar listing describes events, not people.
    return { fragments: [], activities: [], events, nextCursor: null, stats: {} };
  }
  const configured = configureMapping(m, ctx.config);
  const mapping: Mapping = {
    ...configured,
    streams: { [stream]: { ...(configured.streams[stream] ?? s), records: '' } },
  };
  const presence: NonNullable<BackfillPage['presence']> = [];
  let records = result;
  if (m.id === 'calendly' && stream === 'invitees')
    records = Array.isArray(result)
      ? result.map(calendlyInviteeRecord)
      : calendlyInviteeRecord(result);
  if (m.id === 'posthog' && stream === 'events' && Array.isArray(result)) {
    records = result.filter((raw) => {
      const event = record(raw),
        props = record(event.properties);
      if (
        ![
          '$pageview',
          '$pageleave',
          '$autocapture',
          '$identify',
          '$set',
          '$groupidentify',
        ].includes(String(event.event))
      )
        return true;
      if (
        event.event === '$pageview' &&
        ctx.config.presenceEnabled &&
        props.$is_identified === true &&
        typeof event.distinct_id === 'string' &&
        typeof event.timestamp === 'string'
      ) {
        try {
          const url = new URL(String(props.$current_url)),
            at = filterInstant(event.timestamp)?.at;
          if (
            ['http:', 'https:'].includes(url.protocol) &&
            url.hostname === ctx.config.presenceHost &&
            at !== undefined &&
            +at <= Date.parse(ctx.now())
          )
            presence.push({
              externalId: `id:${event.distinct_id}`,
              day: at.toISOString().slice(0, 10),
              firstAt: at.toISOString(),
              lastAt: at.toISOString(),
              basis: 'event',
            });
        } catch {
          /* Missing or invalid location/time cannot establish a community visit. */
        }
      }
      return false;
    });
  }
  const page = applyJson(
    mapping,
    records,
    { connectionId: ctx.connectionId, ingestRunId: ctx.ingestRunId, observedAt: ctx.now() },
    undefined,
    { skipUnattributable: true },
  );
  page.fragments = page.fragments.map((f) => ({ ...f, source: 'generic', verified: false }));
  page.activities = page.activities.map((a) => ({ ...a, source: 'generic' }));
  return {
    ...page,
    ...(events.length > 0 ? { events } : {}),
    ...(m.id === 'posthog' && stream === 'events' ? { presence } : {}),
  };
}

const EMPTY_PAGE = (): BackfillPage => ({
  fragments: [],
  activities: [],
  nextCursor: null,
  stats: {},
});

/** Two mapped pages as one: what a fan-out step or a nested stream adds up to. */
function mergePages(a: BackfillPage, b: BackfillPage): BackfillPage {
  const events = [...(a.events ?? []), ...(b.events ?? [])];
  const labels = [...(a.labels ?? []), ...(b.labels ?? [])];
  const presence = [...(a.presence ?? []), ...(b.presence ?? [])];
  return {
    ...a,
    fragments: [...a.fragments, ...b.fragments],
    activities: [...a.activities, ...b.activities],
    ...(events.length ? { events } : {}),
    ...(labels.length ? { labels } : {}),
    ...(presence.length ? { presence } : {}),
  };
}

/** The records of a page, plus each record's nested records in their own streams. */
function mapRecords(
  m: PieceMapping,
  recipe: Pick<Recipe, 'stream' | 'nested'>,
  records: unknown[],
  ctx: ConnectorContext<PieceConfig>,
  parent?: Record<string, string>,
): BackfillPage {
  const withParent = (r: unknown) =>
    parent === undefined ? r : { ...record(r), ocmgr_parent: parent };
  let page = mapPieceResult(m, recipe.stream, records.map(withParent), ctx);
  for (const nested of recipe.nested ?? []) {
    const children = records.flatMap((r) => {
      const inner = jsonPointer(r, nested.records);
      return Array.isArray(inner) ? inner : [];
    });
    if (children.length > 0)
      page = mergePages(page, mapPieceResult(m, nested.stream, children.map(withParent), ctx));
  }
  return page;
}
type PageSpec = NonNullable<Recipe['page']>;
interface FetchedPage {
  records: unknown[];
  next: unknown;
  store: Record<string, unknown>;
}

/**
 * One request of a reviewed recipe: the piece call, the status, the records at
 * the reviewed pointer and the next cursor. Mapping is the caller's.
 */
async function fetchRecipePage(
  m: PieceMapping,
  recipe: {
    action: string;
    props: Record<string, unknown>;
    records: string;
    page?: PageSpec | undefined;
  },
  ctx: ConnectorContext<PieceConfig>,
  cursor: unknown,
  runtime: PieceRuntime,
  verify: boolean,
  parent = false,
): Promise<FetchedPage> {
  const { queryParams, ...rest } = recipe.props;
  const props = record(substitute(rest, ctx.config));
  // Query values are encoded by the piece's client; a path value is encoded here.
  const query = { ...record(substitute(queryParams ?? {}, ctx.config, false)) };
  if (recipe.page && cursor !== undefined && cursor !== null) {
    if (recipe.page.mode === 'url-query') {
      // Follow only query state; an untrusted next URL can never replace the recipe's origin/path.
      const url = new URL(z.string().max(4096).parse(cursor));
      const expected = String(record(props.url).url);
      // The reviewed mapping declares which origin its `next` may name. An
      // absent origin means the mapping bypassed its schema validation, not
      // that the page should be retried.
      if (!recipe.page.origin) throw new Error('Piece recipe declares no pagination origin');
      const origin = new URL(String(substitute(recipe.page.origin, ctx.config))).origin;
      if (
        url.protocol !== 'https:' ||
        url.username ||
        url.password ||
        url.origin !== origin ||
        url.pathname !== expected
      )
        throw new Error('Invalid piece pagination URL');
      for (const key of ['after', 'before', 'offset', 'cursor'])
        if (url.searchParams.has(key)) query[key] = url.searchParams.get(key);
    } else
      query[recipe.page.cursor_prop] = z.union([z.string().max(2048), z.number()]).parse(cursor);
  }
  // A fan-out parent is read whole: its page size is the vendor's, and a
  // parameter the vendor does not know is a 400 at verify (Calendly's is `count`).
  if (verify && !parent) query.limit = 1;
  props.queryParams = query;
  const outcome = await callPiece(
    m,
    ctx,
    { kind: 'action', name: recipe.action, propsValue: props },
    runtime,
    PIECE_READ_DEADLINE_MS,
  );
  const status = Number(record(outcome.result).status ?? 200);
  if (status === 429)
    throw new ConnectorRateLimitError(
      readRetryAfterSeconds(record(record(outcome.result).headers)),
    );
  if (status < 200 || status >= 300) throw new Error('Piece read request was refused');
  const selected = jsonPointer(outcome.result, recipe.records);
  if (selected === undefined) throw new Error('Piece response does not match the reviewed recipe');
  const records = Array.isArray(selected) ? selected : selected === null ? [] : [selected];
  let next: unknown = null;
  if (recipe.page?.mode === 'last-record') {
    // Typeform pages backwards from the last token it returned; an empty page ends it.
    next =
      records.length > 0 ? (jsonPointer(records.at(-1), recipe.page.cursor_from) ?? null) : null;
  } else if (recipe.page) next = jsonPointer(outcome.result, recipe.page.cursor_from) ?? null;
  if (next === '') next = null;
  if (next !== null && JSON.stringify(next) === JSON.stringify(cursor))
    throw new Error('Piece pagination did not advance');
  return { records, next, store: outcome.store };
}

/**
 * The most parents one fan-out page may queue. The queue is the stored cursor,
 * so it is bounded; every shipped parent page asks for 300 or fewer.
 */
export const FAN_OUT_QUEUE_MAX = 1000;
/** Where a fan-out is: the parent page to read next, the parents left, the child cursor. */
export const FanOutState = z.strictObject({
  parentCursor: z.unknown().optional(),
  parentDone: z.boolean(),
  queue: z.array(z.record(z.string(), z.string())).max(FAN_OUT_QUEUE_MAX),
  childCursor: z.unknown().optional(),
  follow: z
    .strictObject({
      queue: z
        .array(z.record(z.string(), z.string().max(512)))
        .min(1)
        .max(FAN_OUT_QUEUE_MAX),
      cursor: z.unknown().optional(),
    })
    .optional(),
});
type FanOutState = z.infer<typeof FanOutState>;

/** What a parent record is allowed to hand its children, and whether it may be walked. */
function carried(
  mapping: PieceMapping,
  each: Pick<NonNullable<Recipe['each']>, 'carry' | 'id_pattern' | 'id_transform'>,
  parent: unknown,
): Record<string, string> | null {
  const out: Record<string, string> = {};
  for (const [name, pointer] of Object.entries(each.carry)) {
    const raw = jsonPointer(parent, pointer);
    if (typeof raw === 'string' || typeof raw === 'number') {
      if (name === 'id' && String(raw).length > 512) return null;
      out[name] = String(raw).slice(0, 512);
    }
  }
  let id = out.id ?? null;
  if (id !== null && each.id_transform === 'last_segment') id = parentResourceId(mapping, id);
  // The id goes into a URL path. A vendor's value that is not the reviewed shape
  // is not walked at all, rather than encoded into something that still routes.
  if (id === null || !reviewedPattern(each.id_pattern).test(id)) return null;
  return { ...out, id };
}

/**
 * One page of a fan-out recipe: either a page of parents (mapped through the
 * parent's stream when it has one, and queued) or a page of one parent's
 * children. One piece call per invocation, like every other recipe page.
 */
async function runFanOut(
  m: PieceMapping,
  recipe: Recipe,
  ctx: ConnectorContext<PieceConfig>,
  cursor: unknown,
  runtime: PieceRuntime,
  verify: boolean,
) {
  const each = recipe.each as NonNullable<Recipe['each']>;
  const state: FanOutState =
    cursor === null || cursor === undefined
      ? { parentDone: false, queue: [] }
      : FanOutState.parse(cursor);
  if (state.follow) {
    const follow = recipe.follow;
    const head = state.follow.queue[0];
    if (!follow || !head || !reviewedPattern(follow.id_pattern).test(head.id ?? ''))
      throw new Error('Invalid follow checkpoint');
    let fetched: FetchedPage;
    let unavailable = false;
    try {
      fetched = await fetchRecipePage(
        m,
        follow,
        { ...ctx, config: { ...ctx.config, ocmgr_parent: head.id } },
        state.follow.cursor ?? null,
        runtime,
        verify,
      );
    } catch (error) {
      if (
        !(error instanceof PieceHttpError) ||
        !follow.skip.some(
          (rule) =>
            rule.status === error.status &&
            (rule.code === undefined || error.vendorCodes.includes(rule.code)),
        )
      )
        throw error;
      fetched = { records: [], next: null, store: ctx.pieceStore ?? {} };
      unavailable = true;
    }
    const page = mapRecords(m, { stream: follow.stream, nested: [] }, fetched.records, ctx, head);
    if (unavailable) {
      page.stats = { ...page.stats, unavailableReplyParents: 1 };
    }
    const queue = fetched.next === null ? state.follow.queue.slice(1) : state.follow.queue;
    const { follow: _follow, ...outer } = state;
    const next = queue.length ? { ...outer, follow: { queue, cursor: fetched.next } } : outer;
    return {
      page,
      cursor: !queue.length && !outer.queue.length && outer.parentDone ? null : next,
      store: fetched.store,
    };
  }
  const head = state.queue[0];
  if (head === undefined) {
    const fetched = await fetchRecipePage(
      m,
      each.recipe,
      ctx,
      state.parentCursor ?? null,
      runtime,
      verify,
      true,
    );
    const page = each.recipe.stream
      ? mapPieceResult(m, each.recipe.stream, fetched.records, ctx)
      : EMPTY_PAGE();
    const queue = fetched.records
      .map((parent) => carried(m, each, parent))
      .filter((p): p is Record<string, string> => p !== null);
    // A vendor that ignored the page size would otherwise leave a cursor the
    // schema above refuses on every later tick: a walk stuck behind a generic
    // parse error. Refused here, before it is stored, saying why.
    if (queue.length > FAN_OUT_QUEUE_MAX)
      throw new Error(
        `Piece fan-out parent page held ${queue.length} records, more than the ${FAN_OUT_QUEUE_MAX} one page may queue; the vendor ignored the recipe's page size`,
      );
    const next: FanOutState = {
      parentCursor: fetched.next,
      parentDone: fetched.next === null,
      queue,
    };
    return {
      page,
      cursor: verify || (queue.length === 0 && next.parentDone) ? null : next,
      store: fetched.store,
    };
  }
  if (!reviewedPattern(each.id_pattern).test(head.id ?? ''))
    throw new Error('Invalid fan-out parent checkpoint');
  if (m.id === 'typeform' && ctx.config.form_id !== head.id)
    throw new ConnectorCheckpointError(
      'The queued Typeform form differs from the selected form; restart with --cursor null',
    );
  let fetched: FetchedPage;
  try {
    fetched = await fetchRecipePage(
      m,
      recipe,
      { ...ctx, config: { ...ctx.config, ocmgr_parent: head.id } },
      state.childCursor ?? null,
      runtime,
      verify,
    );
  } catch (error) {
    // A webinar not yet held has no participant report: an empty page, not a failure.
    const skip =
      error instanceof PieceHttpError &&
      each.skip.some(
        (rule) =>
          rule.status === error.status &&
          (rule.code === undefined || error.vendorCodes.includes(rule.code)),
      );
    if (!skip) throw error;
    fetched = { records: [], next: null, store: ctx.pieceStore ?? {} };
  }
  const page = mapRecords(m, recipe, fetched.records, ctx, head);
  const rest = fetched.next === null ? state.queue.slice(1) : state.queue;
  const next: FanOutState = {
    parentCursor: state.parentCursor,
    parentDone: state.parentDone,
    queue: rest,
    ...(fetched.next === null ? {} : { childCursor: fetched.next }),
  };
  if (recipe.follow) {
    const follow = recipe.follow;
    const queue = fetched.records.flatMap((item) => {
      const count = jsonPointer(item, follow.when_positive);
      if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0)
        throw new Error('Invalid reply count in follow recipe');
      if (count === 0) return [];
      const carry = carried(m, follow, { ...record(item), ocmgr_parent: head });
      if (!carry) throw new Error('Invalid reply parent in follow recipe');
      return [carry];
    });
    if (queue.length > FAN_OUT_QUEUE_MAX) throw new Error('Reply parent queue exceeds its bound');
    if (queue.length) next.follow = { queue };
  }
  return {
    page,
    cursor: !next.follow && rest.length === 0 && state.parentDone ? null : next,
    store: fetched.store,
  };
}

export async function runRecipe(
  m: PieceMapping,
  recipe: Recipe,
  ctx: ConnectorContext<PieceConfig>,
  cursor: unknown,
  runtime: PieceRuntime = {},
  verify = false,
) {
  if (m.id === 'zoom') {
    const events = ctx.config.product === 'events';
    const instances = recipe.walk === 'zoom-webinar-instances';
    if (events !== (recipe.walk === 'zoom-events'))
      return { page: EMPTY_PAGE(), cursor: null, store: ctx.pieceStore ?? {} };
    if (instances && !historicalWebinars(ctx.config))
      return { page: EMPTY_PAGE(), cursor: null, store: ctx.pieceStore ?? {} };
    if (events || instances) {
      let store = ctx.pieceStore ?? {};
      const read = async (path: string, query: Record<string, unknown>) => {
        const result = await callPiece(
          m,
          { ...ctx, pieceStore: store },
          {
            kind: 'action',
            name: 'custom_api_call',
            propsValue: {
              method: 'GET',
              url: { url: path },
              headers: {},
              queryParams: query,
              body_type: 'none',
              failsafe: false,
              timeout: 60,
              followRedirects: false,
            },
          },
          runtime,
        );
        store = result.store;
        const response = record(result.result);
        const status = Number(response.status ?? 200);
        if (status === 429)
          throw new ConnectorRateLimitError(readRetryAfterSeconds(record(response.headers)));
        if (status < 200 || status >= 300) throw new PieceHttpError(status);
        return response.body;
      };
      const outcome = events
        ? await zoomEventsPage(read, ctx, cursor, verify)
        : await zoomWebinarInstancesPage(read, ctx, cursor, verify);
      return { ...outcome, store };
    }
  }
  if (recipe.walk === 'reddit-comment-trees' && !verify) {
    let store = ctx.pieceStore ?? {};
    const out = await redditTreePage(
      async (path, query) => {
        const fetched = await fetchRecipePage(
          m,
          {
            action: recipe.action,
            props: { ...recipe.props, url: { url: path }, queryParams: query },
            records: '/body',
          },
          { ...ctx, pieceStore: store },
          null,
          runtime,
          false,
        );
        store = fetched.store;
        // fetchRecipePage unwraps array selections into records.
        return path.startsWith('/comments/') ? fetched.records : fetched.records[0];
      },
      z
        .string()
        .regex(/^[A-Za-z0-9_]{2,21}$/)
        .parse(ctx.config.subreddit),
      cursor,
    );
    const posts = mapPieceResult(m, 'posts', out.posts, ctx);
    const comments = mapPieceResult(m, 'comments', out.comments, ctx);
    return {
      page: {
        ...posts,
        fragments: [...posts.fragments, ...comments.fragments],
        activities: [...posts.activities, ...comments.activities],
        stats: { unavailableComments: out.unavailable },
      },
      cursor: out.cursor,
      store,
    };
  }
  if (recipe.each !== undefined) {
    try {
      return await runFanOut(m, recipe, ctx, cursor, runtime, verify);
    } catch (error) {
      // Preserve retry policy and actionable validation/credential guidance.
      if (
        error instanceof ConnectorRateLimitError ||
        error instanceof ConnectorCheckpointError ||
        error instanceof PieceCredentialError ||
        error instanceof IngestValidationError
      )
        throw error;
      const state = record(cursor);
      const stage = state.follow
        ? 'replies'
        : Array.isArray(state.queue) && state.queue.length
          ? 'children'
          : 'parents';
      throw new PieceReadError(stage, error);
    }
  }
  const fetched = await fetchRecipePage(m, recipe, ctx, cursor, runtime, verify);
  return {
    page: mapRecords(m, recipe, fetched.records, ctx),
    cursor: fetched.next,
    store: fetched.store,
  };
}
type Trigger = PieceHeader['triggers'][number];
type SignedTrigger = Trigger & { signature: NonNullable<Trigger['signature']> };

/** The mapping's host-subscribed, signature-checked webhook, if it has one. */
export function signedWebhookTrigger(mapping: PieceMapping): SignedTrigger | undefined {
  return mapping.piece.triggers.find(
    (t): t is SignedTrigger => t.kind === 'signed-webhook' && t.signature !== undefined,
  );
}

const subscriptionKey = (trigger: Trigger) => `ocmgr:subscription:${trigger.name}`;

/**
 * What a signed webhook's subscription was made with: the gateway URL (which
 * carries the connection's secret) and the signing key. Kept in the piece store
 * as a digest so a rotation of either is noticed and resubscribed; a changed
 * secret otherwise leaves the vendor posting to a URL the gateway refuses.
 */
export function signedWebhookFingerprint(
  mapping: PieceMapping,
  credentials: Readonly<Record<string, string | undefined>>,
  webhookUrl: string | undefined,
): string | undefined {
  const trigger = signedWebhookTrigger(mapping);
  if (trigger === undefined) return undefined;
  return createHash('sha256')
    .update(`${webhookUrl ?? ''}\n${credentials[trigger.signature.credential] ?? ''}`)
    .digest('hex');
}

/** A reviewed `custom_api_call`, its path encoded and its query and body filled as written. */
function signedRequest(props: Record<string, unknown>, values: PieceConfig) {
  const { url, ...rest } = props;
  return {
    ...(record(substitute(rest, values, false)) as Record<string, unknown>),
    url: substitute(url, values),
  };
}

/**
 * Subscribe a signed webhook through the piece's own `custom_api_call`, with
 * the gateway URL and the connection's signing key in the body. Refuses before
 * any request when either is missing or the key is too short to be a secret.
 */
export async function subscribeSignedWebhook(
  mapping: PieceMapping,
  ctx: ConnectorContext<PieceConfig>,
  store: Record<string, unknown>,
  webhookUrl: string | undefined,
  runtime: PieceRuntime = {},
): Promise<Record<string, unknown>> {
  const trigger = signedWebhookTrigger(mapping);
  if (trigger === undefined) return store;
  if (mapping.id === 'calendly') requireCalendlyAccount(ctx.config, ctx.credentials);
  const key = ctx.credentials[trigger.signature.credential] ?? '';
  if (
    webhookUrl === undefined ||
    key.length < SIGNING_KEY_MIN_LENGTH ||
    (ctx.credentials.secret ?? '').length < PIECE_GATEWAY_SECRET_MIN_LENGTH
  )
    throw new PieceCredentialError(
      `piece:${mapping.id} receives signed webhooks and cannot subscribe yet: store a random ` +
        `gateway secret and a signing key of at least ${SIGNING_KEY_MIN_LENGTH} characters with ` +
        '`ocmgr connection update <id> --secret secret=<random> --secret ' +
        `${trigger.signature.credential}=<random>\` (for example \`openssl rand -hex 32\` ` +
        'for each), and make sure OCMGR_PUBLIC_URL is set.',
    );
  const subscribe = () =>
    callPiece(
      mapping,
      { ...ctx, pieceStore: store },
      {
        kind: 'action',
        name: 'custom_api_call',
        propsValue: signedRequest(trigger.signature.subscribe, {
          ...ctx.config,
          ocmgr_connection: ctx.connectionId,
          ocmgr_webhook_url: webhookUrl,
          ocmgr_signing_key: key,
        }),
        store,
      },
      runtime,
    );
  let outcome: Awaited<ReturnType<typeof callPiece>>;
  try {
    outcome = await subscribe();
  } catch (error) {
    const existing = trigger.signature.existing;
    if (
      !(error instanceof PieceHttpError) ||
      existing === undefined ||
      error.status !== existing.status
    )
      throw error;
    // A subscription to our URL that a crash left us no id for:
    // remove it and subscribe again with the current key, once.
    const orphan = await findOrphanSubscription(mapping, ctx, store, trigger, webhookUrl, runtime);
    if (orphan === null) throw error;
    await callPiece(
      mapping,
      { ...ctx, pieceStore: store },
      {
        kind: 'action',
        name: 'custom_api_call',
        propsValue: signedRequest(trigger.signature.unsubscribe, {
          ...ctx.config,
          ocmgr_connection: ctx.connectionId,
          ocmgr_subscription: orphan,
        }),
        store,
      },
      runtime,
    );
    outcome = await subscribe();
  }
  const status = Number(record(outcome.result).status ?? 0);
  if (status < 200 || status >= 300) throw new Error('Piece webhook subscription was refused');
  let next = outcome.store;
  const sub = trigger.signature.subscription;
  if (sub !== undefined) {
    const raw = jsonPointer(outcome.result, sub.from);
    let id = typeof raw === 'string' ? raw : null;
    if (id !== null && sub.id_transform === 'last_segment') id = lastSegment(id);
    if (id === null || !reviewedPattern(sub.id_pattern).test(id))
      throw new Error('Piece webhook subscription returned no usable id');
    next = { ...next, [subscriptionKey(trigger)]: id };
  }
  return next;
}

/**
 * The id of a subscription the vendor holds to exactly our webhook URL, read
 * through the mapping's reviewed `existing.lists` requests; null when none of
 * them shows one. A list the vendor refuses (a 4xx) moves to the next.
 */
async function findOrphanSubscription(
  mapping: PieceMapping,
  ctx: ConnectorContext<PieceConfig>,
  store: Record<string, unknown>,
  trigger: SignedTrigger,
  webhookUrl: string,
  runtime: PieceRuntime,
): Promise<string | null> {
  const existing = trigger.signature.existing;
  const sub = trigger.signature.subscription;
  if (existing === undefined || sub === undefined) return null;
  for (const list of existing.lists) {
    let result: unknown;
    try {
      result = (
        await callPiece(
          mapping,
          { ...ctx, pieceStore: store },
          {
            kind: 'action',
            name: 'custom_api_call',
            propsValue: signedRequest(list, {
              ...ctx.config,
              ocmgr_connection: ctx.connectionId,
            }),
            store,
          },
          runtime,
        )
      ).result;
    } catch (error) {
      if (error instanceof PieceHttpError && error.status >= 400 && error.status < 500) continue;
      throw error;
    }
    const records = jsonPointer(result, existing.records);
    for (const item of Array.isArray(records) ? records : []) {
      if (jsonPointer(item, existing.url) !== webhookUrl) continue;
      const raw = jsonPointer(item, existing.id);
      let id = typeof raw === 'string' ? raw : null;
      if (id !== null && sub.id_transform === 'last_segment') id = lastSegment(id);
      if (id !== null && reviewedPattern(sub.id_pattern).test(id)) return id;
    }
  }
  return null;
}

/** Remove the subscription a signed webhook made; one already gone is not an error. */
export async function unsubscribeSignedWebhook(
  mapping: PieceMapping,
  ctx: ConnectorContext<PieceConfig>,
  store: Record<string, unknown>,
  runtime: PieceRuntime = {},
): Promise<Record<string, unknown>> {
  const trigger = signedWebhookTrigger(mapping);
  if (trigger === undefined) return store;
  const key = subscriptionKey(trigger);
  const id = store[key];
  if (trigger.signature.subscription !== undefined && typeof id !== 'string') return store;
  const { [key]: _gone, ...rest } = store;
  try {
    const outcome = await callPiece(
      mapping,
      { ...ctx, pieceStore: store },
      {
        kind: 'action',
        name: 'custom_api_call',
        propsValue: signedRequest(trigger.signature.unsubscribe, {
          ...ctx.config,
          ocmgr_connection: ctx.connectionId,
          ...(typeof id === 'string' ? { ocmgr_subscription: id } : {}),
        }),
        store,
      },
      runtime,
    );
    const { [key]: _also, ...after } = outcome.store;
    return after;
  } catch (error) {
    if (error instanceof PieceHttpError && error.status === 404) return rest;
    throw error;
  }
}

export function createPieceConnector(
  mapping: PieceMapping,
  runtime: PieceRuntime = {},
): Connector<PieceConfig, Cursor> {
  const requireCommentScope = (ctx: ConnectorContext<PieceConfig>) => {
    if (
      mapping.id === 'youtube' &&
      ctx.credentials.scope &&
      !ctx.credentials.scope
        .split(/\s+/)
        .includes('https://www.googleapis.com/auth/youtube.force-ssl')
    )
      throw new PieceCredentialError(verificationGuidance['piece:youtube'].scope);
  };
  /** The pinned piece and the stored credential, probed without importing data. */
  const probe = async (ctx: ConnectorContext<PieceConfig>): Promise<VerifyResult> => {
    try {
      if (mapping.id === 'calendly') requireCalendlyAccount(ctx.config, ctx.credentials);
      requireCommentScope(ctx);
      if (mapping.id === 'zoom') requireWebinarInstanceScope(ctx);
      if (mapping.id === 'typeform' && ctx.config.form_mode !== 'all' && !ctx.config.form_id)
        throw new PieceCredentialError(verificationGuidance['piece:typeform'].form);
      if (mapping.id === 'posthog' && !ctx.config.projectId)
        throw new PieceCredentialError(verificationGuidance['piece:posthog'].project);
      let salesforceLimitsForbidden = false;
      const validated = await callPiece(mapping, ctx, { kind: 'verify' }, runtime);
      if (record(validated.result).valid === false)
        return {
          ok: false,
          message:
            mapping.piece.name === '@activepieces/piece-postgres'
              ? DATABASE_REFUSED_MESSAGE
              : 'The piece rejected these credentials.',
          details: {},
        };
      if (mapping.piece.name === '@activepieces/piece-salesforce') {
        // This pin has no auth.validate. Probe the real API rather than treating
        // the runner's {valid:null} as proof that Salesforce accepted a session.
        //
        // Salesforce documents this resource as needing View Setup and
        // Configuration, which a least-privilege sink user does not hold. A 403
        // here means the session was accepted and only this resource refused
        // (a rejected session is a 401); `sink verify` then proves the objects.
        const read = await callPiece(
          mapping,
          ctx,
          {
            kind: 'action',
            name: 'custom_api_call',
            propsValue: {
              method: 'GET',
              url: { url: '/services/data/v59.0/limits' },
              headers: {},
              queryParams: {},
              body_type: 'none',
              failsafe: false,
              timeout: 15,
              followRedirects: false,
            },
          },
          runtime,
          20_000,
        ).catch((error: unknown) => {
          if (error instanceof PieceHttpError && error.status === 403)
            return { result: { status: 403 } };
          throw error;
        });
        const raw = record(read.result);
        const response = Object.hasOwn(raw, 'response') ? record(raw.response) : raw;
        salesforceLimitsForbidden = response.status === 403;
        if (
          !salesforceLimitsForbidden &&
          (response.status !== 200 || !response.body || typeof response.body !== 'object')
        ) {
          return {
            ok: false,
            message: verificationFailure('piece:salesforce', response),
            details: {
              ...(typeof response.status === 'number' ? { status: response.status } : {}),
            },
          };
        }
      }
      if (mapping.id === 'typeform' && ctx.config.form_mode === 'all') {
        const first = await typeformAllBackfill(
          mapping,
          ctx,
          null,
          typeformRequest(mapping, ctx, runtime),
        );
        // How many requests the probe took is no fact about the source.
        const { requests: _requests, ...stats } = first.page.stats;
        return {
          ok: true,
          message: 'Form discovery verified. Response access is checked during import.',
          details: { formMode: 'all', ...stats, ...typeformCoverage(ctx) },
        };
      }
      /*
       * A sink-only piece has nothing to read, and saying so is the point.
       *
       * Salesforce, Snowflake, Postgres and S3 are named by a sink mapping and
       * by no ingest one, so there is no backfill recipe to run
       * one page of and no stream to name. Verifying such a connection is the
       * credential and nothing else, and the message says which half of the
       * product this connection is for — otherwise the obvious next command is
       * `ocmgr ingest`, which will never do anything.
       */
      if (isSinkOnlyPiece(mapping)) {
        return {
          ok: true,
          message:
            (salesforceLimitsForbidden
              ? 'Salesforce accepted the credentials but refused the limits check. It needs the optional View Setup and Configuration permission. Run sink verify to check object access. '
              : mapping.piece.name === '@activepieces/piece-salesforce'
                ? 'Salesforce API access verified. '
                : mapping.id === 'snowflake'
                  ? 'Snowflake accepted the token and SQL context. '
                  : mapping.id === 's3'
                    ? 'AWS accepted the credentials. Send a test delivery to check write access. '
                    : mapping.id === 'google-sheets'
                      ? 'Google credentials were not checked. Verify the destination to check access. '
                      : 'Credentials accepted. ') + 'This is a sink-only connection.',
          details: {
            piece: mapping.piece.name,
            version: mapping.piece.version,
            streams: [],
            sinkOnly: true,
            ...(salesforceLimitsForbidden ? { limitsProbe: 'forbidden', status: 403 } : {}),
            ...(mapping.id === 'snowflake' ? { transport: 'sql-api' } : {}),
          },
        };
      }
      if (mapping.id === 'hubspot') {
        await hubSpotBackfill(mapping, ctx, { step: 0 }, runtime, true);
        await hubSpotBackfill(mapping, ctx, { step: 1 }, runtime, true);
      }
      const first =
        mapping.id === 'zoom' && ctx.config.product === 'events'
          ? mapping.piece.backfill.find((r) => r.walk === 'zoom-events')
          : mapping.piece.backfill[0];
      if (!first) throw new Error('Missing backfill');
      let commentAccessChecked: boolean | undefined;
      let webinarInstanceAccessChecked: boolean | undefined;
      if (mapping.id === 'youtube') {
        // Verification must exercise the child endpoint: uploads alone accept
        // readonly tokens which Google refuses at both comment endpoints.
        const uploads = await runRecipe(mapping, first, ctx, null, runtime);
        const state = record(uploads.cursor);
        commentAccessChecked = Array.isArray(state.queue) && state.queue.length > 0;
        if (commentAccessChecked) {
          await runRecipe(mapping, first, ctx, uploads.cursor, runtime);
        }
      } else if (mapping.id !== 'hubspot')
        await runRecipe(mapping, first, ctx, null, runtime, true);
      if (mapping.id === 'zoom' && historicalWebinars(ctx.config)) {
        const recipe = mapping.piece.backfill.find((r) => r.walk === 'zoom-webinar-instances');
        if (!recipe) throw new Error('Missing webinar occurrence recipe');
        const listed = await runRecipe(mapping, recipe, ctx, null, runtime);
        const state = record(listed.cursor);
        webinarInstanceAccessChecked = Array.isArray(state.webinars) && state.webinars.length > 0;
        if (webinarInstanceAccessChecked) {
          // A bounded verification probe uses one listed recurring webinar;
          // full pagination belongs to the import. No attendance is imported.
          await runRecipe(
            mapping,
            recipe,
            ctx,
            { ...state, stage: 'instances', next: null },
            runtime,
            true,
          );
        }
      }
      return {
        ok: true,
        message:
          commentAccessChecked === false
            ? 'Credentials accepted. No uploaded videos were found, so comment access has not been tested.'
            : webinarInstanceAccessChecked === false
              ? 'Credentials accepted. No recurring webinar was found on the first page, so past-instance access has not been tested.'
              : 'Pinned piece and credentials accepted.',
        details: {
          piece: mapping.piece.name,
          version: mapping.piece.version,
          ...(commentAccessChecked === undefined ? {} : { commentAccessChecked }),
          ...(webinarInstanceAccessChecked === undefined ? {} : { webinarInstanceAccessChecked }),
          streams:
            mapping.id === 'zoom' && ctx.config.product === 'events'
              ? ['registrations', 'session_attendance']
              : mapping.id === 'hubspot'
                ? ['contacts', 'companies']
                : Object.keys(mapping.streams),
        },
      };
    } catch (error) {
      // A typed refusal is the repair, written for whoever runs verify: the
      // egress policy or a connection missing what its piece
      // needs. It carries no credential; anything else stays generic.
      if (error instanceof PieceCredentialError)
        return { ok: false, message: error.message, details: {} };
      // The credentials were never tried, so nothing here should send anyone to them.
      if (isPieceCapacityError(error))
        return { ok: false, message: PIECE_BUSY_MESSAGE, details: { retryable: true } };
      // Single-form reads wrap transport failures with their recipe stage;
      // all-forms discovery returns the transport failure directly. Only a
      // definitive authentication refusal warrants reconnect guidance. A 403
      // may instead mean this particular form is no longer accessible.
      const failure = pieceFailureDetails(error);
      if (mapping.id === 'typeform' && failure?.status === 401)
        return {
          ok: false,
          message: verificationGuidance['piece:typeform'].rejected,
          details: { status: 401 },
        };
      if (
        mapping.piece.name === '@activepieces/piece-salesforce' &&
        error instanceof PieceHttpError
      ) {
        return {
          ok: false,
          message: verificationFailure('piece:salesforce', error),
          details: { status: error.status },
        };
      }
      if (mapping.id === 's3')
        return {
          ok: false,
          message:
            'AWS could not verify these credentials. Check the access key, secret key and region, then retry.',
          details: error instanceof PieceHttpError ? { status: error.status } : {},
        };
      if (mapping.id === 'snowflake' && error instanceof PieceHttpError) {
        return {
          ok: false,
          message:
            error.status === 401
              ? verificationGuidance['piece:snowflake'].rejected
              : error.status === 403
                ? verificationGuidance['piece:snowflake'].denied
                : verificationFailure('piece:snowflake', error),
          details: { status: error.status },
        };
      }
      return {
        ok: false,
        message: verificationFailure(
          connector.name,
          failure?.status !== undefined ? failure : error,
        ),
        details: {},
      };
    }
  };
  const connector: Connector<PieceConfig, Cursor> & {
    readonly identityScopePinKeys?: readonly string[];
  } = {
    name: `piece:${mapping.id}`,
    durableState: true,
    authenticatedPieceCursor: mapping.piece.backfill.some((recipe) => recipe.each !== undefined),
    // Signed pieces authenticate the URL separately from the provider HMAC.
    // Webhook preparation must use the URL secret, never the signing key.
    ...(signedWebhookTrigger(mapping) ? { webhookSecretKey: 'secret' } : {}),
    // The mapping says which config binds its ids to one source
    // population (a PostHog project, a HubSpot portal), so repointing one is
    // refused rather than landing another population's ids on these identities.
    ...(mapping.piece.identity_scope === undefined
      ? {}
      : {
          identityScopeKeys: mapping.piece.identity_scope.keys,
          identityScopePinKeys: mapping.piece.identity_scope.pinnable,
        }),
    // A stored Postgres password belongs to one server and database. Use the
    // engine's locked scope check for merge and replace, before vault edits.
    ...(mapping.id === 'postgres' ? { identityScopeKeys: ['host', 'port', 'database'] } : {}),
    ...(mapping.id === 'typeform' ? { identityScopeKeys: ['form_mode'] } : {}),
    source: 'generic',
    configSchema: pieceConfigSchema(mapping),
    cursorSchema: PieceCursor,
    setup: {
      ...mapping.piece.setup,
      ...(mapping.piece.setup.auth?.kind === 'oauth2'
        ? {
            auth: {
              ...mapping.piece.setup.auth,
              endpointParams: Object.fromEntries(
                Object.entries(mapping.piece.props)
                  .filter(([, prop]) => prop.values?.length)
                  .map(([name, prop]) => [
                    name,
                    {
                      values: prop.values ?? [],
                      ...(prop.default === undefined ? {} : { default: prop.default }),
                    },
                  ]),
              ),
            },
          }
        : {}),
    },
    ...(mapping.id === 'calendly' ? { resolveSetup: resolveCalendlySetup } : {}),
    async verify(ctx) {
      const probed = await probe(ctx);
      // The gateway refuses every delivery to a piece connection whose secret is
      // shorter than the floor. Report this beside the credential probe
      // result, so a connection with both problems reports both.
      if (
        !authenticatesByUrlSecret(connector, ctx.config) ||
        !urlSecretTooShort(ctx.credentials.secret)
      )
        return probed;
      return {
        ok: false,
        message: probed.ok
          ? SHORT_URL_SECRET_MESSAGE
          : `${SHORT_URL_SECRET_MESSAGE} Separately: ${probed.message}`,
        details: { ...probed.details, credentialsAccepted: probed.ok, gatewaySecret: 'too_short' },
      };
    },
    async discover(ctx, options) {
      if (mapping.id === 'typeform')
        return {
          ...(await discoverTypeform(ctx.credentials, options, runtime.discoveryFetch)),
          ...(ctx.config.form_mode === 'all' ? { coverage: typeformCoverage(ctx) } : {}),
        };
      return {
        streams:
          mapping.id === 'zoom' && ctx.config.product === 'events'
            ? ['registrations', 'session_attendance']
            : mapping.id === 'hubspot'
              ? ['contacts', 'companies']
              : Object.keys(mapping.streams),
        triggers: mapping.piece.triggers.map((t) => ({ name: t.name, kind: t.kind })),
        piece: mapping.piece.name,
        version: mapping.piece.version,
        ...(mapping.id === 'hubspot'
          ? { enrichmentProperties: HubSpotPropertyMap.parse({}), companies: true }
          : {}),
      };
    },
    async backfill(ctx, cursor) {
      if (mapping.id === 'calendly') requireCalendlyAccount(ctx.config, ctx.credentials);
      requireCommentScope(ctx);
      if (mapping.id === 'zoom') requireWebinarInstanceScope(ctx);
      if (!ctx.config.enabled) throw new Error('Piece connection is disabled');
      if (mapping.id === 'typeform' && ctx.config.form_mode !== 'all' && !ctx.config.form_id)
        throw new PieceCredentialError('Choose a Typeform form before importing responses.');
      if (isSinkOnlyPiece(mapping)) {
        throw new Error(
          `piece:${mapping.id} is a sink-only connection: nothing ingests from it. It exists to ` +
            'hold the credential a sink writes with — see `ocmgr sink create --mapping ' +
            `${mapping.id}\`.`,
        );
      }
      const scope = backfillScope(mapping, ctx.config);
      if (
        cursor &&
        (cursor.scope !== undefined
          ? cursor.scope !== scope
          : cursor.step !== 0 || cursor.cursor != null)
      )
        throw new ConnectorCheckpointError(
          'Piece backfill checkpoint is unscoped or its source settings/mapping changed; restart with --cursor null',
        );
      if (mapping.id === 'hubspot') {
        const page = await hubSpotBackfill(mapping, ctx, cursor, runtime);
        return {
          ...page,
          nextCursor: page.nextCursor === null ? null : { ...page.nextCursor, scope },
        };
      }
      if (mapping.id === 'typeform' && ctx.config.form_mode === 'all') {
        const out = await typeformAllBackfill(
          mapping,
          ctx,
          cursor?.cursor,
          typeformRequest(mapping, ctx, runtime),
        );
        return {
          ...out.page,
          nextCursor: out.cursor === null ? null : { step: 0, cursor: out.cursor, scope },
        };
      }
      const step = cursor?.step ?? 0,
        recipe = mapping.piece.backfill[step];
      if (!recipe) throw new Error('Invalid piece recipe step');
      const out = await runRecipe(mapping, recipe, ctx, cursor?.cursor, runtime);
      // A poll says this through the connection's warnings; a backfill has only
      // its run, and a complete run with nothing readable would read as success.
      // It resumes at this position, so a retry after a reconnect finishes it.
      if (out.page.stats.walkRefusedAll) throw new PieceHttpError(403);
      return {
        ...out.page,
        pieceStore: out.store,
        nextCursor:
          out.cursor !== null
            ? { step, cursor: out.cursor, scope }
            : step + 1 < mapping.piece.backfill.length
              ? { step: step + 1, scope }
              : null,
      };
    },
    async handleWebhook(received, req) {
      if (mapping.id === 'calendly') requireCalendlyAccount(received.config, received.credentials);
      const ctx = {
        ...received,
        pieceAdmissionDeadline: Date.now() + PIECE_WEBHOOK_ADMISSION_MS,
      };
      if (!ctx.webhookVerified || !ctx.config.enabled)
        throw new Error('Piece webhook must come from the authenticated gateway');
      const trigger = mapping.piece.triggers.find(
        (t) => t.kind === 'WEBHOOK' || t.kind === 'gateway' || t.kind === 'signed-webhook',
      );
      if (!trigger) throw new Error('Piece has no webhook recipe');
      const payload: unknown = JSON.parse(req.rawBody);
      if (mapping.id === 'typeform' && !matchesTypeformSelection(ctx.config, payload))
        return {
          ...EMPTY_PAGE(),
          providerEventId: createHash('sha256').update(req.rawBody).digest('hex'),
        };
      if (mapping.id === 'typeform' && ctx.config.form_mode === 'all')
        return {
          ...typeformAllWebhook(mapping, ctx, payload),
          providerEventId: createHash('sha256').update(req.rawBody).digest('hex'),
        };
      if (trigger.signature !== undefined) {
        // The host subscribed this webhook and the gateway checked its signature;
        // the record is where the piece's own `run` would have found it.
        const page = mapPieceResult(
          mapping,
          trigger.stream,
          jsonPointer(payload, trigger.signature.records) ?? [],
          ctx,
        );
        if (mapping.id === 'calendly') {
          page.events = [];
          if (page.activities.length > 0) {
            const current = await currentCalendlyEvent(
              mapping,
              ctx,
              jsonPointer(payload, '/payload/scheduled_event/uri'),
              runtime,
            );
            page.events = current === null ? [] : pieceEvents(mapping, 'scheduled_events', current);
          }
        }
        return {
          ...page,
          ...(ctx.pieceStore ? { pieceStore: ctx.pieceStore } : {}),
          providerEventId: createHash('sha256').update(req.rawBody).digest('hex'),
        };
      }
      if (mapping.id === 'hubspot')
        return {
          ...(await hubSpotWebhook(mapping, ctx, payload, runtime)),
          providerEventId: createHash('sha256').update(req.rawBody).digest('hex'),
        };
      let store = ctx.pieceStore ?? {};
      let page: BackfillPage;
      if (trigger.kind === 'WEBHOOK') {
        const outcome = await callPiece(
          mapping,
          ctx,
          {
            kind: 'trigger-run',
            name: trigger.name,
            // The reviewed config is the trigger's props, as on enable.
            propsValue: ctx.config,
            payload: { body: payload, headers: req.headers, method: req.method },
            webhookUrl: req.url,
          },
          runtime,
          10000,
        );
        page = mapPieceResult(mapping, trigger.stream, outcome.result, ctx);
        store = outcome.store;
      } else {
        const events = Array.isArray(payload) ? payload : [payload];
        if (events.length > 100) throw new Error('Too many piece events');
        page = { fragments: [], activities: [], nextCursor: null, stats: {} };
        const hydrate = trigger.hydrate;
        if (!hydrate) throw new Error('Missing webhook hydration recipe');
        const ids = [
          ...new Set(
            events.map((event) =>
              z
                .union([z.string().min(1).max(128), z.number().int().nonnegative()])
                .parse(jsonPointer(event, hydrate.id)),
            ),
          ),
        ];
        for (const id of ids) {
          const outcome = await callPiece(
            mapping,
            ctx,
            {
              kind: 'action',
              name: 'custom_api_call',
              propsValue: {
                method: 'GET',
                url: { url: hydrate.path.replace('{id}', encodeURIComponent(String(id))) },
                queryParams: { properties: 'email,firstname,lastname,company,jobtitle' },
                headers: {},
                body_type: 'none',
                failsafe: false,
                timeout: 10,
                followRedirects: false,
              },
            },
            runtime,
            10000,
          );
          if (Number(record(outcome.result).status ?? 200) !== 200)
            throw new Error('Piece hydration failed');
          const mapped = mapPieceResult(
            mapping,
            trigger.stream,
            jsonPointer(outcome.result, hydrate.records),
            ctx,
          );
          page.fragments.push(...mapped.fragments);
          page.activities.push(...mapped.activities);
          if (mapped.presence) page.presence = [...(page.presence ?? []), ...mapped.presence];
          store = outcome.store;
        }
      }
      return {
        ...page,
        pieceStore: store,
        providerEventId: createHash('sha256').update(req.rawBody).digest('hex'),
      };
    },
  };
  // Polling recipes and sink credentials have no inbound webhook surface.
  if (
    !mapping.piece.triggers.some(
      (t) => t.kind === 'WEBHOOK' || t.kind === 'gateway' || t.kind === 'signed-webhook',
    )
  ) {
    delete connector.handleWebhook;
  }
  const signed = signedWebhookTrigger(mapping);
  if (signed !== undefined) {
    // Network-free, before durable intake: the vendor's HMAC with this
    // connection's signing key, beside the gateway's secret URL.
    connector.verifyWebhook = (ctx, req) => {
      if (mapping.id === 'calendly') requireCalendlyAccount(ctx.config, ctx.credentials);
      const key = ctx.credentials[signed.signature.credential] ?? '';
      const now = Date.parse(ctx.now());
      if (
        !verifyWebhookSignature(
          signed.signature.scheme,
          key,
          req.headers,
          Buffer.from(req.rawBody, 'utf8'),
          Number.isFinite(now) ? now : Date.now(),
        )
      )
        throw new Error('Invalid piece webhook signature');
    };
  }
  return connector;
}

export { callPiece, type PieceConfig, PieceHttpError, type PieceRuntime } from './runtime.js';
