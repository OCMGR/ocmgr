import type { PresenceChange } from '../../registry/test/awkward.js';
import { type Case, collect, context, request } from '../../registry/test/awkward.js';
import { createDiscourseConnector, DiscourseConfig, POSTS_PAGE_SIZE } from '../src/index.js';
import { BASE_URL, fakeDiscourse } from './fake-discourse.js';
export default {
  kind: 'discourse',
  gaps: {
    full: 'Discourse 3.3 and later apply permissions in the query, before its limit of 50.',
  },
  changes: (['walk', 'hook'] as const).flatMap((source) =>
    ['impossible', 'missing', 'blank'].map(
      (input): PresenceChange => ({
        input,
        source,
        action: 'remove',
        activities: [['topic:101', '701', null]],
        fragments:
          source === 'walk' && input === 'impossible'
            ? [['701', 'joined_at', '2026-02-30T09:10:11Z']]
            : [],
        reason: 'Drop the undated topic and any impossible account join date.',
      }),
    ),
  ),

  name: true,
  title: true,
  read({ rows, size }) {
    const fake = fakeDiscourse();
    const users = rows.map((r) => ({
      id: Number(r.author),
      username: `user${r.author}`,
      name: r.name,
      title: r.title,
      created_at: r.time,
      active: true,
    }));
    const posts = rows.map((r, i) => ({
      id: Number(r.id),
      user_id: Number(r.author),
      username: users[i]?.username,
      post_number: 1,
      topic_id: Number(r.id),
      created_at: r.time,
      topic_title: r.title,
      raw: r.text,
    }));
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith('/active.json')) return Response.json(users);
      if (path === '/categories.json') return Response.json({ category_list: { categories: [] } });
      if (path === '/posts.json') {
        // Discourse advances only after 50 rows. Pad the first page at the
        // front so its last post is still the first post of the next page.
        if (posts.length <= size) return Response.json({ latest_posts: posts });
        const more = new URL(String(input)).searchParams.has('before');
        const latest_posts = more
          ? posts.slice(size)
          : [...Array(POSTS_PAGE_SIZE - size).fill(posts[0]), ...posts.slice(0, size)];
        return Response.json({ latest_posts });
      }
      return fake.fetch(input, init);
    };
    const config = DiscourseConfig.parse({
      baseUrl: BASE_URL,
      pacing: 0,
      maxProfileCalls: 0,
      badges: false,
    });
    return collect(
      createDiscourseConnector({ fetch, sleep: async () => {} }),
      context(config, { apiKey: 'key', apiUsername: 'system' }),
      posts.map((post) =>
        request(
          { post },
          {
            'X-Discourse-Instance': BASE_URL,
            'X-Discourse-Event': 'post_created',
            'X-Discourse-Event-Id': String(post.id),
            'X-Discourse-Event-Type': 'post',
          },
        ),
      ),
    );
  },
} satisfies Case;
