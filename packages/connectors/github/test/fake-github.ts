/**
 * A `fetch` that serves the recorded fixtures under `./fixtures` the way
 * api.github.com would: REST lists paginate on `page`/`per_page` and send a
 * `link` header while more pages exist, GraphQL answers user batches,
 * stargazers and discussions, and every response carries rate-limit headers.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const DIR = join(import.meta.dirname, 'fixtures');

function fixture<T>(name: string): T {
  return JSON.parse(readFileSync(join(DIR, name), 'utf8')) as T;
}

export interface FakeOptions {
  repositoryVisibility?: { private?: boolean; visibility?: string };
  /** `x-ratelimit-remaining` reported on every response. Default 4999. */
  remaining?: number;
  /** `x-ratelimit-reset` (epoch seconds). Default now + 3600. */
  reset?: number;
  /** Answer the first request to this path with a secondary rate limit (403 + retry-after). */
  secondaryLimitOnce?: string;
  /** Answer every request to this path with the 422 GitHub sends past its paging cap. */
  paginationLimited?: string;
  /**
   * Answer stargazer queries with a GraphQL error and no data. `'transient'` is
   * an error the connector must not mistake for "this repo has no stargazers".
   */
  stargazersError?: 'transient' | 'not-found';
  /** Answer the first profile batch with a `RATE_LIMITED` error (HTTP 200). */
  graphqlRateLimitOnce?: boolean;
  /**
   * Behave like a token without `read:user`/`user:email`: any profile query
   * that asks for `email` is refused with one `INSUFFICIENT_SCOPES` error per
   * alias and no data, exactly as api.github.com does. A query that omits the
   * field is answered normally.
   */
  insufficientEmailScope?: boolean;
}

export interface FakeGitHub {
  fetch: typeof fetch;
  calls: string[];
  /** GraphQL queries received, in order. */
  graphql: Array<{ query: string; variables: Record<string, unknown> }>;
}

type Json = unknown;

