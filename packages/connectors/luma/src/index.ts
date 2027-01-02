import { createHash } from 'node:crypto';
import {
  type BackfillPage,
  type CommunityEvent,
  type Connector,
  type ConnectorContext,
  type ConnectorSetup,
  compareInstants,
  DiscoveryOptions,
  instantMillis,
  linkSettingsFrom,
  preciseIsoTimestamp,
  subMillisecondDigits,
  verificationFailure,
} from '@ocmgr/core';
import { z } from 'zod';
import { type ClientOptions, LumaApiError, LumaClient } from './client.js';
import {
  LumaConfig,
  LumaCursor,
  PENDING_KEY,
  PendingCoverage,
  SETTLED_KEY,
  SettledCoverage,
  STATE_KEY,
  Watermarks,
} from './config.js';
import { checkedInAt, communityEvent, Guest, parseGuest } from './parse.js';
import {
  dropLegacyCancellations,
  lumaWebhookPayload,
  parseLumaWebhook,
  verifyLumaWebhook,
} from './webhook.js';

export * from './client.js';
export * from './config.js';
export * from './webhook.js';

export const lumaSetup: ConnectorSetup = {
  auth: { kind: 'secret' },
  inputs: [
    { name: 'apiKey', label: 'Calendar API key', kind: 'secret', required: true },
    {
      name: 'webhookSecret',
      label: 'Webhook signing secret',
      kind: 'secret',
      required: false,
    },
    {
      name: 'since',
      label: 'Events since (ISO date)',
      kind: 'string',
      required: false,
      description: 'Defaults to two years ago; upcoming events through 90 days are also read.',
    },
    { name: 'pageSize', label: 'Page size', kind: 'json', required: false },
    {
      name: 'trustEmails',
      label: 'Trust self-registered Luma account emails',
      kind: 'boolean',
      required: false,
      description: 'Off by default. Host-invited guests always remain unverified.',
    },
  ],
  humanSteps: [
    {
      human_url: 'https://luma.com/calendar/manage/api-keys',
      what_to_say:
        'Luma Plus is required. Generate a key for this calendar and store it as apiKey in the connection vault.',
    },
  ],
  verify: {
    description: 'Checks the current user, calendar and event-list access; explains email trust.',
  },
};
const Envelope = z.object({
  entries: z.array(z.unknown()),
  has_more: z.boolean(),
  // The contract lists an optional string; a last page may also send null, as
  // many cursor APIs do. `next` refuses a missing cursor while has_more is true.
  next_cursor: z.string().nullish(),
});
const RosterGuest = Guest.pick({
  id: true,
  user_id: true,
  approval_status: true,
  registered_at: true,
  joined_at: true,
  event_tickets: true,
});
/**
 * Registrations, check-ins and join-link clicks stop changing once an event is
 * over. Guest lists are re-read until this long after an event ends, then once
 * more; after that a poll only re-lists the event itself (its row is still
 * upserted, so a rename is seen, and a move later makes it live again).
 * Without this every 30-minute poll would re-read the guests of every event
 * in the two-year window, and the whole guest list of every online one.
 */
export const SETTLE_DAYS = 14;
const completeKey = (eventId: string) => `${eventId}:complete`;
const DAY = 86_400_000;
// Adding whole days leaves the fractional digits beyond Date's precision intact.
function daysLater(value: string, days: number): string {
  const shifted = new Date(instantMillis(value) + days * DAY).toISOString();
  return `${shifted.slice(0, -1)}${subMillisecondDigits(value)}Z`;
}
const settlesAt = (event: CommunityEvent) => daysLater(event.endsAt ?? event.startsAt, SETTLE_DAYS);
/** Whether `event` starts at or after `from` and had settled by `through`. */
function inBand(event: CommunityEvent, from: string, through: string): boolean {
  return (
    compareInstants(event.startsAt, from) >= 0 && compareInstants(settlesAt(event), through) <= 0
  );
}
/**
 * Whether a completed walk already gave this event its final guest pass: the
 * trusted coverage, or the pending one the walk in progress is checking.
 */
