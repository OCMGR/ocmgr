import type { Connector, ConnectorContext, ConnectorSetup } from '@ocmgr/core';
import {
  ConnectorCheckpointError,
  compareInstants,
  providerTimestamp,
  verificationFailure,
} from '@ocmgr/core';
import { ApiClient, type ClientOptions } from './client.js';
import { MeetupConfig, MeetupCursor } from './config.js';
import { activity, fragments } from './parse.js';

export * from './client.js';
export * from './config.js';

interface Member {
  id: string;
  name: string;
  memberPhoto?: { baseUrl: string; id: string } | null;
}
interface Page<T> {
  edges: { node: T }[];
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
}
interface Event {
  description?: string;
  id: string;
  title: string;
  /** Not every event has a date. */
  dateTime: string | null;
  eventUrl: string;
  eventHosts?: { name?: string | null; member: Member | null }[];
}
interface Group {
  id: string;
  name: string;
  urlname: string;
  memberships?: Page<Member | null>;
  events?: Page<Event>;
}

// Older workers require all three strings when resuming an RSVP page.
function checkpointEvent({ id, title, dateTime, eventUrl }: MeetupCursor['events'][number]) {
  return { id, title: title ?? '', dateTime: dateTime ?? '', eventUrl: eventUrl ?? '' };
}

type Ctx = ConnectorContext<MeetupConfig>;
const memberFields = 'id name memberPhoto { id baseUrl }';
const pageInfo = 'pageInfo { hasNextPage endCursor }';
/**
 * The gql-ext connections take `first`/`after` directly: an
 * `input: {first, after}` wrapper fails validation as an unknown argument.
 * A membership edge's `node` is the `Member` itself, and an event host names
 * its member as `member { … }`, with no `memberId` field.
 *
 * `Group.events` defaults to upcoming events, so active *and* past events are
 * requested explicitly. Hosting activity is only emitted for past events.
 */
const eventsFilter = 'filter: {status: [ACTIVE, PAST]}';
/**
 * `Event.rsvps` takes `filter: RsvpFilter`, whose `rsvpStatus` defaults to YES
 * and ATTENDED. Ask for exactly that, so a change to the default can never turn
 * a NO, WAITLIST or NO_SHOW answer into attendance.
 */
const RSVP_ATTENDING = ['YES', 'ATTENDED'] as const;
const rsvpsFilter = `filter: {rsvpStatus: [${RSVP_ATTENDING.join(', ')}]}`;
/** A missing status (an older response) is read as the filter's answer. */
const attending = (status: string | null | undefined) =>
  status == null || (RSVP_ATTENDING as readonly string[]).includes(status);
export const meetupSetup: ConnectorSetup = {
  ownApp: {
    vendor: 'Meetup',
    steps: [
      {
        title: 'Register an approved OAuth client',
        instruction:
          'Creating a Meetup OAuth client requires an active Pro subscription. Register the redirect URI exactly as shown and wait for client approval.',
        values: [
          {
            label: 'Redirect URI',
            kind: 'url',
            value: '<REDIRECT_URI>',
          },
          {
            label: 'Scopes',
            kind: 'scopes',
            value: '<SCOPES>',
          },
        ],
        link: {
          url: 'https://www.meetup.com/graphql/oauth/list/',
          label: 'Open Meetup OAuth clients',
        },
      },
      {
        title: 'Paste the app keys and connect',
        instruction: 'Copy the keys from Meetup. Datum keeps them encrypted.',
        values: [],
        inputs: ['urlname', 'clientId', 'clientSecret', 'accessToken'],
      },
    ],
  },
  auth: {
    kind: 'oauth2',
    authorizeUrl: 'https://secure.meetup.com/oauth2/authorize',
    tokenUrl: 'https://secure.meetup.com/oauth2/access',
    scopes: ['basic'],
    pkce: 'none',
    tokenAuth: 'body',
    refresh: 'standard',
    tokenInputs: ['accessToken'],
  },
  inputs: [
    { name: 'urlname', label: 'Group URL name', kind: 'string', required: true },
    {
      name: 'accessToken',
      label: 'Access token',
      kind: 'secret',
      required: false,
      env: 'MEETUP_ACCESS_TOKEN',
      description: 'A pasted access token, or a token stored by ocmgr connect meetup.',
    },
  ],
  humanSteps: [
    {
      human_url: 'https://www.meetup.com/graphql/oauth/list/',
      what_to_say:
        'Creating a Meetup OAuth client requires an active Pro subscription. Register the redirect URI exactly as shown and wait for client approval. Then use connect_connection, or save an access token with update_connection credentials.accessToken.',
    },
  ],
  verify: { description: 'Checks self, group and membership access through the GraphQL API.' },
};
/**
 * The member id, or `null` when Meetup supplies no usable account key.
 *
 * A deleted account still occupies its RSVP edge and its slot in `eventHosts`,
 * with `member: null` or an empty id, and Meetup does not remove either. The
 * connector skips and counts these rather than inventing handle-keyed
 * accounts. Failing the page would prevent its cursor from advancing, so a
 * single deleted member would strand the backfill and lose every live member
 * beside it.
 */
