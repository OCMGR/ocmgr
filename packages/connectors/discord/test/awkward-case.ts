import { type Case, collect, context, transport } from '../../registry/test/awkward.js';
import { createDiscordConnector, DiscordConfig } from '../src/index.js';
import { fakeConfig, fakeCredentials } from './fake-discord.js';
export default {
  kind: 'discord',
  gaps: {
    full: 'Discord pages by ID and hides no members. It documents no other sign of the last page.',
  },
  changes: [
    {
      input: 'impossible',
      source: 'walk',
      action: 'remove',
      activities: [['joined:701:2026-03-02T09:10:11.000Z', '701', null]],
      reason: '30 February cannot establish a server join.',
    },
  ],

  repeatStops: [
    {
      inputs: ['pages'],
      error: 'Error: Discord member cursor did not advance.',
      reason: 'Repeating the last member leaves the pagination cursor unchanged.',
    },
  ],

  name: true,
  read({ rows, size }) {
    const fetch = transport((u) => {
      if (u.pathname.endsWith('/members'))
        // The members after the one it names.
        return rows
          .slice(rows.findIndex((r) => r.author === u.searchParams.get('after')) + 1)
          .slice(0, size)
          .map((r) => ({
            user: { id: r.author, global_name: r.name, username: r.fallback },
            joined_at: r.time,
          }));
      if (u.pathname.endsWith('/123'))
        return { id: '123', name: 'Guild', roles: [{ id: '123', permissions: '66560' }] };
      if (u.pathname.endsWith('/active')) return { threads: [] };
      return [];
    });
    return collect(
      createDiscordConnector({ fetch, sleep: async () => {} }),
      context(DiscordConfig.parse({ ...fakeConfig, pageSize: size }), fakeCredentials),
    );
  },
} satisfies Case;