function covered(event: CommunityEvent, coverage: readonly SettledCoverage[]): boolean {
  return coverage.some((c) => inBand(event, c.from, c.through));
}
// The digest version requires a successful roster read for an event to count.
const EMPTY_DIGEST = '0:0:rosters';
const PASS_START_KEY = 'luma:uses-pass-start';
/** `started` while the re-read that fills in attribution walks, `true` once it has finished. */
const READS_ATTRIBUTION_KEY = 'luma:reads-attribution';
/**
 * An order-independent count and sum of the listed events' ids.
 * A false mismatch (an event listed twice across a page boundary, say) costs
 * one re-read of newly settled guest lists; it never trusts too much.
 */
function updateDigest(digest: string | null, id: string, delta: 1 | -1 = 1): string {
  // The next fresh walk replaces an in-flight digest from an older version.
  if (digest !== null && !digest.endsWith(':rosters')) return digest;
  const [count, sum] = (digest ?? EMPTY_DIGEST).split(':');
  const h = createHash('sha256').update(id).digest().readUIntBE(0, 6);
  return `${Number(count) + delta}:${(Number(sum) + delta * h + 2 ** 48) % 2 ** 48}:rosters`;
}
function needsGuestWalk(
  event: CommunityEvent,
  marks: Record<string, string>,
  coverage: readonly SettledCoverage[],
): boolean {
  if (covered(event, coverage)) return false;
  const complete = marks[completeKey(event.externalId)];
  if (!complete) return true;
  return compareInstants(complete, settlesAt(event)) < 0;
}
/** The default listing window: two years back from now. */
function defaultWindowStart(now: string): string {
  const since = new Date(instantMillis(now));
  since.setUTCFullYear(since.getUTCFullYear() - 2);
  return since.toISOString();
}
/** The earliest start the event listing asks Luma for. */
function windowStart(ctx: ConnectorContext<LumaConfig>): string {
  return ctx.config.since ? preciseIsoTimestamp(ctx.config.since) : defaultWindowStart(ctx.now());
}
function inEventWindow(ctx: ConnectorContext<LumaConfig>, event: CommunityEvent): boolean {
  return (
    compareInstants(event.startsAt, windowStart(ctx)) >= 0 &&
    compareInstants(event.startsAt, daysLater(ctx.now(), 90)) <= 0
  );
}
/**
 * Keep the piece store bounded; it is refused past 1 MB, which would halt the
 * connection. Dropping a watermark is always safe, never a loss: the worst it
 * costs is one full guest walk, whose rows deduplicate by key.
 *
 * - A listed event that a completed walk covers (`SETTLED_KEY`) needs no mark
 *   at all: the coverage says its final pass happened. So with `since` fixed
 *   years back the store holds marks only for events that can still change,
 *   or that settled since the last completed walk began.
 * - A listed event that has settled needs only its `:complete` mark until a
 *   walk covers it; its two guest-walk watermarks go (a later move re-walks it
 *   whole).
 * - An event's marks all go once its final pass is older than the listing
 *   window by the settle period and older than `SETTLE_DAYS` itself. A settled
 *   event's final pass came at least `SETTLE_DAYS` after its start, so such an
 *   event started before the window and is never listed again; a live event
 *   is re-walked every poll, so its pass is never that old.
 *
 * Cancellations are not here: `community_events` keeps them, and a listing
 * cannot undo one (`cancellationKnown`).
 */
function prune(
  ctx: ConnectorContext<LumaConfig>,
  marks: Record<string, string>,
  coverage: readonly SettledCoverage[],
  listed: readonly CommunityEvent[],
  settled: ReadonlySet<string>,
): void {
  const now = Date.parse(ctx.now());
  const start = instantMillis(windowStart(ctx));
  for (const event of listed) {
    if (covered(event, coverage)) {
      for (const suffix of ['complete', 'registered_at', 'checked_in_at'])
        delete marks[`${event.externalId}:${suffix}`];
    } else if (settled.has(event.externalId)) {
      delete marks[`${event.externalId}:registered_at`];
      delete marks[`${event.externalId}:checked_in_at`];
    }
  }
  for (const [key, value] of Object.entries(marks)) {
    if (!key.endsWith(':complete')) continue;
    const at = Date.parse(value);
    if (at < start + SETTLE_DAYS * DAY && at < now - SETTLE_DAYS * DAY) {
      const id = key.slice(0, -':complete'.length);
      for (const suffix of ['complete', 'registered_at', 'checked_in_at'])
        delete marks[`${id}:${suffix}`];
    }
  }
}
interface Coverage {
  /** Trusted: a later walk listed the same settled events (`SETTLED_KEY`). */
  settled: SettledCoverage | undefined;
  /** Recorded by the last completed walk, awaiting that check (`PENDING_KEY`). */
  pending: PendingCoverage | undefined;
}
const coverages = (c: Coverage): SettledCoverage[] => [
  ...(c.settled ? [c.settled] : []),
  ...(c.pending ? [{ from: c.pending.from, through: c.pending.through }] : []),
];
/**
 * The piece store a page commits: the marks and the coverage, with legacy
 * cancellation keys removed. Cancellations belong in `community_events`.
 */