type MaybeMember = { id?: string | null; name?: string; memberPhoto?: Member['memberPhoto'] };
function memberId(m: MaybeMember | null | undefined): string | null {
  if (!m || m.id == null || !/^[0-9]+$/.test(String(m.id))) return null;
  return String(m.id);
}
function memberFragments(ctx: Ctx, m: MaybeMember | null | undefined) {
  const id = memberId(m);
  if (id === null || !m) return [];
  return fragments(ctx, 'meetup', id, {
    name: m.name,
    profile_url: `https://www.meetup.com/members/${id}`,
    avatar_url: m.memberPhoto ? `${m.memberPhoto.baseUrl + m.memberPhoto.id}.jpeg` : undefined,
  });
}
/** Summarise skipped records once per page for the run log. */
function skippedWarning(count: number): string[] {
  return count
    ? [
        `${count} Meetup record${count === 1 ? '' : 's'} named no usable member (a deleted account); ` +
          'they were skipped rather than keyed on a handle.',
      ]
    : [];
}
function nextAfter<T>(page: Page<T>, previous: string | null): string | null {
  if (!Array.isArray(page.edges) || typeof page.pageInfo?.hasNextPage !== 'boolean')
    throw new Error('Meetup returned an incomplete connection page.');
  const { hasNextPage, endCursor } = page.pageInfo;
  if (!hasNextPage) return null;
  if (typeof endCursor !== 'string' || !endCursor.trim() || endCursor === previous)
    throw new Error('Meetup returned a non-advancing page cursor.');
  return endCursor;
}
export function createMeetupConnector(
  options: ClientOptions = {},
): Connector<MeetupConfig, MeetupCursor> {
  const query = async <T>(
    ctx: Ctx,
    queryText: string,
    variables: Record<string, unknown>,
  ): Promise<T> => {
    if (!ctx.credentials.accessToken)
      throw new Error(
        'Meetup access token missing. Connect the Meetup source again or store an accessToken credential.',
      );
    const data = await new ApiClient(
      ctx.config.baseUrl,
      { Authorization: `Bearer ${ctx.credentials.accessToken}` },
      { ...options, kind: 'meetup', deferRateLimits: ctx.deferRateLimits ?? false },
      1000,
    ).request<{ data: T }>('', {}, ctx.signal, { query: queryText, variables });
    if (!data.data)
      throw new Error('Meetup returned no data; check OAuth client approval and Pro access.');
    return data.data;
  };
  const discover = async (ctx: Ctx) => {
    const result = await query<{ groupByUrlname: Group | null }>(
      ctx,
      'query($urlname: String!) { groupByUrlname(urlname: $urlname) { id name urlname } }',
      { urlname: ctx.config.urlname },
    );
    if (!result.groupByUrlname) throw new Error('Meetup group not found or inaccessible.');
    const { id, name, urlname } = result.groupByUrlname;
    return { group: { id, name, urlname }, streams: ['members', 'events', 'rsvps'] };
  };
  return {
    name: 'meetup',
    // Atomic page progress only. Group membership/event/RSVP edge walks remain
    // explicit reconciliations until a complete change contract is established.
    durableState: true,
    source: 'meetup',
    setup: meetupSetup,
    configSchema: MeetupConfig,
    cursorSchema: MeetupCursor,
    discover,
    async logo(ctx) {
      const { groupByUrlname: group } = await query<{
        groupByUrlname: { keyGroupPhoto?: { id: string; baseUrl: string } | null } | null;
      }>(
        ctx,
        'query($urlname: String!) { groupByUrlname(urlname: $urlname) { keyGroupPhoto { id baseUrl } } }',
        { urlname: ctx.config.urlname },
      );
      const photo = group?.keyGroupPhoto;
      return photo?.id && photo.baseUrl
        ? { url: `${photo.baseUrl.replace(/\/?$/, '/')}${photo.id}/676x380.jpg` }
        : null;
    },
    async verify(ctx) {
      try {
        const self = await query<{ self: Member | null }>(ctx, 'query { self { id name } }', {});
        if (!self.self?.id) throw new Error('Meetup token could not read the current member.');
        const access = await query<{ groupByUrlname: Group | null }>(
          ctx,
          'query($urlname: String!) { groupByUrlname(urlname: $urlname) { memberships(first: 1) { edges { node { id } } } } }',
          { urlname: ctx.config.urlname },
        );
        if (!Array.isArray(access.groupByUrlname?.memberships?.edges)) {
          throw new Error(
            'Meetup membership access is unavailable; check approved client and Pro access.',
          );
        }
        return {
          ok: true,
          message: 'Meetup token, group and membership access verified.',
          details: await discover(ctx),
        };
      } catch (error) {
        return {
          ok: false,
          message: verificationFailure('meetup', error),
          details: {
            hint: 'Check token expiry, approved OAuth client and Pro access; see connection setup meetup.',
          },
        };
      }
    },
    async backfill(ctx, cursor) {
      const scope = JSON.stringify([ctx.config.baseUrl.replace(/\/+$/, ''), ctx.config.urlname]);
      if (cursor?.scope !== undefined && cursor.scope !== scope)
        throw new ConnectorCheckpointError(
          'Meetup cursor scope changed; restart the backfill with --cursor null.',
        );
      const legacy = cursor !== null && cursor.scope === undefined;
      const c = { ...(legacy || cursor === null ? MeetupCursor.parse({}) : cursor), scope };
      c.events = c.events.map(checkpointEvent);
      const legacyWarning = legacy
        ? ['Restarted an unscoped legacy Meetup checkpoint from the first member page.']
        : [];
      const variables = { urlname: ctx.config.urlname, first: ctx.config.pageSize, after: c.after };
      if (c.stream === 'members') {
        const result = await query<{ groupByUrlname: Group | null }>(
          ctx,
          'query($urlname: String!, $first: Int!, $after: String) { groupByUrlname(urlname: $urlname) { memberships(first: $first, after: $after) { ' +
            pageInfo +
            ' edges { node { ' +
            memberFields +
            ' } } } } }',
          variables,
        );
        const page = result.groupByUrlname?.memberships;
        if (!page)
          throw new Error('Meetup member list inaccessible; check approved client and Pro access.');
        const after = nextAfter(page, c.after);
        const skipped = page.edges.filter((e) => memberId(e.node) === null).length;
        return {
          fragments: page.edges.flatMap((e) => memberFragments(ctx, e.node)),
          activities: [],
          stats: { members: page.edges.length - skipped, skippedMembers: skipped },
          nextCursor: after ? { ...c, after } : { ...c, stream: 'events', after: null },
          warnings: [...legacyWarning, ...skippedWarning(skipped)],
        };
      }
      if (c.stream === 'events') {
        const result = await query<{ groupByUrlname: Group | null }>(
          ctx,
          'query($urlname: String!, $first: Int!, $after: String) { groupByUrlname(urlname: $urlname) { events(first: $first, after: $after, ' +
            eventsFilter +
            ') { ' +
            pageInfo +
            ' edges { node { id title description dateTime eventUrl eventHosts { name member { ' +
            memberFields +
            ' } } } } } } }',
          variables,
        );
        const page = result.groupByUrlname?.events;
        if (!page) throw new Error('Meetup event list inaccessible; check Pro access.');
        const eventAfter = nextAfter(page, c.after);
        const events = page.edges.map((e) => e.node);
        const hosts = events.flatMap((e) => e.eventHosts ?? []);
        const now = ctx.now();
        let invalidEventDates = 0;
        const skipped = hosts.filter((h) => memberId(h.member) === null).length;
        return {
          fragments: events.flatMap((e) =>
            (e.eventHosts ?? []).flatMap((h) => memberFragments(ctx, h.member)),
          ),
          activities: events.flatMap((e) => {
            const at = providerTimestamp(e.dateTime);
            if (!at) {
              invalidEventDates++;
              return [];
            }
            if (compareInstants(at, now) > 0) return [];
            return (e.eventHosts ?? []).flatMap((h) => {
              const id = memberId(h.member);
              return id === null
                ? []
                : [
                    activity(
                      ctx,
                      'meetup',
                      `host:${e.id}:${id}`,
                      id,
                      'event_hosted',
                      at,
                      { ...(e.title?.trim() ? { title: e.title } : {}), event_id: e.id },
                      e.eventUrl,
                      e.description,
                    ),
                  ];
            });
          }),
          stats: {
            events: events.length,
            skippedHosts: skipped,
            ...(invalidEventDates ? { invalidEventDates } : {}),
          },
          warnings: skippedWarning(skipped),
          nextCursor: events.length
            ? {
                ...c,
                stream: 'rsvps',
                after: null,
                eventAfter,
                moreEvents: !!eventAfter,
                events: events.map(checkpointEvent),
                eventIndex: 0,
              }
            : eventAfter
              ? { ...c, after: eventAfter }
              : null,
        };
      }
      const savedEvent = c.events[c.eventIndex];
      if (!savedEvent) throw new Error('Invalid Meetup RSVP cursor: event missing.');
      const nextEvent: MeetupCursor | null =
        c.eventIndex + 1 < c.events.length
          ? { ...c, eventIndex: c.eventIndex + 1, after: null }
          : c.moreEvents
            ? { ...c, stream: 'events', after: c.eventAfter, events: [], eventIndex: 0 }
            : null;
      type Parent = Pick<Event, 'id' | 'title' | 'eventUrl'> & { group?: { urlname?: string } };
      const selected = (event: Parent | null): event is Parent =>
        event?.id === savedEvent.id &&
        event.group?.urlname?.toLowerCase() === ctx.config.urlname.toLowerCase();
      const parentFields = 'id title eventUrl group { urlname }';
      const parent = await query<{ event: Parent | null }>(
        ctx,
        `query($id: ID!) { event(id: $id) { ${parentFields} } }`,
        { id: savedEvent.id },
      );
      const skippedEvent = {
        fragments: [],
        activities: [],
        stats: { skippedEvents: 1 },
        nextCursor: nextEvent,
      };
      if (!selected(parent.event)) return skippedEvent;
      const result = await query<{
        event:
          | (Parent & {
              rsvps: Page<{
                id: string;
                member: Member | null;
                updated?: string;
                status?: string | null;
              }>;
            })
          | null;
      }>(
        ctx,
        `query($id: ID!, $first: Int!, $after: String) { event(id: $id) { ${parentFields} rsvps(first: $first, after: $after, ${rsvpsFilter}) { ` +
          pageInfo +
          ' edges { node { id updated status member { ' +
          memberFields +
          ' } } } } } }',
        { id: savedEvent.id, first: ctx.config.pageSize, after: c.after },
      );
      const event = result.event;
      if (!selected(event)) return skippedEvent;
      const page = event.rsvps;
      if (!page) throw new Error('Meetup RSVP list inaccessible; check event permissions.');
      const after = nextAfter(page, c.after);
      const nextCursor: MeetupCursor | null = after ? { ...c, after } : nextEvent;
      const skipped = page.edges.filter((e) => memberId(e.node.member) === null).length;
      // The filter asks for yes and attended only; an answer of any other status
      // that comes back anyway is not attendance and records no activity.
      const declined = page.edges.filter(
        (e) => memberId(e.node.member) !== null && !attending(e.node.status),
      ).length;
      return {
        fragments: page.edges.flatMap((e) => memberFragments(ctx, e.node.member)),
        activities: page.edges.flatMap(({ node: r }) => {
          const id = memberId(r.member);
          const at = providerTimestamp(r.updated);
          return at && id !== null && attending(r.status)
            ? [
                activity(
                  ctx,
                  'meetup',
                  `rsvp:${r.id}`,
                  id,
                  'rsvp',
                  at,
                  {
                    ...(event.title?.trim() ? { title: event.title } : {}),
                    event_id: event.id,
                    timestamp_source: 'rsvp_updated',
                  },
                  event.eventUrl,
                ),
              ]
            : [];
        }),
        stats: {
          rsvps: page.edges.length - skipped - declined,
          skippedRsvps: skipped,
          ...(declined ? { notAttendingRsvps: declined } : {}),
        },
        nextCursor,
        warnings: [
          ...(page.edges.some((e) => !providerTimestamp(e.node.updated))
            ? [
                'Some Meetup RSVPs had no timestamp; their members were read, but no activity timestamp was invented.',
              ]
            : []),
          ...skippedWarning(skipped),
        ],
      };
    },
  };
}
export const meetupConnector = createMeetupConnector();
