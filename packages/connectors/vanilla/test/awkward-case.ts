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
  changes: (['walk', 'hook'] as const).map((source) => ({
    input: 'impossible',
    source,
    action: 'remove',
    activities:
      source === 'walk'
        ? [
            ['discussion:101', '701', null],
            ['reaction:discussion:101:9:2:2026-03-02T09:10:11.000Z', '9', null],
          ]
        : [['discussion:101', '701', null]],
    fragments: ['701', '701'],
    reason: 'The impossible discussion date invalidates its expanded author and nested reaction.',
  })),

  repeatStops: [
    {
      inputs: ['twice', 'pages', 'overlap', 'reverse'],
      error: 'Error: Vanilla did not return increasing primary IDs',
      reason:
        'Vanilla advances by primary ID. A repeated or descending key makes the checkpoint unreliable.',
    },
  ],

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
      if (u.pathname.endsWith('/discussions')) {
        // A page is the next rows past the ID, before hidden ones are removed.
        const after = Number(u.searchParams.get('discussionID')?.slice(1));
        const rest = posts.slice(posts.findIndex((p) => p.discussionID === after) + 1);
        return Response.json(page(rest, size, n), {
          headers: n * size < rest.length ? { link: '<https://example.com>; rel="next"' } : {},
        });
      }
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
