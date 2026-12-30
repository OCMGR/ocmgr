import { type Case, page } from '../../../../connectors/registry/test/awkward.js';
import { piece } from './piece.js';
export default [
  {
    kind: 'piece:zoom',
    name: true,
    title: true,
    read({ rows, size }) {
      const guests = rows.map((r) => ({
        id: r.id,
        email: `${r.author}@example.org`,
        first_name: r.given,
        last_name: r.family,
        create_time: r.time,
        status: 'approved',
      }));
      return piece('zoom', {}, (url, q) => {
        if (url === '/users/me/webinars')
          return {
            status: 200,
            body: {
              webinars: [
                {
                  id: 85746065432,
                  topic: rows[0]?.title,
                  start_time: '2026-09-10T17:00:00Z',
                  duration: 60,
                  timezone: 'UTC',
                },
              ],
              next_page_token: '',
            },
          };
        const n = Number(q.next_page_token ?? 1);
        return {
          status: 200,
          body: url.endsWith('/registrants')
            ? {
                registrants: page(guests, size, n),
                next_page_token: n * size < rows.length ? String(n + 1) : '',
              }
            : { participants: [], next_page_token: '' },
        };
      });
    },
  },
  {
    kind: 'piece:zoom',
    variant: 'events',
    fallback: true,
    name: true,
    title: true,
    limits: [32, 320],
    read({ rows, size }) {
      const guests = rows.map((r) => ({
        tickets: [{ ticket_id: r.id }],
        email: `${r.author}@example.org`,
        display_name: r.name,
        first_name: r.fallback,
        register_date: r.time,
      }));
      return piece('zoom', { product: 'events' }, (url, q) => {
        if (url === '/zoom_events/events')
          return {
            status: 200,
            body: {
              events:
                q.event_status_type === 'past'
                  ? [
                      {
                        event_id: 'E1',
                        name: rows[0]?.title,
                        start_time: '2026-09-10T17:00:00Z',
                        end_time: '2026-09-10T18:00:00Z',
                        attendance_type: 'virtual',
                      },
                    ]
                  : [],
              next_page_token: '',
            },
          };
        const n = Number(q.next_page_token ?? 1);
        return {
          status: 200,
          body: url.endsWith('/ticket_registration')
            ? {
                registrations: page(guests, size, n),
                next_page_token: n * size < rows.length ? String(n + 1) : '',
              }
            : { attendees: [], next_page_token: '' },
        };
      });
    },
  },
  {
    kind: 'piece:zoom',
    variant: 'instances',
    name: true,
    title: true,
    limits: [320],
    read({ rows, size }) {
      const participants = rows.map((r) => ({
        id: r.author,
        registrant_id: r.id,
        name: r.name,
        user_email: `${r.author}@example.org`,
        join_time: r.time,
        duration: 99,
      }));
      return piece('zoom', { webinar_attendance: 'all-occurrences' }, (url, q) => {
        const start_time = '2026-02-20T09:00:00Z';
        if (url === '/users/me/webinars')
          return {
            status: 200,
            body: {
              webinars: [{ id: 85746065432, type: 9, topic: rows[0]?.title, start_time }],
              next_page_token: '',
            },
          };
        if (url.endsWith('/instances'))
          return { status: 200, body: { webinars: [{ uuid: 'series-instance', start_time }] } };
        const n = Number(q.next_page_token ?? 1);
        return {
          status: 200,
          body: url.endsWith('/participants')
            ? {
                participants: page(participants, size, n),
                next_page_token: n * size < rows.length ? String(n + 1) : '',
              }
            : { registrants: [], next_page_token: '' },
        };
      });
    },
  },
] satisfies Case[];
