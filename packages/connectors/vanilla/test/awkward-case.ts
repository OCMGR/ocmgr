import {
  baseUrl,
  type Case,
  collect,
  context,
  page,
  request,
  transport,
} from '../../registry/test/awkward.js';
import { createVanillaConnector, VanillaConfig } from '../src/index.js';
export default {
  kind: 'vanilla',
  spelling: true,
  read({ rows, size }) {
    const posts = rows.map((r) => ({
      discussionID: Number(r.id),
      insertUserID: Number(r.author),
      insertUser: { userID: Number(r.author), name: r.fallback },
      dateInserted: r.time,
      body: r.text,
      name: r.title,
      url: r.url,
    }));
    const fetch = transport((u) => {
      const n = Number(u.searchParams.get('page') ?? 1);
      if (u.pathname.endsWith('/discussions')) return page(posts, size, n);
      const reaction = rows.find((r) => u.pathname.endsWith(`/${r.id}/reactions`));
      if (reaction)
        return n === 1
          ? [
              {
                recordID: Number(reaction.id),
                recordType: reaction.upper ? 'Discussion' : 'discussion',
                userID: 9,
                tagID: 2,
                dateInserted: reaction.time,
              },
            ]
          : [];
      return posts.find((p) => u.pathname.endsWith(`/discussions/${p.discussionID}`)) ?? [];
    });
    return collect(
      createVanillaConnector({ fetch }),
      context(VanillaConfig.parse({ baseUrl, pageSize: size }), { apiToken: 'key' }),
      posts.map(({ discussionID }) =>
        request({ discussionID }, { 'x-vanilla-event': 'discussion_add' }),
      ),
    );
  },
} satisfies Case;
