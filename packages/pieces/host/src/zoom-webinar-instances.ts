import {
  type BackfillPage,
  type ConnectorContext,
  compareInstants,
  PieceCredentialError,
  preciseIsoTimestamp,
  providerText,
} from '@ocmgr/core';
import { z } from 'zod';
import { type PieceConfig, PieceHttpError } from './runtime.js';

export const ZOOM_PAST_INSTANCES_SCOPE = 'webinar:read:list_past_instances';
export const historicalWebinars = (config: Record<string, unknown>) =>
  config.product !== 'events' && config.webinar_attendance === 'all-occurrences';

export function requireWebinarInstanceScope(ctx: ConnectorContext<PieceConfig>) {
  if (!historicalWebinars(ctx.config) || !ctx.credentials.scope) return;
  const scopes = ctx.credentials.scope.split(/\s+/);
  if (
    !scopes.some((scope) =>
      [
        ZOOM_PAST_INSTANCES_SCOPE,
        `${ZOOM_PAST_INSTANCES_SCOPE}:admin`,
        'webinar:read',
        'webinar:read:admin',
      ].includes(scope),
    )
  )
    throw new PieceCredentialError(
      `Reconnect Zoom with ${ZOOM_PAST_INSTANCES_SCOPE} to read earlier webinar occurrences.`,
    );
}

/** Zoom's documented lifetime for a `next_page_token`. */
const PAGE_TOKEN_TTL_MS = 15 * 60_000;

/**
 * Whether a refused request means the page token it carried has expired, so the
 * walk should clear it and restart the stage. A checkpoint can outlive a token:
 * a worker outage, or a walk held after a failure, and nothing else restarts a
 * poll cursor.
 *
 * Zoom's exact 4xx is not verified live, so any 4xx but a rate limit counts. A
 * token younger than its lifetime does not: that refusal is not expiry, and
 * restarting would loop forever on a stage Zoom cannot page, without ever
 * reporting a failure. It is rethrown, and the retry after the failure's backoff
 * restarts once the token has aged. A checkpoint without `tokenAt` has an
 * unknown age and restarts.
 */
export function pageTokenExpired(
  error: unknown,
  token: string | null,
  tokenAt: string | undefined,
  now: string,
) {
  if (token === null || !(error instanceof PieceHttpError)) return false;
  if (error.status < 400 || error.status >= 500 || error.status === 429) return false;
  return tokenAt === undefined || Date.parse(now) - Date.parse(tokenAt) >= PAGE_TOKEN_TTL_MS;
}

/** Zoom has no such series or occurrence: deleted, or not held yet. */
export const goneFromZoom = (error: unknown) =>
  error instanceof PieceHttpError && (error.status === 404 || error.status === 410);

/**
 * Zoom refused this read. One 403 cannot say whether it is about this resource or
 * the whole grant, and retrying it in place holds up everything behind it, so a
 * walk moves on and lets the rest of the cycle decide: a kind of read that answered
 * anywhere still works, and one that never answered may mean the grant lost access.
 * That verdict is the `walkRefusedAll` stat on the cycle's last page. Every cycle
 * lists afresh and asks again, so a skipped read is not lost. A refused cycle costs
 * fewer requests than a healthy one, so moving on needs no further bound. Zoom's
 * own refusals have not been observed live; this reads the status alone.
 */
export const refusedByZoom = (error: unknown) =>
  error instanceof PieceHttpError && error.status === 403;

/** The kinds of read a walk has seen answer, and the kinds it has seen refused. */
export const walkKinds = <const K extends readonly [string, ...string[]]>(kinds: K) =>
  z.array(z.enum(kinds)).max(kinds.length).optional();

export function noteKind<K extends string>(seen: K[] | undefined, kind: K): K[] {
  return seen?.includes(kind) ? seen : [...(seen ?? []), kind];
}