export function fakeGitHub(options: FakeOptions = {}): FakeGitHub {
  const calls: string[] = [];
  const graphql: FakeGitHub['graphql'] = [];
  let secondaryPending = options.secondaryLimitOnce;
  let graphqlRateLimitPending = options.graphqlRateLimitOnce === true;
  const remaining = options.remaining ?? 4999;
  const reset = options.reset ?? Math.floor(Date.now() / 1000) + 3600;

  const users = fixture<Record<string, Json>>('users.json');
  const respond = (body: Json, status = 200, extra: Record<string, string> = {}): Response =>
    new Response(JSON.stringify(body), {
      status,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'x-ratelimit-limit': '5000',
        'x-ratelimit-remaining': String(remaining),
        'x-ratelimit-reset': String(reset),
        ...extra,
      },
    });

  /** A REST list page plus the `link` header api.github.com would send with it. */
  const paginate = (list: Json[], url: URL): Response => {
    const perPage = Number(url.searchParams.get('per_page') ?? '30');
    const page = Number(url.searchParams.get('page') ?? '1');
    const slice = list.slice((page - 1) * perPage, page * perPage);
    const more = page * perPage < list.length;
    const next = new URL(url);
    next.searchParams.set('page', String(page + 1));
    return respond(slice, 200, more ? { link: `<${next.href}>; rel="next"` } : {});
  };

  /** GraphQL stargazers: `after` is `cursor:<index>` into the fixture. */
  const stargazerPage = (first: number, after: string | null): Json => {
    const rows =
      fixture<Array<{ starred_at: string; user: Record<string, Json> }>>('stargazers.json');
    const start = after === null ? 0 : Number(after.split(':')[1] ?? '0');
    const end = Math.min(start + first, rows.length);
    return {
      data: {
        repository: {
          stargazers: {
            pageInfo: {
              hasNextPage: end < rows.length,
              endCursor: end < rows.length ? `cursor:${end}` : null,
            },
            edges: rows.slice(start, end).map((r) => ({
              starredAt: r.starred_at,
              node: {
                databaseId: r.user.id,
                login: r.user.login,
                avatarUrl: r.user.avatar_url,
                url: r.user.html_url,
              },
            })),
          },
        },
      },
    };
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
    );
    const method = (init?.method ?? 'GET').toUpperCase();
    const path = url.pathname;
    calls.push(`${method} ${path}${url.search}`);

    if (secondaryPending !== undefined && path === secondaryPending) {
      secondaryPending = undefined;
      return respond(
        { message: 'You have exceeded a secondary rate limit. Please wait a few minutes.' },
        403,
        { 'retry-after': '2' },
      );
    }

    if (method === 'POST' && path === '/graphql') {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        query: string;
        variables?: Record<string, unknown>;
      };
      graphql.push({ query: body.query, variables: body.variables ?? {} });
      if (body.query.includes('stargazers(')) {
        if (options.stargazersError !== undefined && body.variables?.name === 'widgets') {
          return respond({
            data: { repository: null },
            errors:
              options.stargazersError === 'not-found'
                ? [
                    {
                      type: 'NOT_FOUND',
                      message: "Could not resolve to a Repository with the name 'acme/widgets'.",
                    },
                  ]
                : [{ message: 'Something went wrong while executing your query.' }],
          });
        }
        if (body.variables?.name !== 'widgets') {
          return respond({
            data: {
              repository: {
                stargazers: { pageInfo: { hasNextPage: false, endCursor: null }, edges: [] },
              },
            },
          });
        }
        return respond(
          stargazerPage(
            Number(body.variables.first ?? 100),
            (body.variables.after as string | null) ?? null,
          ),
        );
      }
      if (body.query.includes('discussions(')) {
        if (body.variables?.name === 'widgets') return respond(fixture('discussions.json'));
        return respond({
          data: { repository: { discussions: null } },
          errors: [{ message: 'Discussions are not enabled for this repository.' }],
        });
      }
      if (graphqlRateLimitPending) {
        graphqlRateLimitPending = false;
        return respond({
          data: null,
          errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }],
        });
      }
      const aliases = [...body.query.matchAll(/(u\d+): user\(login: "([^"]+)"\)/g)];
      if (options.insufficientEmailScope === true && /\bemail\b/.test(body.query)) {
        return respond({
          data: null,
          errors: aliases.map((m) => ({
            type: 'INSUFFICIENT_SCOPES',
            path: [m[1]],
            message:
              "Your token has not been granted the required scopes to execute this query. The 'email' field requires one of the following scopes: ['user:email', 'read:user'], but your token has only been granted the: ['read:org', 'repo'] scopes.",
          })),
        });
      }
      // GraphQL returns only the fields the query selected, so a downgraded
      // query must not leak the fixture's `email` back to the connector.
      const wantsEmail = /\bemail\b/.test(body.query);
      const project = (u: Json): Json => {
        if (wantsEmail || typeof u !== 'object' || u === null) return u;
        const { email: _dropped, ...rest } = u as Record<string, Json>;
        return rest;
      };
      const data: Record<string, Json> = {};
      const errors: Json[] = [];
      for (const m of aliases) {
        const alias = m[1] as string;
        const login = m[2] as string;
        const u = users[login];
        if (u === undefined) {
          data[alias] = null;
          errors.push({
            type: 'NOT_FOUND',
            path: [alias],
            message: `Could not resolve to a User with the login of '${login}'.`,
          });
        } else data[alias] = project(u);
      }
      return respond(errors.length > 0 ? { data, errors } : { data });
    }

    if (options.paginationLimited === path) {
      return respond(
        {
          message:
            'In order to keep the API fast for everyone, pagination is limited for this resource.',
        },
        422,
      );
    }

    switch (path) {
      case '/user':
        return respond({ login: 'tester', id: 42 }, 200, {
          'x-oauth-scopes': 'read:org, read:user, user:email, public_repo',
        });
      case '/orgs/acme':
        return respond({ login: 'acme', public_repos: 3 });
      case '/repos/acme/widgets':
      case '/repos/acme/empty':
      case '/repos/acme/forky':
        return respond({
          full_name: path.slice('/repos/'.length),
          fork: path.endsWith('/forky'),
          archived: path.endsWith('/empty'),
          ...(options.repositoryVisibility ?? { private: false, visibility: 'public' }),
        });
      case '/orgs/acme/repos':
        return paginate(fixture('repos.json'), url);
      case '/orgs/acme/members':
        return paginate(fixture('members.json'), url);
      case '/repos/acme/widgets/forks':
        return paginate(fixture('forks.json'), url);
      case '/repos/acme/widgets/issues':
        return paginate(fixture('issues.json'), url);
      case '/repos/acme/widgets/issues/comments':
        return paginate(fixture('comments.json'), url);
      case '/repos/acme/widgets/pulls/comments':
        return paginate(fixture('review_comments.json'), url);
      case '/repos/acme/widgets/commits':
        return paginate(fixture('commits.json'), url);
      case '/repos/acme/empty/commits':
        return respond({ message: 'Git Repository is empty.' }, 409);
      default:
        if (path.startsWith('/repos/acme/empty/')) return paginate([], url);
        return respond({ message: `Not Found: ${path}` }, 404);
    }
  };

  return { fetch: fetchImpl, calls, graphql };
}
