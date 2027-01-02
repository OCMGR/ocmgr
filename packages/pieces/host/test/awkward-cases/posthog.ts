import { type Case, collect, page, replay } from '../../../../connectors/registry/test/awkward.js';
import { pieceMapping } from '../../src/catalogue.js';
import { createPieceConnector, runRecipe } from '../../src/connector.js';
import { context, fakeRuntime, type Route } from '../breadth-fakes.js';

export default {
  kind: 'piece:posthog',
  name: true,
  async read({ rows, size }) {
    const mapping = pieceMapping('posthog');
    const pages = replay<ReturnType<Route>>();
    const route: Route = (url, q) => {
      const people = url.endsWith('/persons/');
      const key = people ? 'offset' : 'after';
      const n = Number(q[key] ?? 0) / size + 1;
      return {
        status: 200,
        body: {
          results: page(rows, size, n).map((r) =>
            people
              ? { id: r.id, distinct_ids: [r.author], properties: { name: r.name } }
              : {
                  uuid: r.id,
                  distinct_id: r.author,
                  event: 'joined',
                  timestamp: r.time,
                  properties: { $current_url: r.url },
                },
          ),
          next: n * size < rows.length ? `https://us.posthog.com${url}?${key}=${n * size}` : null,
        },
      };
    };
    const runtime = fakeRuntime((url, q, call) => pages(url, q, () => route(url, q, call)));
    const connector = createPieceConnector(mapping, runtime);
    const ctx = context(connector.configSchema.parse({ projectId: '42', region: 'us' }));
    const out = await collect(connector, ctx);
    // Events are a separate poll recipe. The backfill only lists people.
    const trigger = mapping.piece.triggers.find((t) => t.kind === 'recipe-poll');
    if (!trigger?.recipe) throw Error('Missing PostHog poll');
    let cursor: unknown = null;
    do {
      if (out.walk.length >= 100) throw Error('PostHog page limit');
      const result = await runRecipe(mapping, trigger.recipe, ctx, cursor, runtime);
      cursor = result.cursor;
      ctx.pieceStore = result.store;
      out.walk.push({ ...result.page, nextCursor: cursor });
    } while (cursor !== null);
    return out;
  },
} satisfies Case;