export const everyReadRefused = <K extends string>(
  reads: readonly K[] | undefined,
  refusals: readonly K[] | undefined,
) => (refusals ?? []).some((kind) => !reads?.includes(kind));

const MAX_SEEN = 10_000;
const MAX_CHECKPOINT_BYTES = 512 * 1024;

// Separate Zoom scopes, so one answering says nothing about the other.
const READ_KINDS = ['series', 'occurrences'] as const;
const Id = z.string().regex(/^[0-9]{9,12}$/);
const Uuid = z.string().regex(/^[A-Za-z0-9+/_=-]{1,128}$/);
const Token = z.string().min(1).max(2048).nullable();
const Webinar = z.strictObject({ id: Id, title: z.string().max(512) });
const Instance = z.object({
  uuid: Uuid,
  occurrence_id: z.preprocess(
    (value) => (value == null || value === '' ? undefined : value),
    z
      .string()
      .regex(/^[0-9]{1,32}$/)
      .optional(),
  ),
  start_time: z.iso.datetime({ offset: true }),
});
const State = z.strictObject({
  stage: z.enum(['webinars', 'instances', 'participants']),
  next: Token,
  tokenAt: z.iso.datetime({ offset: true }).optional(),
  webinars: z.array(Webinar).max(10_000),
  listed: z.array(Id).max(10_000),
  instances: z.array(Instance).max(1000),
  seen: z.array(z.string().max(280)).max(MAX_SEEN),
  pages: z.number().int().min(0).max(1000),
  reads: walkKinds(READ_KINDS),
  refusals: walkKinds(READ_KINDS),
});
const row = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const text = (value: unknown, max = 512) => providerText(value, max) ?? '';
const actorId = (value: unknown) =>
  typeof value === 'string' && value.length <= 256 ? value.trim() : '';
const items = (body: Record<string, unknown>, key: string, max = 300) =>
  z.array(z.unknown()).max(max).parse(body[key]);
function bounded(value: unknown) {
  if (value == null) return;
  if (Buffer.byteLength(JSON.stringify(value), 'utf8') > MAX_CHECKPOINT_BYTES)
    throw new Error('Zoom webinar occurrences exceed the 512 KiB checkpoint limit');
}
function next(body: Record<string, unknown>, previous: string | null) {
  const token = Token.parse(body.next_page_token || null);
  if (token && token === previous) throw new Error('Zoom webinar pagination did not advance');
  return token;
}
export function webinarUuidPath(uuid: string) {
  const valid = Uuid.parse(uuid);
  const encoded = encodeURIComponent(valid);
  return valid.startsWith('/') || valid.includes('//') ? encodeURIComponent(encoded) : encoded;
}

/** One request per checkpoint. Only metadata and deduplication IDs enter cursors.
 * A recurring series remains one event; past instances add session attendance,
 * using the existing event_attended key for series participation. Import dedup
 * preserves any already-recorded series attendance and registration identity.
 */
