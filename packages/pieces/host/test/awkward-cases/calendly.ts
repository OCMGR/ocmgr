import { type Case, page } from '../../../../connectors/registry/test/awkward.js';
import { piece } from './piece.js';
export default {
  kind: 'piece:calendly',
  name: true,
  title: true,
  read({ rows, size }) {
    const user = 'https://api.calendly.com/users/U-1';
    const event = {
      uri: 'https://api.calendly.com/scheduled_events/EV-1',
      event_memberships: [{ user }],
      name: rows[0]?.title,
      status: 'active',
      start_time: '2026-10-01T15:00:00Z',
      end_time: '2026-10-01T15:30:00Z',
      location: { type: rows[0]?.text },
    };
    const invitees = rows.map((r) => ({
      uri: `${event.uri}/invitees/INV-${r.id}`,
      email: `${r.author}@example.org`,
      name: r.name,
      status: 'active',
      created_at: r.time,
    }));
    return piece(
      'calendly',
      { user, organization: 'https://api.calendly.com/organizations/O-1' },
      (url, query, invocation) => {
        if (invocation.kind === 'trigger-run')
          return { ok: true, result: [(invocation.payload as { body: unknown }).body], store: {} };
        if (url.endsWith('/EV-1')) return { status: 200, body: { resource: event } };
        const n = Number(query.page_token ?? 1);
        const guests = url.endsWith('/invitees');
        return {
          status: 200,
          body: {
            collection: guests ? page(invitees, size, n) : [event],
            pagination: {
              next_page_token: guests && n * size < rows.length ? String(n + 1) : null,
            },
          },
        };
      },
      invitees.map((i) => ({
        event: 'invitee.created',
        created_at: i.created_at,
        payload: { ...i, scheduled_event: event },
      })),
    );
  },
} satisfies Case;
