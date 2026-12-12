import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

// Shapes from https://public-api.luma.com/openapi.json.
export const eventRow = (id: string, location_type = 'offline') => ({
  platform: 'luma',
  id,
  name: `Event ${id}`,
  start_at: '2026-09-21T18:00:00Z',
  end_at: '2026-09-21T20:00:00Z',
  timezone: 'Europe/London',
  url: `https://luma.com/${id}`,
  location_type,
  access: 'manage',
  description: 'PRIVATE EVENT WORDS',
});
export function calendarMetadata(
  url: URL,
  events: readonly { id: string }[],
): Response | undefined {
  if (url.pathname === '/v1/calendars/get')
    return Response.json({ id: 'cal-1', name: 'Community' });
  if (url.pathname !== '/v1/events/get') return undefined;
  const event = events.find((event) => event.id === url.searchParams.get('event_id'));
  return event
    ? Response.json({ calendar_id: 'cal-1', ...event })
    : new Response(null, { status: 404 });
}
export const guestRow = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  user_id: `usr-${id}`,
  user_email: `${id}@example.test`,
  user_name: `Person ${id}`,
  user_first_name: null,
  user_last_name: null,
  approval_status: 'approved',
  registered_at: '2026-09-20T12:00:00Z',
  invited_at: null,
  joined_at: null,
  event_tickets: [{ id: `ticket-${id}`, checked_in_at: '2026-09-21T18:05:00Z', amount: 500 }],
  phone_number: 'PRIVATE PHONE',
  eth_address: 'PRIVATE WALLET',
  solana_address: 'PRIVATE WALLET',
  registration_answers: [{ label: 'Private', value: 'PRIVATE ANSWERS' }],
  utm_source: 'PRIVATE UTM',
  unknown_future_field: 'PRIVATE FUTURE',
  ...extra,
});
export async function fakeLuma() {
  const events = [eventRow('evt-1'), eventRow('evt-2', 'zoom'), eventRow('evt-3')];
  const guests = new Map<string, ReturnType<typeof guestRow>[]>([
    [
      'evt-1',
      [
        guestRow('g1'),
        guestRow('g2', { invited_at: '2026-09-19T12:00:00Z', approval_status: 'declined' }),
      ],
    ],
    ['evt-2', [guestRow('g3', { event_tickets: [], joined_at: '2026-09-21T18:02:00Z' })]],
    [
      'evt-3',
      [
        guestRow('g4', {
          user_id: null,
          registered_at: null,
          invited_at: '2026-09-19T12:00:00Z',
          approval_status: 'invited',
          event_tickets: [],
        }),
      ],
    ],
  ]);
  const requests: URL[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'https://public-api.luma.com');
    requests.push(url);
    let data: unknown;
    if (url.pathname === '/v1/users/get-self') data = { id: 'usr-owner', name: 'Calendar owner' };
    else if (url.pathname === '/v1/calendars/get') data = { id: 'cal-1', name: 'Community' };
    else if (url.pathname === '/v1/events/get') {
      const event = events.find((row) => row.id === url.searchParams.get('event_id'));
      if (!event) {
        res.writeHead(404).end();
        return;
      }
      data = { calendar_id: 'cal-1', ...event };
    } else {
      let rows: unknown[];
      if (url.pathname === '/v1/calendars/events/list') rows = events;
      else if (url.pathname === '/v1/events/guests/list') {
        const feed = url.searchParams.get('sort_column');
        rows = [...(guests.get(url.searchParams.get('event_id') ?? '') ?? [])].sort((a, b) => {
          const at = (g: ReturnType<typeof guestRow>) =>
            feed === 'registered_at'
              ? Date.parse(String(g.registered_at)) || 0
              : Math.min(...g.event_tickets.map((t) => Date.parse(t.checked_in_at))) || 0;
          return at(b) - at(a);
        });
      } else {
        res.writeHead(404);
        res.end();
        return;
      }
      const offset = Number(url.searchParams.get('pagination_cursor') ?? 0);
      const size = Number(url.searchParams.get('pagination_limit') ?? 50);
      data = {
        entries: rows.slice(offset, offset + size),
        has_more: offset + size < rows.length,
        ...(offset + size < rows.length ? { next_cursor: String(offset + size) } : {}),
      };
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(data));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.origin !== 'https://public-api.luma.com') throw new Error('Unexpected vendor origin');
    return fetch(origin + url.pathname + url.search, init);
  };
  return {
    events,
    guests,
    requests,
    fetch: fetcher,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((e) => (e ? reject(e) : resolve())),
      );
    },
  };
}