function storeFor(
  ctx: ConnectorContext<LumaConfig>,
  marks: Record<string, string>,
  coverage: Coverage,
): Record<string, unknown> {
  const store: Record<string, unknown> = {
    ...(dropLegacyCancellations(ctx.pieceStore) ?? ctx.pieceStore),
    [STATE_KEY]: marks,
  };
  if (coverage.settled) store[SETTLED_KEY] = coverage.settled;
  else delete store[SETTLED_KEY];
  if (coverage.pending) store[PENDING_KEY] = coverage.pending;
  else delete store[PENDING_KEY];
  return store;
}
/** Whether the coverage this walk records when it completes will include `event`. */
function coveredWhenComplete(c: LumaCursor, event: CommunityEvent): boolean {
  return c.cycleStart !== null && c.cycleFrom !== null && inBand(event, c.cycleFrom, c.cycleStart);
}
/**
 * The last page of a walk that began at the top of the listing: every event it
 * listed that had settled when it began has had its final pass by now, so it
 * records that as pending coverage, with the digest of what it listed.
 *
 * It also settles the pending coverage it found. If this walk listed the same
 * settled events inside it, nothing was missed while that
 * walk ran, and it becomes trusted. If not — an event created, deleted or moved
 * across a page boundary mid-walk — all coverage is dropped, including trusted
 * coverage: a newly listed historical event can fall inside that older band,
 * too. The digest cannot tell which band changed, so the next walk reads all
 * settled guest lists rather than permanently skipping that event's guests.
 *
 * A resumed cursor without coverage fields records nothing; the next fresh
 * walk supplies them.
 *
 * Coverage limits (https://ocmgr.com/docs/sources/coverage): an event both walks miss
 * counts as covered; and if every walk disagrees with the one before, nothing
 * is ever trusted, so each mismatch re-reads every settled guest list
 * (bounded by the listing window, since a walk prunes the marks
 * of events its own coverage will hold).
 */
