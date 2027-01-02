import { type Case, page } from '../../../../connectors/registry/test/awkward.js';
import { piece } from './piece.js';
export default {
  kind: 'piece:reddit',
  spelling: true,
  read({ rows, size }) {
    const posts = rows.map((r) => ({
      data: {
        name: `t3_${r.id}`,
        subreddit: 'community',
        author: (r.upper ? 'USER' : 'user') + r.author,
        title: r.title,
        created_utc: r.unix,
        selftext: r.text,
        url: r.url,
      },
    }));
    return piece('reddit', { subreddit: 'community' }, (url, q) => {
      if (url.startsWith('/comments/'))
        return { status: 200, body: [{}, { data: { children: [] } }] };
      const listing = url.endsWith('/new');
      const from = posts.findIndex((p) => p.data.name === q.after) + 1;
      const last = posts[from + size - 1];
      const children = listing ? page(posts.slice(from), size, 1) : [];
      return {
        status: 200,
        body: {
          data: {
            children,
            after: listing && last && last !== posts.at(-1) ? last.data.name : null,
          },
        },
      };
    });
  },
} satisfies Case;
