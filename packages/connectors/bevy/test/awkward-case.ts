import {
  baseUrl,
  type Case,
  collect,
  context,
  page,
  request,
  transport,
} from '../../registry/test/awkward.js';
import { BevyConfig, createBevyConnector } from '../src/index.js';
export default {
  kind: 'bevy',
  name: true,
  title: true,
  fallback: true,
  read({ rows, size }) {
    const users = rows.map((r) => ({
      id: r.author,
      full_name: r.name,
      first_name: r.fallback,
      title: r.title,
      date_joined: r.time,
      avatar: { url: r.url },
    }));
    const attendees = rows.map((r, i) => ({
      id: r.id,
      user_id: r.author,
      user: users[i],
      event_id: 4,
      event_url: r.url,
      created_date: r.time,
      checkin_date: r.time,
      ticket_title: r.title,
    }));
    const fetch = transport((u) => {
      const list: unknown[] = u.pathname.endsWith('/user/')
        ? users
        : u.pathname.endsWith('/events/')
          ? [{ id: 4 }]
          : u.pathname.endsWith('/attendees/')
            ? attendees
            : [];
      return { results: page(list, size, Number(u.searchParams.get('page'))), count: list.length };
    });
    return collect(
      createBevyConnector({ fetch, sleep: async () => {} }),
      context(
        BevyConfig.parse({
          baseUrl,
          resourcePaths: {
            chapters: '/api/chapters/',
            chapterMembers: '/api/chapters/{chapterId}/members/',
            events: '/api/events/',
            attendees: '/api/events/{eventId}/attendees/',
          },
          pageSize: size,
        }),
        { apiKey: 'key' },
      ),
      [
        request([
          { type: 'user', data: users },
          { type: 'attendee', data: attendees },
        ]),
      ],
    );
  },
} satisfies Case;
