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
      const n = q.after ? 2 : 1;
      const listing = url.endsWith('/new');
      const children = listing ? page(posts, size, n) : [];
      return {
        status: 200,
        body: {
          data: {
            children,
            after: listing && n * size < rows.length ? children.at(-1)?.data.name : null,
          },
        },
      };
    });
  },
} satisfies Case;
