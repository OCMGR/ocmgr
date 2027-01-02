import type { PresenceChange } from '../../registry/test/awkward.js';
import {
  type Case,
  collect,
  context,
  page,
  request,
  transport,
} from '../../registry/test/awkward.js';
import { createGitHubConnector, GitHubConfig } from '../src/index.js';
import { fakeGitHub } from './fake-github.js';
export default {
  kind: 'github',
  changes: [
    ...['impossible', 'missing', 'blank'].map(
      (input): PresenceChange => ({
        input,
        source: 'walk',
        action: 'remove',
        activities: [['issue:acme/empty#101', '701', null]],
        reason: 'The issue has no valid creation time.',
      }),
    ),
    {
      input: 'impossible',
      source: 'hook',
      action: 'remove',
      activities: [['issue:acme/empty#101', '701', null]],
      fragments: ['701', '701'],
      reason: 'Reject a delivery dated 30 February just like any other malformed date.',
    },
  ],

  name: true,
  title: true,
  spelling: true,
  read({ rows, size }) {
    const fake = fakeGitHub();
    const mixed = rows[0]?.upper;
    const issues = rows.map((r) => ({
      number: Number(r.id),
      created_at: r.time,
      body: r.text,
      title: r.title,
      html_url: r.url,
      user: { id: Number(r.author), type: 'User', login: `user${r.author}` },
    }));
    const list = transport((u) => {
      const n = Number(u.searchParams.get('page') ?? 1);
      return Response.json(page(issues, size, n), {
        headers:
          n * size < issues.length
            ? { link: `<${u.origin}${u.pathname}?page=${n + 1}>; rel="next"` }
            : {},
      });
    });
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const u = new URL(String(input));
      if (u.pathname.endsWith('/members')) return Response.json([]);
      if (u.pathname.endsWith('/issues')) return list(input, init);
      if (u.pathname === '/graphql') {
        const { query } = JSON.parse(String(init?.body));
        if (query.includes('user(login:')) {
          const data: Record<string, unknown> = {};
          for (const [, alias, login] of query.matchAll(/(u\d+): user\(login: "([^"]+)"\)/g)) {
            const r = rows.find((r) => `user${r.author}` === login);
            if (r)
              data[alias] = {
                login,
                databaseId: Number(r.author),
                name: r.name,
                websiteUrl: r.url,
                avatarUrl: r.url,
                company: null,
                email: null,
                location: null,
                bio: r.text,
                twitterUsername: null,
                createdAt: r.time,
                socialAccounts: { nodes: [] },
              };
          }
          return Response.json({ data });
        }
      }
      // Both organisation spellings resolve to the same discovery fixture.
      if (u.pathname === '/orgs/Acme/repos') {
        u.pathname = '/orgs/acme/repos';
        return fake.fetch(u, init);
      }
      return fake.fetch(input, init);
    };
    const config = GitHubConfig.parse({
      org: mixed ? 'Acme' : 'acme',
      repos: [mixed ? 'Acme/Empty' : 'acme/empty'],
      perPage: size,
    });
    return collect(
      createGitHubConnector({ fetch, sleep: async () => {} }),
      context(config, { token: 'test' }),
      issues.map((issue) =>
        request(
          {
            action: 'opened',
            issue,
            repository: { owner: { login: 'acme' }, full_name: 'acme/empty', private: false },
          },
          { 'x-github-event': 'issues' },
        ),
      ),
    );
  },
} satisfies Case;
