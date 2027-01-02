import {
  baseUrl,
  type Case,
  collect,
  context,
  page,
  transport,
} from '../../registry/test/awkward.js';
import { createFlarumConnector, FlarumConfig } from '../src/index.js';
export default {
  kind: 'flarum',
  gaps: {
    refuses: /pagination did not advance/,
    reason: 'An empty page that promises more looks like a source that is not moving on.',
  },
  repeatStops: [
    {
      inputs: ['twice'],
      error: 'Error: Flarum returned duplicate resource IDs within a page',
      reason: 'Duplicate IDs break the resource count used to validate offsets.',
    },
    {
      inputs: ['pages'],
      error: 'Error: Flarum repeated a page at a new offset',
      reason: 'The server ignored the offset.',
    },
    {
      inputs: ['overlap'],
      error:
        'ConnectorCheckpointError: Flarum pagination overlaps the previous page; source ordering changed. Explicitly restart with a null cursor and reconcile counts against an export.',
      reason:
        'The user list sorts by ascending join time and username. A shift can hide a missing account.',
    },
  ],

  title: true,
  name: true,
  limits: [500],
  read({ rows, size }) {
    const users = rows.map((r) => ({
      type: 'users',
      id: r.author,
      attributes: { username: r.fallback, displayName: r.name, avatarUrl: r.url, joinTime: r.time },
    }));
    const discussions = rows.map((r) => ({
      type: 'discussions',
      id: r.id,
      attributes: { title: r.title, createdAt: r.time },
      relationships: { user: { data: { type: 'users', id: r.author } } },
    }));
    const fetch = transport((u) => {
      if (u.pathname.endsWith('/users') || u.pathname.endsWith('/discussions')) {
        const list = u.pathname.endsWith('/users') ? users : discussions;
        const start = Number(u.searchParams.get('page[offset]'));
        return {
          data: page<unknown>(list, size, start / size + 1),
          links:
            start + size < list.length ? { next: `?page[offset]=${String(start + size)}` } : {},
        };
      }
      if (u.pathname.endsWith('/posts')) return { data: [] };
      const parent = discussions.find((d) => u.pathname.endsWith(`/discussions/${d.id}`));
      if (parent) return { data: parent };
      return {
        data: {
          type: 'forums',
          id: '1',
          attributes: { version: '1.8.10', baseUrl },
          relationships: { actor: { data: { type: 'users', id: '9' } } },
        },
      };
    });
    return collect(
      createFlarumConnector({ fetch }),
      context(FlarumConfig.parse({ baseUrl, userId: '9', version: '1.8', pageSize: size }), {
        token: 'test-key',
      }),
    );
  },
} satisfies Case;
