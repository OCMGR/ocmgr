import { type Case, collect, context, page, transport } from '../../registry/test/awkward.js';
import { createMeetupConnector, MeetupConfig } from '../src/index.js';
import { fakeConfig, fakeCredentials } from './fake-meetup.js';
export default {
  kind: 'meetup',
  changes: [
    {
      input: 'impossible',
      source: 'walk',
      action: 'remove',
      activities: [['host:101:701', '701', null]],
      reason: 'An event cannot have been hosted on 30 February.',
    },
  ],

  name: true,
  title: true,
  read({ rows, size }) {
    const events = rows.map((r) => ({
      id: r.id,
      title: r.title,
      description: r.text,
      eventUrl: r.url,
      dateTime: r.time,
      eventHosts: [{ name: r.name, member: { id: r.author, name: r.name } }],
    }));
    const fetch = transport((_, body) => {
      const { query, variables } = JSON.parse(body);
      const n = Number(variables.after ?? 1);
      const more = n * size < events.length;
      const empty = { edges: [], pageInfo: { hasNextPage: false, endCursor: null } };
      if (query.includes('event(id:'))
        return {
          data: {
            event: {
              ...events.find((e) => e.id === variables.id),
              group: { urlname: 'ocmgr' },
              rsvps: empty,
            },
          },
        };
      return {
        data: {
          groupByUrlname: {
            memberships: empty,
            events: {
              edges: page(events, size, n).map((node) => ({ node })),
              pageInfo: { hasNextPage: more, endCursor: more ? String(n + 1) : null },
            },
          },
        },
      };
    });
    return collect(
      createMeetupConnector({ fetch, sleep: async () => {} }),
      context(MeetupConfig.parse({ ...fakeConfig, pageSize: size }), fakeCredentials),
    );
  },
} satisfies Case;
