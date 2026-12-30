import {
  type BackfillPage,
  type ConnectorContext,
  type ConnectorSetup,
  compareInstants,
  preciseIsoTimestamp,
  textPrefix,
} from '@ocmgr/core';
import { z } from 'zod';
import type { PieceConfig } from './runtime.js';
import {
  everyReadRefused,
  goneFromZoom,
  historicalWebinars,
  noteKind,
  pageTokenExpired,
  refusedByZoom,
  walkKinds,
  ZOOM_PAST_INSTANCES_SCOPE,
} from './zoom-webinar-instances.js';

export const ZOOM_EVENTS_SCOPES = [
  'zoom_events:read:list_events',
  'zoom_events:read:event_registration',
  'zoom_events:read:event_attendance',
];

/** One package/connection kind; the selected product determines the read grant. */
export function zoomSetupForConfig(setup: ConnectorSetup, config: Record<string, unknown>) {
  if (setup.auth?.kind !== 'oauth2') return setup;
  if (config.product === 'events')
    return { ...setup, auth: { ...setup.auth, scopes: [...ZOOM_EVENTS_SCOPES] } };
  return historicalWebinars(config)
    ? {
        ...setup,
        auth: { ...setup.auth, scopes: [...setup.auth.scopes, ZOOM_PAST_INSTANCES_SCOPE] },
      }
    : setup;
}

const Id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const Token = z.string().min(1).max(2048).nullable();
const Event = z.object({
  event_id: Id,
  name: z.string().max(512),
  start_time: z.iso.datetime({ offset: true }),
  end_time: z.iso.datetime({ offset: true }).optional(),
  timezone: z.string().max(64).optional(),
  attendance_type: z.string().max(32).optional(),
});
// Separate Zoom scopes, so one answering says nothing about the other.
const REPORT_KINDS = ['registrations', 'attendance'] as const;
const State = z.strictObject({
  status: z.number().int().min(0).max(2),
  next: Token,
  listed: z.boolean(),
  events: z.array(Event).max(10_000),
  stage: z.enum(REPORT_KINDS),
  child: Token,
  tokenAt: z.iso.datetime({ offset: true }).optional(),
  reads: walkKinds(REPORT_KINDS),
  refusals: walkKinds(REPORT_KINDS),
});
const statuses = ['upcoming', 'past', 'cancelled'] as const;
// pieceStore is capped at 1 MiB, shared with the piece's other keys/cursors.
const MAX_CURSOR_BYTES = 512 * 1024;
function checkCursorSize(state: unknown) {
  if (state == null) return;
  if (Buffer.byteLength(JSON.stringify(state), 'utf8') > MAX_CURSOR_BYTES)
    throw new Error('Zoom Events exceeds the 512 KiB checkpoint limit');
}
const row = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const instant = (value: unknown): string | null => {
  const parsed = z.iso.datetime({ offset: true }).safeParse(value);
  return parsed.success ? preciseIsoTimestamp(parsed.data) : null;
};
const text = (value: unknown, max = 512) =>
  typeof value === 'string' ? textPrefix(value.trim(), max) : '';
const items = (body: Record<string, unknown>, key: string) => {
  const parsed = z.array(z.unknown()).max(300).safeParse(body[key]);
  if (!parsed.success) throw new Error('Invalid Zoom Events response page');
  return parsed.data;
};
const nextToken = (body: Record<string, unknown>, previous: string | null) => {
  const next = Token.parse(body.next_page_token || null);
  if (next && next === previous) throw new Error('Zoom Events pagination did not advance');
  return next;
};
export type ZoomEventsRead = (path: string, query: Record<string, unknown>) => Promise<unknown>;

/**
 * The Events API is not the Webinar API. One bounded request per checkpoint;
 * cursors contain only event metadata, never tickets, emails or join links.
 * See https://developers.zoom.us/docs/api/events/ for the reviewed responses.
 */
