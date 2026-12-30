import { type Case, collect, context, page, transport } from '../../registry/test/awkward.js';
import { createDiscordConnector, DiscordConfig } from '../src/index.js';
import { fakeConfig, fakeCredentials } from './fake-discord.js';
export default {
  kind: 'discord',
  name: true,
  read({ rows, size }) {
    let n = 0;
    const fetch = transport((u) => {
      if (u.pathname.endsWith('/members'))
        return page(rows, size, ++n).map((r) => ({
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
