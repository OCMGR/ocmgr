/**
 * A `fetch` that serves the recorded fixtures under `./fixtures/api` the way a
 * Discourse forum would: `Api-Key`/`Api-Username` headers, the admin user list
 * paged 100 at a time by `page`, topic lists paged by `page` with
 * `more_topics_url`, `/posts.json` paged backwards by `before`, and — on
 * demand — the failure modes the connector has to survive (both shapes of 429,
 * a key that is not an admin key, a key that may list users but not read their
 * addresses, a category that 403s).
 *
 * No network, no clock, no sleeping: every test drives this.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ADMIN_PAGE_SIZE, BADGES_PAGE_SIZE, POSTS_PAGE_SIZE } from '../src/index.js';

const DIR = join(import.meta.dirname, 'fixtures', 'api');

function fixture<T>(name: string): T {
  return JSON.parse(readFileSync(join(DIR, `${name}.json`), 'utf8')) as T;
}

export const BASE_URL = 'https://forum.example.com';

interface RawUser {
  id: number;
  username: string;
  staged?: boolean;
  email?: string;
  secondary_emails?: string[];
  [k: string]: unknown;
}

interface RawPost {
  id: number;
  [k: string]: unknown;
}

export interface FakeOptions {
  /** The account the key acts as, as `/session/current.json` reports it. */
  currentUser?: { id: number; username: string; admin?: boolean; moderator?: boolean };
  /** Answer every `/admin/**` call with 403, as a non-"All Users" key does. */
  noAdmin?: boolean;
  /**
   * Behave like a key that may list users but not read their addresses: no
   * `email`/`secondary_emails` key at all on any row except the key's own
   * account and staged users, which Discourse discloses regardless.
   */
  noEmails?: boolean;
  /** Answer the first call to each of these paths with a plain-text 429 + `Retry-After: 3`. */
  rateLimitOnce?: string[];
  /** Answer the first call to each of these paths with the controller's JSON 429 (no `Retry-After`). */
  rateLimitJsonOnce?: string[];
  /** Answer every call to each of these paths with 429; the connector must give up. */
  rateLimitAlways?: string[];
  /** Answer these paths with 403. */
  forbid?: string[];
  /** Answer the first call to each of these paths with a 500. */
  serverErrorOnce?: string[];
  /**
   * Answer these paths with **200 and an HTML page**, as a forum behind
   * `login_required` or a Cloudflare interstitial does: the status says
   * everything is fine and the body is a login form.
   */
  htmlPage?: string[];
  /**
   * Pad the admin user list with generated members so the walk really pages.
   * The fixture rows always come first, so a bounded `maxProfileCalls` still
   * lands on them.
   */
  padUsersTo?: number;
  /** Pad `/posts.json` with generated posts so the `before` walk really pages. */
  padPostsTo?: number;
  /** Pad the "Welcome" badge with generated grants so its `offset` walk really pages. */
  padGrantsTo?: number;
}

