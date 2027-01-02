import { type Case, collect, context, page, request } from '../../registry/test/awkward.js';
import { createLumaConnector, LumaConfig } from '../src/index.js';
import { calendarMetadata, eventRow, guestRow } from './fake-luma.js';
export default {
  kind: 'luma',
  stop: {
    reason:
      'The guest list validates each non-null registration as an ISO timestamp before checkpointing',
    error: /invalid_format[\s\S]*registered_at/,
    inputs: ['impossible', 'blank'],
  },
  name: true,
  fallback: true,
  title: true,
  read({ rows, size }) {
    const event = { ...eventRow('evt-1'), name: rows[0]?.title, url: rows[0]?.url };
    const guests = rows.map((r) =>
      guestRow(r.id, {
        user_id: `usr-${r.author}`,
        user_name: r.name,
        user_first_name: r.fallback,
        registered_at: r.time,
        event_tickets: [],
      }),
    );
    const fetch: typeof globalThis.fetch = async (input) => {
      const u = new URL(String(input));
      const start = Number(u.searchParams.get('pagination_cursor'));
      const list = u.pathname.endsWith('/guests/list') ? guests : [event];
      const more = start + size < list.length;
      return (
        calendarMetadata(u, [event]) ??
        Response.json({
          entries: page<unknown>(list, size, start / size + 1),
          has_more: more,
          ...(more ? { next_cursor: String(start + size) } : {}),
        })
      );
    };
    return collect(
      createLumaConnector({ fetch, sleep: async () => {} }),
      context(LumaConfig.parse({ pageSize: size }), { apiKey: 'key' }),
      guests.map((g) => request({ type: 'guest.registered', data: { ...g, event } })),
    );
  },
} satisfies Case;