export async function zoomEventsPage(
  read: ZoomEventsRead,
  ctx: ConnectorContext<PieceConfig>,
  cursor: unknown,
  verify = false,
): Promise<{ page: BackfillPage; cursor: unknown }> {
  checkCursorSize(cursor);
  const state =
    cursor == null
      ? ({
          status: 0,
          next: null,
          listed: false,
          events: [],
          stage: 'registrations',
          child: null,
        } as z.infer<typeof State>)
      : State.parse(cursor);
  const page: BackfillPage = {
    fragments: [],
    activities: [],
    events: [],
    nextCursor: null,
    stats: {},
  };
  const query = (token: string | null) => ({
    page_size: 300,
    ...(token ? { next_page_token: token } : {}),
  });
  // Only one token is live at a time, so one issue time covers both.
  const readPage = async (
    path: string,
    params: Record<string, unknown>,
    token: string | null,
    restart: () => void,
  ) => {
    try {
      return row(await read(path, params));
    } catch (error) {
      if (!pageTokenExpired(error, token, state.tokenAt, ctx.now())) throw error;
      restart();
      state.tokenAt = undefined;
      page.stats.pageTokenRestarts = 1;
      return null;
    }
  };
  const head = state.events[0];
  if (!state.listed) {
    const body = await readPage(
      '/zoom_events/events',
      {
        ...query(state.next),
        role_type: 'host',
        event_status_type: statuses[state.status],
      },
      state.next,
      () => {
        // Earlier statuses are drained before this one is listed, so these are
        // all this listing's own and its first page returns them.
        state.next = null;
        state.events = [];
      },
    );
    if (!body) return { page, cursor: state };
    const listed = items(body, 'events').map((value) => Event.parse(value));
    if (state.events.length + listed.length > 10_000)
      throw new Error('Zoom Events exceeds the 10,000-event checkpoint limit');
    state.events.push(...listed);
    state.next = nextToken(body, state.next);
    state.tokenAt = state.next ? ctx.now() : undefined;
    // Enumerate parents before children: Zoom list tokens expire in 15 minutes,
    // while draining hundreds of reports through the scheduled poll takes hours.
    state.listed = state.next === null;
    for (const event of listed) {
      page.events?.push({
        externalId: `events:${event.event_id}`,
        threadRef: `zoom-events:event:${event.event_id}`,
        title: event.name,
        startsAt: preciseIsoTimestamp(event.start_time),
        endsAt: instant(event.end_time),
        timezone: event.timezone ?? null,
        venue:
          event.attendance_type === 'in-person'
            ? 'in_person'
            : event.attendance_type === 'virtual'
              ? 'online'
              : 'unknown',
        platform: 'zoom-events',
        url: null,
        status: state.status === 2 ? 'cancelled' : 'scheduled',
      });
    }
    // Cancelled events update event state; their reports/tickets are not fetched.
    if (state.status === 2) state.events = [];
    if (verify) return { page: { ...page, events: [] }, cursor: null };
  } else if (head) {
    const path = `/zoom_events/events/${encodeURIComponent(head.event_id)}`;
    const nextReport = () => {
      state.child = null;
      state.tokenAt = undefined;
      if (state.stage === 'registrations') state.stage = 'attendance';
      else {
        state.stage = 'registrations';
        state.events.shift();
      }
    };
    let body: Record<string, unknown> | null = {};
    let skipped = false;
    try {
      body = await readPage(
        state.stage === 'registrations'
          ? `${path}/reports/ticket_registration`
          : `${path}/reports/event_attendance`,
        {
          ...query(state.child),
          ...(state.stage === 'attendance' ? { role_type: 'attendee' } : {}),
        },
        state.child,
        () => {
          state.child = null;
        },
      );
    } catch (error) {
      // As for past webinars (`refusedByZoom`): one report that cannot be read
      // must not hold up every event behind it.
      if (goneFromZoom(error)) page.stats.reportsUnavailable = 1;
      else if (refusedByZoom(error)) {
        state.refusals = noteKind(state.refusals, state.stage);
        page.stats.reportsRefused = 1;
        page.warnings = [
          'Zoom refused (HTTP 403) a Zoom Events report, so it was skipped; the next walk asks again.',
        ];
      } else throw error;
      nextReport();
      skipped = true;
    }
    if (!body) return { page, cursor: state };
    if (!skipped) state.reads = noteKind(state.reads, state.stage);
    const records = skipped
      ? []
      : items(body, state.stage === 'registrations' ? 'registrations' : 'attendees');
    for (const value of records) {
      const person = row(value);
      const ids = z
        .array(z.unknown())
        .max(300)
        .parse(person.tickets ?? [])
        .map((t) => row(t).ticket_id);
      const validIds = [
        ...new Set(
          ids.flatMap((id) => {
            const parsed = Id.safeParse(id);
            return parsed.success ? [parsed.data] : [];
          }),
        ),
      ].sort();
      // Reports without a stable ticket cannot manufacture an identity from email.
      const ticket = validIds[0];
      if (!ticket) {
        page.stats.missingTicket = (page.stats.missingTicket ?? 0) + 1;
        continue;
      }
      // Choosing the first of several tickets would change identity when that
      // set changes, and could attach attendance to a different registration.
      if (validIds.length !== 1) {
        page.stats.ambiguousTickets = (page.stats.ambiguousTickets ?? 0) + 1;
        continue;
      }
      const identity = `events-ticket:${head.event_id}:${ticket}`;
      const name =
        text(person.display_name) ||
        [text(person.first_name), text(person.last_name)].filter(Boolean).join(' ');
      const email = z.email().max(320).safeParse(person.email);
      for (const [field, value] of [
        ['name', name],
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
      if (state.stage === 'registrations') {
        const registeredAt = instant(person.register_date);
        if (registeredAt)
          page.activities.push({
            source: 'generic',
            connectionId: ctx.connectionId,
            identityExternalId: identity,
            type: 'event_registered',
            externalId: `${identity}:event_registered`,
            occurredAt: registeredAt,
            payload: {
              title: head.name,
              thread_ref: `zoom-events:event:${head.event_id}`,
              event_id: head.event_id,
            },
          });
        else page.stats.registrationWithoutTime = (page.stats.registrationWithoutTime ?? 0) + 1;
        continue;
      }
      const sessions = z
        .array(z.unknown())
        .max(1000)
        .parse(person.session_attendance ?? []);
      const joins = new Map<string, { at: string; title: string }>();
      let eventJoin: string | undefined;
      for (const item of sessions) {
        const session = row(item),
          id = Id.safeParse(session.session_id),
          at = instant(session.session_join_time);
        // Recording views, lobby presence and absent registrations are not a session join.
        if (!id.success || !at || session.session_attendance !== 'attended') continue;
        if (!eventJoin || compareInstants(at, eventJoin) < 0) eventJoin = at;
        const previous = joins.get(id.data);
        if (!previous || compareInstants(at, previous.at) < 0)
          joins.set(id.data, { at, title: text(session.session_name) });
      }
      if (!eventJoin) {
        page.stats.attendanceWithoutJoinTime = (page.stats.attendanceWithoutJoinTime ?? 0) + 1;
        continue;
      }
      const base = {
        source: 'generic' as const,
        connectionId: ctx.connectionId,
        identityExternalId: identity,
      };
      const payload = {
        title: head.name,
        thread_ref: `zoom-events:event:${head.event_id}`,
        event_id: head.event_id,
        attendance_basis: 'joined',
      };
      page.activities.push({
        ...base,
        type: 'event_attended',
        externalId: `${identity}:event_attended`,
        occurredAt: eventJoin,
        payload,
      });
      for (const [session, join] of joins)
        page.activities.push({
          ...base,
          type: 'session_attended',
          externalId: `${identity}:session:${session}`,
          occurredAt: join.at,
          payload: { ...payload, title: join.title || head.name, session_id: session },
        });
    }
    if (!skipped) {
      state.child = nextToken(body, state.child);
      state.tokenAt = state.child ? ctx.now() : undefined;
      if (!state.child) nextReport();
    }
  }
  if (!state.events.length && state.listed && !state.next) {
    if (state.status === 2) {
      if (everyReadRefused(state.reads, state.refusals)) page.stats.walkRefusedAll = 1;
      return { page, cursor: null };
    }
    state.status++;
    state.listed = false;
  }
  checkCursorSize(state);
  return { page, cursor: state };
}