export interface FakeDiscourse {
  fetch: typeof fetch;
  /** Path (no query) of every request, in order. */
  calls: string[];
  /** Full URL of every request, in order. */
  urls: string[];
  /** The `Api-Key`/`Api-Username` headers of the last request. */
  auth: { key: string | null; username: string | null };
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

/** The middleware's shape: `text/plain`, `Retry-After`, no JSON at all. */
function rateLimitedText(seconds: number): Response {
  return new Response(`Slow down, too many requests. Error code: id_10s_limit.`, {
    status: 429,
    headers: {
      'content-type': 'text/plain',
      'retry-after': String(seconds),
      'discourse-rate-limit-error-code': 'id_10s_limit',
    },
  });
}

/** `ApplicationController`'s shape: JSON with `extras.wait_seconds`, and here *no* `Retry-After`. */
function rateLimitedJson(seconds: number): Response {
  return json(
    {
      errors: [`You've performed this action too many times. Please wait ${seconds} seconds.`],
      error_type: 'rate_limit',
      extras: { wait_seconds: seconds, time_left: `${seconds} seconds` },
    },
    429,
  );
}

export function fakeDiscourse(options: FakeOptions = {}): FakeDiscourse {
  const users = fixture<RawUser[]>('users');
  const details = fixture<Record<string, Record<string, unknown>>>('user-details');
  const profiles = fixture<Record<string, Record<string, unknown>>>('profiles');
  const categories = fixture<Record<string, unknown>>('categories');
  const topics = fixture<Record<string, Array<Array<Record<string, unknown>>>>>('topics');
  const posts = fixture<RawPost[]>('posts');
  const site = fixture<Record<string, unknown>>('site');

  const me = options.currentUser ?? { id: 1, username: 'system', admin: true, moderator: false };
  const seen = new Map<string, number>();
  const state: FakeDiscourse = {
    fetch: async () => new Response(null, { status: 500 }),
    calls: [],
    urls: [],
    auth: { key: null, username: null },
  };

  const allUsers: RawUser[] = [...users];
  for (let i = allUsers.length; i < (options.padUsersTo ?? 0); i += 1) {
    allUsers.push({
      id: 1000 + i,
      username: `member${i}`,
      name: `Member ${i}`,
      active: true,
      staged: false,
      trust_level: 1,
      created_at: `2025-01-01T00:00:${String(i % 60).padStart(2, '0')}.000Z`,
      email: `member${i}@example.com`,
    });
  }

  const allPosts: RawPost[] = [...posts];
  for (let i = allPosts.length; i < (options.padPostsTo ?? 0); i += 1) {
    allPosts.push({
      id: 8000 - i,
      user_id: 12,
      username: 'ada',
      created_at: '2025-01-01T00:00:00.000Z',
      post_number: 2,
      post_type: 1,
      topic_id: 200 + i,
      topic_slug: `filler-${i}`,
      topic_title: `Filler ${i}`,
      category_id: 5,
      raw: 'filler',
    });
  }
  allPosts.sort((a, b) => b.id - a.id);

  // Newest first, as `UserBadgesController#index` orders them. Badge 9 is one
  // the forum hides: it has a grant, and `/badges.json` does not list it.
  const badges = [
    { id: 5, name: 'Welcome', slug: 'welcome', grant_count: 2 },
    { id: 3, name: 'Regular', slug: 'regular', grant_count: 1 },
    { id: 7, name: 'Never granted', slug: 'never-granted', grant_count: 0 },
  ];
  const grant = (id: number, badge_id: number, user_id: number) => ({
    id,
    badge_id,
    user_id,
    granted_by_id: -1,
    granted_at: '2024-03-01T10:00:00.000Z',
    created_at: '2024-03-01T10:05:00.000Z',
    post_id: 9005,
    topic_id: 101,
  });
  const grants = [grant(33, 5, 13), grant(32, 5, -1), grant(31, 5, 12), grant(21, 3, 12)];
  for (let i = grants.length; i < (options.padGrantsTo ?? 0); i += 1)
    grants.push(grant(100 + i, 5, 12));

  const listRow = (u: RawUser): RawUser => {
    const row = { ...u };
    if (options.noEmails === true && u.id !== me.id && u.staged !== true) {
      delete row.email;
      delete row.secondary_emails;
    }
    return row;
  };

  const hit = (path: string, list: readonly string[] | undefined): boolean =>
    list?.some((p) => path.startsWith(p)) ?? false;

  const once = (path: string, list: readonly string[] | undefined): boolean => {
    if (!hit(path, list)) return false;
    const key = `${path}|${list?.join(',')}`;
    const n = seen.get(key) ?? 0;
    seen.set(key, n + 1);
    return n === 0;
  };

  state.fetch = (async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : String(input));
    const path = url.pathname;
    state.calls.push(path);
    state.urls.push(url.toString());
    const headers = new Headers(init?.headers ?? {});
    state.auth = { key: headers.get('api-key'), username: headers.get('api-username') };

    if (once(path, options.serverErrorOnce)) return new Response('boom', { status: 500 });
    if (hit(path, options.htmlPage)) {
      return new Response(
        '<!DOCTYPE html><html><body><form id="login-form"></form></body></html>',
        {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        },
      );
    }
    if (hit(path, options.rateLimitAlways)) return rateLimitedText(3);
    if (once(path, options.rateLimitOnce)) return rateLimitedText(3);
    if (once(path, options.rateLimitJsonOnce)) return rateLimitedJson(4);
    if (hit(path, options.forbid)) return json({ errors: ['You are not permitted.'] }, 403);
    if (options.noAdmin === true && path.startsWith('/admin/')) {
      return json({ errors: ["You don't have permission."] }, 403);
    }

    if (path === '/session/current.json') return json({ current_user: me });
    if (path === '/site/basic-info.json') {
      return json({ title: 'Example Forum', description: 'A place to talk' });
    }
    if (path === '/site.json') return json(site);
    if (path === '/categories.json') return json(categories);

    if (path === '/admin/users/list/active.json') {
      const page = Math.max(1, Number.parseInt(url.searchParams.get('page') ?? '1', 10));
      const start = (page - 1) * ADMIN_PAGE_SIZE;
      return json(allUsers.slice(start, start + ADMIN_PAGE_SIZE).map(listRow));
    }

    const adminUser = /^\/admin\/users\/(\d+)\.json$/.exec(path);
    if (adminUser !== null) {
      const row = details[adminUser[1] as string];
      if (row === undefined) return json({ errors: ['Not found'] }, 404);
      return json(row);
    }

    const profile = /^\/u\/([^/]+)\.json$/.exec(path);
    if (profile !== null) {
      const row = profiles[decodeURIComponent(profile[1] as string)];
      if (row === undefined) return json({ errors: ['Not found'] }, 404);
      return json({ user: row });
    }

    const category = /^\/c\/([^/]+)\/(\d+)\.json$/.exec(path);
    if (category !== null) {
      const slug = category[1] as string;
      const pages = topics[slug] ?? [];
      const page = Math.max(0, Number.parseInt(url.searchParams.get('page') ?? '0', 10));
      const rows = pages[page] ?? [];
      return json({
        topic_list: {
          per_page: 30,
          topics: rows,
          ...(page + 1 < pages.length
            ? { more_topics_url: `/c/${slug}/${category[2]}?page=${page + 1}` }
            : {}),
        },
      });
    }

    if (path === '/badges.json') return json({ badges, badge_types: [] });
    if (path === '/user_badges.json') {
      const badge = Number(url.searchParams.get('badge_id'));
      const offset = Number(url.searchParams.get('offset') ?? 0);
      const rows = grants
        .filter((row) => row.badge_id === badge)
        .slice(offset, offset + BADGES_PAGE_SIZE);
      return json({
        badges: badges.filter((row) => row.id === badge),
        users: allUsers
          .filter((user) => rows.some((row) => row.user_id === user.id))
          .map(({ id, username, name }) => ({ id, username, name })),
        user_badge_info: { grant_count: 99, user_badges: rows },
      });
    }

    if (path === '/posts.json') {
      const before = url.searchParams.get('before');
      const cutoff = before === null ? null : Number.parseInt(before, 10);
      const rows = allPosts.filter((p) => cutoff === null || p.id < cutoff);
      return json({ latest_posts: rows.slice(0, POSTS_PAGE_SIZE) });
    }

    return json({ errors: [`no fixture for ${path}`] }, 404);
  }) as unknown as typeof fetch;

  return state;
}