export async function zoomWebinarInstancesPage(
  read: (path: string, query: Record<string, unknown>) => Promise<unknown>,
  ctx: ConnectorContext<PieceConfig>,
  cursor: unknown,
  verify = false,
) {
  requireWebinarInstanceScope(ctx);
  bounded(cursor);
  const state =
    cursor == null
      ? State.parse({
          stage: 'webinars',
          next: null,
          webinars: [],
          listed: [],
          instances: [],
          seen: [],
          pages: 0,
        })
      : State.parse(cursor);
  const page: BackfillPage = {
    fragments: [],
    activities: [],
    events: [],
    nextCursor: null,
    stats: {},
  };
  const query = { page_size: 300, ...(state.next ? { next_page_token: state.next } : {}) };
  // Listed webinars and `seen` stay: a re-read page dedups against them.
  const readPage = async (path: string, params: Record<string, unknown>) => {
    try {
      return row(await read(path, params));
    } catch (error) {
      if (!pageTokenExpired(error, state.next, state.tokenAt, ctx.now())) throw error;
      state.next = null;
      state.tokenAt = undefined;
      state.pages = 0;
      page.stats.pageTokenRestarts = 1;
      return null;
    }
  };
  const nextPage = (body: Record<string, unknown>) => {
    state.next = next(body, state.next);
    state.tokenAt = state.next ? ctx.now() : undefined;
  };
  const nextSeries = () => {
    state.webinars.shift();
    state.stage = 'instances';
  };
  const nextOccurrence = () => {
    state.instances.shift();
    state.next = null;
    state.tokenAt = undefined;
    state.seen = [];
    state.pages = 0;
    if (!state.instances.length) nextSeries();
  };
  const finish = () => {
    State.parse(state);
    bounded(state);
    const done = state.stage !== 'webinars' && !state.webinars.length;
    if (done && everyReadRefused(state.reads, state.refusals)) page.stats.walkRefusedAll = 1;
    return { page, cursor: done ? null : state };
  };
  const refused = (kind: (typeof READ_KINDS)[number]) => {
    state.refusals = noteKind(state.refusals, kind);
    page.stats[kind === 'series' ? 'seriesRefused' : 'occurrencesRefused'] = 1;
    page.warnings = [
      `Zoom refused (HTTP 403) a past webinar ${kind === 'series' ? 'series' : 'occurrence'}, so it was skipped; the next walk asks again.`,
    ];
  };
  if (state.stage === 'webinars') {
    state.pages++;
    if (state.pages > 1000) throw new Error('Zoom webinar listing exceeds the page limit');
    const body = await readPage('/users/me/webinars', { ...query, type: 'scheduled' });
    if (!body) return { page, cursor: state };
    const listed = new Set(state.listed);
    for (const value of items(body, 'webinars')) {
      const webinar = row(value),
        id = Id.safeParse(String(webinar.id));
      // Single webinars keep their existing attendance contract. The listing can
      // repeat a recurring numeric ID once per scheduled occurrence.
      if (!id.success || ![6, 9].includes(Number(webinar.type)) || listed.has(id.data)) continue;
      listed.add(id.data);
      state.listed.push(id.data);
      state.webinars.push({ id: id.data, title: text(webinar.topic) });
    }
    nextPage(body);
    if (!state.next) {
      state.stage = 'instances';
      state.pages = 0;
    }
  } else {
    const webinar = state.webinars[0];
    if (!webinar) return { page, cursor: null };
    if (state.stage === 'instances') {
      // An empty successful list means no retained instances. Never translate
      // permission errors or an unavailable report into invented zero attendance:
      // a series Zoom no longer has is skipped and counted, so that it cannot hold
      // up the series behind it, and a later walk reads it if it reappears. A
      // refusal moves on too (`refusedByZoom`), except when verifying: that is a
      // real check of this grant, and a refusal is its answer.
      let body: Record<string, unknown>;
      try {
        body = row(await read(`/past_webinars/${webinar.id}/instances`, {}));
      } catch (error) {
        if (goneFromZoom(error)) page.stats.seriesUnavailable = 1;
        else if (refusedByZoom(error) && !verify) refused('series');
        else throw error;
        nextSeries();
        return finish();
      }
      state.reads = noteKind(state.reads, 'series');
      const unique = new Map<string, z.infer<typeof Instance>>();
      for (const value of items(body, 'webinars', 1000)) {
        const instance = Instance.parse(value);
        unique.set(instance.uuid, instance);
      }
      state.instances = [...unique.values()].sort((a, b) =>
        compareInstants(a.start_time, b.start_time),
      );
      state.stage = 'participants';
      if (!state.instances.length) nextSeries();
    } else {
      state.pages++;
      if (state.pages > 1000) throw new Error('Zoom webinar report exceeds the page limit');
      const instance = state.instances[0];
      if (!instance) throw new Error('Invalid Zoom webinar occurrence checkpoint');
      let body: Record<string, unknown> | null;
      try {
        body = await readPage(`/past_webinars/${webinarUuidPath(instance.uuid)}/participants`, {
          ...query,
          include_fields: 'registrant_id',
        });
      } catch (error) {
        if (goneFromZoom(error)) page.stats.occurrencesUnavailable = 1;
        else if (refusedByZoom(error)) refused('occurrences');
        else throw error;
        nextOccurrence();
        return finish();
      }
      if (!body) return { page, cursor: state };
      state.reads = noteKind(state.reads, 'occurrences');
      // Earlier pages are already committed. Choose the earliest join on this
      // page before checkpointing its actors, keeping participant data local.
      const seen = new Set(state.seen);
      const joins = new Map<string, { person: Record<string, unknown>; at: string }>();
      for (const value of items(body, 'participants')) {
        const person = row(value);
        const registrant = actorId(person.registrant_id),
          user = actorId(person.id);
        const identity = registrant ? `registrant:${registrant}` : user ? `zoom_user:${user}` : '';
        const at = z.iso.datetime({ offset: true }).safeParse(person.join_time);
        if (!identity || !at.success) {
          page.stats.missingIdentityOrTime = (page.stats.missingIdentityOrTime ?? 0) + 1;
          continue;
        }
        if (seen.has(identity)) continue;
        const previous = joins.get(identity);
        if (!previous || compareInstants(at.data, previous.at) < 0)
          joins.set(identity, { person, at: at.data });
      }
      const startsAt = preciseIsoTimestamp(instance.start_time);
      for (const [identity, { person, at }] of joins) {
        state.seen.push(identity);
        const email = z.email().max(320).safeParse(person.user_email);
        for (const [field, value] of [
          ['name', text(person.name)],
          ['email', email.success ? email.data.toLowerCase() : ''],
        ] as const) {
          if (value)
            page.fragments.push({
              source: 'generic',
              connectionId: ctx.connectionId,
              externalId: identity,
              field,
              value,
              verified: false,
              observedAt: ctx.now(),
              ingestRunId: ctx.ingestRunId,
            });
        }
        const base = {
          source: 'generic',
          connectionId: ctx.connectionId,
          ingestRunId: ctx.ingestRunId,
          identityExternalId: identity,
          occurredAt: preciseIsoTimestamp(at),
        } as const;
        const payload = {
          ...(webinar.title.trim() ? { title: webinar.title } : {}),
          thread_ref: `zoom:event:${webinar.id}`,
          event_id: webinar.id,
          attendance_basis: 'joined',
        };
        // The SAME legacy key fills series participation for older-only actors;
        // append-only ingestion keeps previously observed rows/times unchanged.
        page.activities.push({
          ...base,
          type: 'event_attended',
          externalId: `${webinar.id}:${identity}:event_attended`,
          payload,
        });
        page.activities.push({
          ...base,
          type: 'session_attended',
          externalId: `${webinar.id}:instance:${instance.uuid}:${identity}:session_attended`,
          payload: {
            ...payload,
            session_id: instance.uuid,
            ...(instance.occurrence_id ? { occurrence_id: instance.occurrence_id } : {}),
            session_starts_at: startsAt,
          },
        });
      }
      nextPage(body);
      if (!state.next) nextOccurrence();
      else trimSeen(state);
    }
  }
  return finish();
}

/**
 * `seen` only saves re-reading: a repeat keeps its activity keys, so ingestion
 * retains the row and time first recorded. A report too large to remember is
 * still walked, forgetting its oldest entries, rather than failing the checkpoint.
 */
function trimSeen(state: z.infer<typeof State>) {
  if (state.seen.length > MAX_SEEN) state.seen = state.seen.slice(-MAX_SEEN);
  while (
    state.seen.length > 0 &&
    Buffer.byteLength(JSON.stringify(state), 'utf8') > MAX_CHECKPOINT_BYTES
  )
    state.seen = state.seen.slice(Math.ceil(state.seen.length / 2));
}