function completedCoverage(
  ctx: ConnectorContext<LumaConfig>,
  c: LumaCursor,
  previous: Coverage,
  marks: Record<string, string>,
): Coverage {
  if (c.cycleStart === null || c.cycleFrom === null || !c.ownDigest?.endsWith(':rosters'))
    return previous;
  // Every still-live event got a completion mark during this whole walk.
  // Discard older or partial marks, including an event Luma removed between
  // polls. With a fixed historical `since` those could never age out of the
  // listing window. If the event returns, the next roster read starts fresh.
  const started = c.cycleStart;
  for (const key of Object.keys(marks)) {
    const eventId = key.slice(0, key.lastIndexOf(':'));
    const complete = marks[completeKey(eventId)];
    if (!complete || compareInstants(complete, started) < 0) delete marks[key];
  }
  if (c.verify !== null && c.verifyDigest !== c.verify.digest)
    return { settled: undefined, pending: undefined };
  const start = windowStart(ctx);
  const settled =
    c.verify === null
      ? previous.settled
      : {
          from: compareInstants(c.verify.from, start) > 0 ? c.verify.from : start,
          through: c.verify.through,
        };
  return {
    settled,
    pending: { from: c.cycleFrom, through: c.cycleStart, digest: c.ownDigest },
  };
}
function next(raw: z.infer<typeof Envelope>, previous: string | null): string | null {
  if (!raw.has_more) return null;
  if (!raw.next_cursor || raw.next_cursor === previous)
    throw new Error('Luma returned a non-advancing page cursor.');
  return raw.next_cursor;
}
export function createLumaConnector(
  options: ClientOptions = {},
): Connector<LumaConfig, LumaCursor> {
  const client = (ctx: ConnectorContext<LumaConfig>) => {
    if (!ctx.credentials.apiKey)
      throw new Error(
        'Luma calendar API key missing; store apiKey in the connection vault. Luma Plus is required.',
      );
    return new LumaClient(ctx.credentials.apiKey, {
      ...options,
      deferRateLimits: ctx.deferRateLimits ?? options.deferRateLimits ?? false,
    });
  };
  const eventPage = async (
    ctx: ConnectorContext<LumaConfig>,
    after: string | null,
    limit = ctx.config.pageSize,
    from: string | null = null,
  ) => {
    const start = windowStart(ctx);
    return Envelope.parse(
      await client(ctx).get(
        '/v1/calendars/events/list',
        {
          after: from && (!ctx.config.since || compareInstants(from, start) >= 0) ? from : start,
          before: daysLater(ctx.now(), 90),
          sort_column: 'start_at',
          sort_direction: 'desc',
          pagination_cursor: after ?? undefined,
          pagination_limit: limit,
        },
        ctx.signal,
      ),
    );
  };
  const calendarFor = async (api: LumaClient, signal?: AbortSignal) =>
    z
      .object({ id: z.string().min(1), name: z.string() })
      .parse(await api.get('/v1/calendars/get', {}, signal));
  const readEvent = async (api: LumaClient, id: string, signal?: AbortSignal) => {
    const raw = await api.get('/v1/events/get', { event_id: id }, signal);
    const owner = z
      .object({ id: z.string(), calendar_id: z.string().nullish(), access: z.string() })
      .parse(raw);
    return {
      raw,
      id: owner.id,
      managedCalendar: owner.access === 'manage' ? owner.calendar_id : null,
    };
  };
  const eventForCalendar = async (
    api: LumaClient,
    calendarId: string,
    id: string,
    signal?: AbortSignal,
  ) => {
    const event = await readEvent(api, id, signal);
    return event.id === id && event.managedCalendar === calendarId ? event.raw : null;
  };
  return {
    name: 'luma',
    source: 'luma',
    durableState: true,
    webhookSecretKey: 'webhookSecret',
    verifyWebhook: verifyLumaWebhook,
    async handleWebhook(ctx, req) {
      if (!ctx.webhookVerified) verifyLumaWebhook(ctx, req);
      const payload = lumaWebhookPayload(JSON.parse(req.rawBody));
      const result = parseLumaWebhook(ctx, payload);
      const event = result.events?.[0];
      if (!event) return result;
      // Every webhook can carry an older event snapshot, including guest
      // receipts replayed after a rename or move.
      // Hydrate after authentication, including on durable replay: an old
      // receipt must not restore its old title/date over newer source facts.
      const api = client(ctx);
      const calendar = await calendarFor(api, ctx.signal);
      const current = await readEvent(api, event.externalId, ctx.signal).catch((error: unknown) => {
        if (error instanceof LumaApiError && error.status === 404) return null;
        throw error;
      });
      if (current && current.id !== event.externalId)
        throw new Error('Luma returned a different event.');
      if (current?.managedCalendar === calendar.id) {
        const hydrated = communityEvent(current.raw);
        if (payload.type === 'event.canceled') {
          hydrated.status = 'cancelled';
          delete hydrated.cancellationKnown;
        }
        result.events = [hydrated];
      } else {
        // The calendar signed the occurrence. A deleted or transferred event
        // can supply no current metadata for this calendar, even if public.
        result.events =
          payload.type === 'event.canceled' ? [{ ...event, metadataCurrent: false }] : [];
      }
      return result;
    },
    polling: {
      intervalMinutes: 30,
      defaultEnabled: true,
      // Guest lists resume from per-event watermarks and settled events are not re-walked.
      walk: 'incremental',
    },
    setup: lumaSetup,
    configSchema: LumaConfig,
    cursorSchema: LumaCursor,
    async logo(ctx) {
      const { avatar_url: url } = z
        .object({ avatar_url: z.string().trim().nullish() })
        .parse(await client(ctx).get('/v1/calendars/get', {}, ctx.signal));
      // Luma's stock pictures live under a folder that says so.
      if (!url) return null;
      const path = URL.parse(url)?.pathname;
      return path && !/\/[^/]*default[^/]*\//i.test(path) ? { url } : null;
    },
    async verify(ctx) {
      try {
        z.object({ id: z.string().min(1) }).parse(
          await client(ctx).get('/v1/users/get-self', {}, ctx.signal),
        );
        const calendar = z
          .object({ id: z.string(), name: z.string() })
          .parse(await client(ctx).get('/v1/calendars/get', {}, ctx.signal));
        const page = await eventPage(ctx, null, 1);
        return {
          ok: true,
          message: ctx.config.trustEmails
            ? 'Luma calendar verified. Only self-registered account emails are trusted; invited guests remain unverified.'
            : 'Luma calendar verified. Emails are unverified: registrants may reach review or remain separate from their Slack accounts.',
          details: {
            calendar,
            eventsSeen: page.entries.length,
            trustEmails: ctx.config.trustEmails,
          },
        };
      } catch (error) {
        return {
          ok: false,
          message: verificationFailure('luma', error),
          details: {},
        };
      }
    },
    async discover(ctx, discovery = {}) {
      const limit =
        DiscoveryOptions.shape.pageSize.parse(discovery.pageSize) ?? ctx.config.pageSize;
      if (discovery.pageSize !== undefined && !discovery.resourceId)
        throw new Error('A Luma event resourceId is required with a guest page size.');
      if (discovery.page !== undefined)
        throw new Error('Luma discovery uses cursor pagination, not page numbers.');
      if (discovery.cursor && !discovery.resourceId)
        throw new Error('A Luma event resourceId is required with a guest cursor.');
      const api = client(ctx);
      const calendar = await calendarFor(api, ctx.signal);
      if (!discovery.resourceId)
        return { calendar, streams: ['events', 'registrations', 'attendance'] };
      // /events/get can also return public events outside this calendar. Check
      // both ownership and manage access before requesting any guest records.
      if (!(await eventForCalendar(api, calendar.id, discovery.resourceId, ctx.signal)))
        throw new Error('The Luma event is not managed by this connection’s calendar.');
      const page = Envelope.extend({
        entries: z.array(z.unknown()).max(limit),
      }).parse(
        await api.get(
          '/v1/events/guests/list',
          {
            event_id: discovery.resourceId,
            pagination_limit: limit,
            ...(discovery.cursor ? { pagination_cursor: discovery.cursor } : {}),
          },
          ctx.signal,
        ),
      );
      const nextCursor = z
        .string()
        .max(2048)
        .nullable()
        .parse(next(page, discovery.cursor ?? null));
      // A current provider read can distinguish re-registration from cancelled
      // state even when registered_at did not change. It cannot date that
      // transition. No observations, activity, checkpoints or event metadata
      // are written here, so old webhook replays cannot roll this answer back.
      const guests = page.entries
        .map((raw) => RosterGuest.parse(raw))
        .filter((guest) => guest.registered_at || checkedInAt(guest) || guest.joined_at)
        .map((guest) => ({
          guestId: guest.id,
          userId: guest.user_id ?? null,
          status: guest.approval_status,
          registeredAt: guest.registered_at,
          checkedInAt: checkedInAt(guest) ?? null,
          joinedAt: guest.joined_at,
        }));
      return {
        calendar,
        roster: {
          eventId: discovery.resourceId,
          observedAt: ctx.now(),
          guests,
          nextCursor,
          hasMore: page.has_more,
          note: 'Current provider state, not registration history. Unanswered invitations are omitted. Pages are separate reads, not an atomic snapshot.',
        },
      };
    },
    async backfill(ctx, cursor) {
      let c = cursor ?? LumaCursor.parse({});
      const freshListing = c.stream === 'events' && c.after === null && c.cycleStart === null;
      // Without the pass-start marker, marks and coverage may credit the end of
      // a roster read and miss changes during a pass across settlement. Finish
      // an existing cursor, then rebuild those proofs once from the top. The
      // same single re-read fills in where earlier registrations came from. It
      // waits until tracked links are on, because ingest drops attribution
      // while they are off. A page read while they are off, or a walk that
      // another version finished, leaves the re-read owed.
      const readsAttribution = linkSettingsFrom(process.env).enabled;
      if (
        freshListing &&
        (ctx.pieceStore?.[PASS_START_KEY] !== true ||
          (readsAttribution && ctx.pieceStore?.[READS_ATTRIBUTION_KEY] !== true))
      ) {
        const pieceStore: Record<string, unknown> = {
          ...ctx.pieceStore,
          [PASS_START_KEY]: true,
          [READS_ATTRIBUTION_KEY]: 'started',
        };
        for (const key of [STATE_KEY, SETTLED_KEY, PENDING_KEY]) delete pieceStore[key];
        ctx = { ...ctx, pieceStore };
      }
      const save = () => {
        const store = storeFor(ctx, marks, coverage);
        if (!readsAttribution) delete store[READS_ATTRIBUTION_KEY];
        else if (page.nextCursor === null && store[READS_ATTRIBUTION_KEY] === 'started')
          store[READS_ATTRIBUTION_KEY] = true;
        page.pieceStore = store;
      };
      const marks = Watermarks.parse(ctx.pieceStore?.[STATE_KEY] ?? {});
      const stored = SettledCoverage.optional().safeParse(ctx.pieceStore?.[SETTLED_KEY]);
      const pending = PendingCoverage.optional().safeParse(ctx.pieceStore?.[PENDING_KEY]);
      const current =
        pending.success && pending.data?.digest.endsWith(':rosters') ? pending.data : undefined;
      let coverage: Coverage = {
        // A promoted band accompanies the pending digest of the same walk.
        settled: current && stored.success ? stored.data : undefined,
        pending: current,
      };
      // A walk from the top of the listing records when it began, and checks
      // the pending coverage by listing everything that coverage counted.
      if (freshListing) {
        const cycleFrom = windowStart(ctx);
        const verify = coverage.pending ?? null;
        c = {
          ...c,
          cycleStart: preciseIsoTimestamp(ctx.now()),
          cycleFrom,
          listFrom: verify && compareInstants(verify.from, cycleFrom) < 0 ? verify.from : cycleFrom,
          ownDigest: EMPTY_DIGEST,
          verify,
          verifyDigest: verify ? EMPTY_DIGEST : null,
        };
      }
      const page: BackfillPage<LumaCursor> = {
        fragments: [],
        activities: [],
        stats: {},
        nextCursor: null,
      };
      if (c.stream === 'events') {
        const data = await eventPage(ctx, c.after, ctx.config.pageSize, c.listFrom);
        const listedEvents = data.entries.map((raw) => communityEvent(raw));
        const after = next(data, c.after);
        for (const event of listedEvents) {
          if (c.ownDigest !== null && c.cycleFrom !== null && c.cycleStart !== null)
            if (inBand(event, c.cycleFrom, c.cycleStart))
              c = { ...c, ownDigest: updateDigest(c.ownDigest, event.externalId) };
          if (c.verify !== null && inBand(event, c.verify.from, c.verify.through))
            c = { ...c, verifyDigest: updateDigest(c.verifyDigest, event.externalId) };
        }
        const events = listedEvents.filter((event) => inEventWindow(ctx, event));
        page.events = events;
        page.stats.events = events.length;
        const live = events.filter((event) => needsGuestWalk(event, marks, coverages(coverage)));
        page.stats.settledEvents = events.length - live.length;
        const liveIds = new Set(live.map((event) => event.externalId));
        prune(
          ctx,
          marks,
          coverages(coverage),
          events,
          new Set(events.flatMap((e) => (liveIds.has(e.externalId) ? [] : [e.externalId]))),
        );
        page.nextCursor = live.length
          ? {
              ...c,
              stream: 'registered_at',
              after: null,
              eventAfter: after,
              events: live,
              eventIndex: 0,
              highWater: null,
              previous: marks[`${live[0]?.externalId}:registered_at`] ?? null,
            }
          : after
            ? { ...c, after }
            : null;
        if (page.nextCursor === null) coverage = completedCoverage(ctx, c, coverage, marks);
        save();
        return page;
      }
      const listed = c.events[c.eventIndex];
      if (!listed) throw new Error('Invalid Luma cursor: missing event.');
      let event = listed;
      // The event after this one, the next events page, or the end of the walk.
      const nextEvent = () => {
        if (c.eventIndex + 1 < c.events.length)
          page.nextCursor = {
            ...c,
            stream: 'registered_at',
            eventIndex: c.eventIndex + 1,
            after: null,
            highWater: null,
            previous: marks[`${c.events[c.eventIndex + 1]?.externalId}:registered_at`] ?? null,
          };
        else if (c.eventAfter)
          page.nextCursor = LumaCursor.parse({
            after: c.eventAfter,
            cycleStart: c.cycleStart,
            cycleFrom: c.cycleFrom,
            listFrom: c.listFrom,
            ownDigest: c.ownDigest,
            verify: c.verify,
            verifyDigest: c.verifyDigest,
          });
        else coverage = completedCoverage(ctx, c, coverage, marks);
      };
      const skipEvent = (warning: string) => {
        for (const suffix of ['registered_at', 'checked_in_at', 'complete'])
          delete marks[`${listed.externalId}:${suffix}`];
        if (c.ownDigest !== null && coveredWhenComplete(c, listed))
          c = { ...c, ownDigest: updateDigest(c.ownDigest, listed.externalId, -1) };
        nextEvent();
        page.warnings = [warning];
        page.stats.skippedEvents = 1;
        save();
        return page;
      };
      const api = client(ctx);
      const calendar = await calendarFor(api, ctx.signal);
      let raw: unknown;
      try {
        const managed = await eventForCalendar(api, calendar.id, event.externalId, ctx.signal);
        if (managed) event = communityEvent(managed);
        if (!managed || !inEventWindow(ctx, event)) {
          return skipEvent(
            'A queued Luma event is outside the current managed calendar or date window; its guest walk was skipped.',
          );
        }
        raw = await api.get(
          '/v1/events/guests/list',
          {
            event_id: event.externalId,
            sort_column: c.stream,
            sort_direction: 'desc nulls last',
            pagination_cursor: c.after ?? undefined,
            pagination_limit: ctx.config.pageSize,
          },
          ctx.signal,
        );
      } catch (error) {
        // An event deleted between its events page and its guest walk can answer
        // 404 or 410 permanently. Retrying would block every later event. A
        // 401/403 concerns the key, and other errors may be transient, so those
        // fail and retry.
        if (!(error instanceof LumaApiError && (error.status === 404 || error.status === 410)))
          throw error;
        return skipEvent(
          `Luma no longer serves event ${event.externalId}; its guest walk was skipped rather than retried forever.`,
        );
      }
      const data = Envelope.parse(raw);
      const key = `${event.externalId}:${c.stream}`;
      let highWater = c.highWater;
      let reached = false;
      for (const raw of data.entries) {
        const guest = Guest.parse(raw);
        const at = c.stream === 'registered_at' ? guest.registered_at : checkedInAt(guest);
        if (at && (!highWater || compareInstants(at, highWater) > 0)) highWater = at;
        // Inclusive boundary replay avoids losing tied timestamps across page boundaries.
        if (at && c.previous && instantMillis(at) < instantMillis(c.previous)) {
          // Luma exposes no joined_at sort. Online attendance must inspect the
          // null checked_in_at tail to recover join-link clicks after registration.
          if (c.stream === 'registered_at' || event.venue === 'in_person') {
            reached = true;
            break;
          }
        }
        const parsed = parseGuest(ctx, event, guest);
        page.fragments.push(...parsed.fragments);
        page.activities.push(...parsed.activities);
      }
      const after = reached ? null : next(data, c.after);
      if (after) page.nextCursor = { ...c, after, highWater };
      else {
        if (highWater) marks[key] = highWater;
        // A resumed page may finish after settlement although an earlier page
        // missed a check-in that moved above its cursor. Only credit the start.
        if (c.stream === 'checked_in_at') {
          if (coveredWhenComplete(c, event))
            for (const suffix of ['complete', 'registered_at', 'checked_in_at'])
              delete marks[`${event.externalId}:${suffix}`];
          else if (c.cycleStart !== null) marks[completeKey(event.externalId)] = c.cycleStart;
          else delete marks[completeKey(event.externalId)];
        }
        if (c.stream === 'registered_at')
          page.nextCursor = {
            ...c,
            stream: 'checked_in_at',
            after: null,
            highWater: null,
            previous: marks[`${event.externalId}:checked_in_at`] ?? null,
          };
        else nextEvent();
      }
      page.stats.guests = data.entries.length;
      save();
      return page;
    },
  };
}
export const lumaConnector = createLumaConnector();
