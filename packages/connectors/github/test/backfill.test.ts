import {
  type ActivityEvent,
  type ConnectorContext,
  type Identity,
  type IdentityFragment,
  identityStart,
} from '@ocmgr/core';
import { describe, expect, it } from 'vitest';
import { assertTransientPrivacy } from '../../../core/test/transient-activity.js';
import { GitHubClient as Client } from '../src/client.js';
import {
  commitAuthorFragments,
  createGitHubConnector,
  EmailScopeState,
  fetchProfiles,
  type GitHubClient,
  GitHubConfig,
  GitHubCursor,
  GraphqlLookupError,
  PROFILE_BATCH,
  type Profile,
  ProfileCache,
  profileFragments,
  profileQuery,
} from '../src/index.js';
import { type FakeOptions, fakeGitHub } from './fake-github.js';

const NOW = '2026-09-06T12:00:00.000Z';

function ctxFor(
  config: Partial<GitHubConfig> = {},
  token = 'ghp_test',
  ingestRunId = 'run-1',
): ConnectorContext<GitHubConfig> {
  return {
    connectionId: 'conn-1',
    ingestRunId,
    config: GitHubConfig.parse({ org: 'acme', ...config }),
    credentials: token === '' ? {} : { token },
    now: () => NOW,
  };
}

function harness(options: FakeOptions & { now?: () => number } = {}) {
  const fake = fakeGitHub(options);
  const sleeps: number[] = [];
  const connector = createGitHubConnector({
    fetch: fake.fetch,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
  return { fake, sleeps, connector };
}

/** Walk the backfill to completion, returning every page and the cursor before each. */
async function walk(
  connector: ReturnType<typeof createGitHubConnector>,
  ctx: ConnectorContext<GitHubConfig>,
) {
  const pages: Array<{
    cursor: GitHubCursor | null;
    fragments: IdentityFragment[];
    activities: ActivityEvent[];
    stats: Record<string, number>;
    warnings: string[] | undefined;
  }> = [];
  let cursor: GitHubCursor | null = null;
  for (let guard = 0; guard < 100; guard += 1) {
    const page = await connector.backfill(ctx, cursor);
    assertTransientPrivacy(page);
    pages.push({
      cursor,
      fragments: page.fragments,
      activities: page.activities,
      stats: page.stats,
      warnings: page.warnings,
    });
    if (page.nextCursor === null) break;
    // Round-trip through JSON: this is what the connection row stores.
    cursor = GitHubCursor.parse(JSON.parse(JSON.stringify(page.nextCursor)));
  }
  return pages;
}

/** The `Ctx` the fragment builders take, for the unit-level cases. */
const CTX = { connectionId: 'conn-1', ingestRunId: 'run-1', now: () => NOW };

const byIdentity = (fragments: IdentityFragment[], externalId: string) =>
  fragments.filter((f) => f.externalId === externalId);
const field = (
  fragments: IdentityFragment[],
  externalId: string,
  name: IdentityFragment['field'],
) =>
  byIdentity(fragments, externalId)
    .filter((f) => f.field === name)
    .map((f) => f.value);

describe('discover', () => {
  it('retains the org avatar from repository owners without another API call', async () => {
    const fake = fakeGitHub();
    const url = 'https://avatars.githubusercontent.com/u/123?v=4';
    const connector = createGitHubConnector({
      sleep: async () => {},
      fetch: async (input, init) => {
        const response = await fake.fetch(input, init);
        const requested = new URL(
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
        );
        if (requested.pathname !== '/orgs/acme/repos') return response;
        const repos = (await response.json()) as Record<string, unknown>[];
        return new Response(
          JSON.stringify(
            repos.map((repo) => ({ ...repo, owner: { login: 'acme', avatar_url: url } })),
          ),
          { status: response.status, headers: response.headers },
        );
      },
    });
    const page = await connector.backfill({ ...ctxFor(), pieceStore: {} }, null);
    expect(page.pieceStore?.['github:orgAvatar']).toEqual({ org: 'acme', url });
    expect(fake.calls.some((call) => /^GET \/orgs\/acme(?:\?|$)/.test(call))).toBe(false);
  });

  it('lists org repos, excluding forks by default', async () => {
    const { connector } = harness();
    const d = await connector.discover(ctxFor());
    expect(d.org).toBe('acme');
    expect(d.repos.map((r) => r.fullName)).toEqual(['acme/empty', 'acme/widgets']);
    const withForks = await connector.discover(ctxFor({ includeForks: true }));
    expect(withForks.repos.map((r) => r.fullName)).toEqual([
      'acme/empty',
      'acme/forky',
      'acme/widgets',
    ]);
    const only = await connector.discover(ctxFor({ repos: ['Widgets'] }));
    expect(only.repos.map((r) => r.fullName)).toEqual(['acme/widgets']);
  });

  function repoPages(pages: string[][]) {
    const fake = fakeGitHub();
    const requested: number[] = [];
    const connector = createGitHubConnector({
      fetch: async (input, init) => {
        const url = new URL(
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
        );
        if (url.pathname !== '/orgs/acme/repos') return fake.fetch(input, init);
        const page = Number(url.searchParams.get('page'));
        requested.push(page);
        const names = pages[page - 1];
        if (!names) throw new Error('Unexpected repository page');
        const rel = page < pages.length ? 'next' : 'prev';
        url.searchParams.set('page', String(rel === 'next' ? page + 1 : page - 1));
        return Response.json(
          names.map((name) => ({
            name,
            full_name: `acme/${name}`,
            fork: false,
            archived: false,
            private: false,
            html_url: `https://github.com/acme/${name}`,
            stargazers_count: 0,
            forks_count: 0,
          })),
          { headers: { link: `<${url}>; rel="${rel}"` } },
        );
      },
    });
    return { connector, requested };
  }

  it('follows next links through short and empty listings and stops on a full last page', async () => {
    const last = Array.from({ length: 100 }, (_, i) => `project-${i}`);
    const { connector, requested } = repoPages([['other'], [], last]);
    const page = await connector.backfill(ctxFor({ repos: ['PROJECT-99'] }), null);
    expect(requested).toEqual([1, 2, 3]);
    expect(page.nextCursor?.repos).toEqual(['acme/project-99']);
  });

  it('snapshots an overlapping repository only once regardless of case', async () => {
    const first = Array.from({ length: 99 }, (_, i) => `project-${i}`);
    const { connector } = repoPages([
      [...first, 'Widgets'],
      ['widgets', 'Widgets', 'empty'],
    ]);
    const ctx = ctxFor({ repos: ['widgets', 'empty'] });
    const page = await connector.backfill(ctx, null);
    expect(page.nextCursor?.repos).toEqual(['acme/empty', 'acme/Widgets']);
  });

  it('never sleeps to the rate-limit reset when somebody is waiting on it', async () => {
    // A queued backfill defers at the reserve, so a token below it is the
    // ordinary state when somebody lists a connection's targets.
    const { connector, sleeps } = harness({ remaining: 7 });
    const d = await connector.discover(ctxFor());
    expect(d.repos.map((r) => r.fullName)).toEqual(['acme/empty', 'acme/widgets']);
    expect(sleeps).toEqual([]);
  });

  it('verify reports the token owner', async () => {
    const { connector } = harness();
    const v = await connector.verify(ctxFor());
    expect(v.ok).toBe(true);
    expect(v.details.login).toBe('tester');
    const bad = await connector.verify(ctxFor({}, ''));
    expect(bad.ok).toBe(false);
    expect(bad.message).toMatch(/GITHUB_TOKEN/);
  });
});

describe('backfill', () => {
  it('walks members then every stream of every repo, resolving profiles in batches', async () => {
    const { connector, fake } = harness();
    const pages = await walk(connector, ctxFor());
    const fragments = pages.flatMap((p) => p.fragments);
    const activities = pages.flatMap((p) => p.activities);

    // Cursor walk: members first, then per-repo streams in order.
    expect(pages[0]?.cursor).toBeNull();
    expect(pages[1]?.cursor).toMatchObject({ repoIndex: 0, stream: 'stars', page: 1 });
    expect(pages[1]?.cursor?.repos).toEqual(['acme/empty', 'acme/widgets']);
    const streams = pages.map((p) => p.cursor?.stream ?? 'members');
    expect(streams.slice(0, 8)).toEqual([
      'members',
      'stars',
      'forks',
      'issues',
      'comments',
      'review_comments',
      'discussions',
      'commits',
    ]);
    // The empty repo's discussions (disabled) and commits (409) are skipped, not fatal.
    expect(pages.reduce((n, p) => n + (p.stats.skippedStreams ?? 0), 0)).toBe(2);

    // Membership is asserted only by the org-members endpoint. Outside stars,
    // discussions and other repository actors are not company members.
    expect(field(fragments, '1001', 'github_org')).toEqual(['acme']);
    expect(field(fragments, '1002', 'github_org')).toEqual(['acme']);
    expect(
      fragments
        .filter((f) => f.field === 'github_org')
        .map((f) => f.externalId)
        .sort(),
    ).toEqual(['1001', '1002']);
    expect(
      pages
        .slice(1)
        .flatMap((p) => p.fragments)
        .some((f) => f.field === 'github_org'),
    ).toBe(false);

    expect(field(fragments, '1001', 'name')).toContain('Alice Example');
    const email = byIdentity(fragments, '1001').find((f) => f.field === 'email');
    expect(email?.value).toBe('alice@acme.io');
    expect(email?.verified).toBe(true);
    expect(field(fragments, '1001', 'company')).toContain('acme');
    expect(field(fragments, '1001', 'location_city')).toContain('Leeds, UK');
    expect(field(fragments, '1001', 'xref')).toEqual(
      expect.arrayContaining(['twitter:alice_ex', 'linkedin:alice-example']),
    );
    expect(field(fragments, '1001', 'url')).toContain('https://alice.example');
    // GitHub's `createdAt` is the account birthday, not arrival in this
    // community. Omitting it lets `identityStart` fall back to first activity
    // and keeps account birthdays from triggering the mass-window guard.
    expect(fragments.filter((f) => f.field === 'joined_at')).toEqual([]);
    expect(field(fragments, '1001', 'avatar_url')).toContain(
      'https://avatars.githubusercontent.com/u/1001?v=4',
    );
    expect(field(fragments, '1001', 'profile_url')).toContain('https://github.com/alice');
    expect(field(fragments, '1001', 'commit_email')).toEqual(['alice@acme.io']);
    expect(field(fragments, '1002', 'commit_email')).toEqual([]);
    expect(field(fragments, '1002', 'xref')).toContain('github:bob');
    // Unresolved authors stay provisional even when the claimed login has a profile.
    expect(field(fragments, 'email:dan@unknown.dev', 'commit_email')).toEqual(['dan@unknown.dev']);
    expect(field(fragments, 'email:dan@unknown.dev', 'name')).toEqual(['Dan Unknown']);
    expect(field(fragments, 'noreply:1005+erin', 'xref_mention')).toContain('github:erin');
    expect(byIdentity(fragments, '1005')).toEqual([]);
    expect(byIdentity(fragments, 'login:erin')).toEqual([]);
    // Carol only exists in a discussion and has no GraphQL profile: base fragments only.
    expect(field(fragments, '1003', 'handle')).toEqual(['carol']);
    expect(field(fragments, '1003', 'name')).toEqual([]);
    expect(byIdentity(fragments, '49699333')).toEqual([]);
    expect(fragments.every((f) => f.source === 'github' && f.ingestRunId === 'run-1')).toBe(true);

    // Activity: one of each type, with the source's own timestamp and a deep link.
    const types = new Set(activities.map((a) => a.type));
    expect([...types].sort()).toEqual(
      ['comment', 'commit', 'discussion', 'fork', 'issue', 'pr', 'star'].sort(),
    );
    // Stars are keyed by numeric id, not login, so a rename does not re-emit them.
    const star = activities.find((a) => a.externalId === 'star:acme/widgets:1001');
    expect(star).toMatchObject({
      identityExternalId: '1001',
      occurredAt: '2026-01-05T10:00:00.000Z',
      ref: 'https://github.com/acme/widgets',
    });
    expect(activities.find((a) => a.externalId === 'pr:acme/widgets#2')?.identityExternalId).toBe(
      '1002',
    );
    expect(activities.some((a) => a.externalId === 'review_comment:acme/widgets:901')).toBe(true);
    expect(activities.some((a) => a.externalId === 'discussion_comment:acme/widgets:DC_1')).toBe(
      true,
    );
    expect(activities.find((a) => a.externalId === 'commit:ddd444')?.identityExternalId).toBe(
      'noreply:1005+erin',
    );
    expect(activities.find((a) => a.externalId === 'commit:ccc333')?.identityExternalId).toBe(
      'email:dan@unknown.dev',
    );
    expect(activities.some((a) => a.identityExternalId === '49699333')).toBe(false);
    // A bot's commit is dropped like its star, not keyed by its noreply address
    // (which core does not decode: `[bot]` is not a login character).
    expect(activities.some((a) => a.externalId === 'commit:fff666')).toBe(false);
    expect(fragments.filter((f) => f.externalId.includes('[bot]'))).toEqual([]);
    const known = new Set(fragments.map((f) => f.externalId));
    expect(activities.filter((a) => !known.has(a.identityExternalId))).toEqual([]);

    // Profile lookups happen once per login across the run.
    const lookups = fake.graphql.filter((g) => !g.query.includes('discussions('));
    const logins = lookups.flatMap((g) =>
      [...g.query.matchAll(/user\(login: "([^"]+)"\)/g)].map((m) => m[1]),
    );
    expect(new Set(logins).size).toBe(logins.length);
    expect(logins.sort()).toEqual(['alice', 'bob', 'carol']);
    expect(connector.profileCache.get('carol')).toBeNull();
  });

  it.each([
    { date: '2026-02-30T09:10:11Z', emails: [] },
    { date: undefined, emails: ['alice@acme.io'] },
  ])(
    'counts and skips a commit dated $date without losing the next commit',
    async ({ date, emails }) => {
      const fake = fakeGitHub();
      const connector = createGitHubConnector({
        fetch: async (input, init) => {
          const response = await fake.fetch(input, init);
          const url = new URL(
            typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
          );
          if (url.pathname !== '/repos/acme/widgets/commits') return response;
          const commits = (await response.json()) as {
            commit: { author: { date: string | undefined } };
          }[];
          if (commits[0]) commits[0].commit.author.date = date;
          return Response.json(commits, { headers: response.headers });
        },
      });
      const pages = await walk(connector, ctxFor());
      const ids = pages.flatMap((p) => p.activities.map((a) => a.externalId));
      expect(ids).not.toContain('commit:aaa111');
      expect(ids).toContain('commit:bbb222');
      expect(
        field(
          pages.flatMap((p) => p.fragments),
          '1001',
          'commit_email',
        ),
      ).toEqual(emails);
      expect(pages.some((p) => p.stats.skippedActivityDates === 1)).toBe(true);
    },
  );

  it('does not merge a commit into whoever holds the login now', async () => {
    const { connector } = harness();
    const fragments = (await walk(connector, ctxFor())).flatMap((p) => p.fragments);
    // `2006+frank@users.noreply` carries the id `frank` had at commit time. The
    // login has since been taken by databaseId 7777. Only the commit named it.
    expect(field(fragments, 'noreply:2006+frank', 'xref_mention')).toContain('github:frank');
    expect(field(fragments, 'noreply:2006+frank', 'name')).toEqual(['Frank Former']);
    expect(byIdentity(fragments, '7777')).toEqual([]);
    // Nothing of the current owner's profile leaks onto the old identity.
    expect(JSON.stringify(byIdentity(fragments, 'noreply:2006+frank'))).not.toContain(
      'frankie@new.example',
    );
  });

  it.each([0, 1])(
    'keeps the whole current page with a %i-profile cache',
    async (profileCacheSize) => {
      const fake = fakeGitHub();
      const connector = createGitHubConnector({ fetch: fake.fetch, profileCacheSize });
      const ctx = ctxFor();
      // On replay, Bob can be a cache hit when loading Alice evicts him.
      for (const expected of [2, 2 - profileCacheSize]) {
        const page = await connector.backfill(ctx, null);
        expect(page.stats.profileLookups).toBe(expected);
        expect(field(page.fragments, '1001', 'name')).toEqual(['Alice Example']);
        expect(field(page.fragments, '1001', 'email')).toEqual(['alice@acme.io']);
        expect(field(page.fragments, '1002', 'name')).toEqual(['Bob Builder']);
        expect(connector.profileCache.size).toBe(profileCacheSize);
      }
    },
  );

  it('does not apply a cached profile to the account that now holds its login', async () => {
    const { connector } = harness();
    // A previous run cached `alice` when the login belonged to account 9999,
    // who has since renamed; account 1001 holds it now.
    connector.profileCache.set('alice', {
      databaseId: 9999,
      login: 'alice',
      name: 'Former Alice',
      email: 'former@old.example',
      company: null,
      location: null,
      bio: null,
      websiteUrl: null,
      twitterUsername: null,
      avatarUrl: null,
      createdAt: null,
      socialAccounts: [],
    });
    const fragments = (await walk(connector, ctxFor())).flatMap((p) => p.fragments);
    expect(byIdentity(fragments, '9999')).toEqual([]);
    expect(JSON.stringify(fragments)).not.toContain('former@old.example');
    expect(field(fragments, '1001', 'handle')).toContain('alice');
    // The account that holds the login now has its own profile read, rather
    // than going without one for as long as the stale entry stays cached.
    expect(field(fragments, '1001', 'name')).toContain('Alice Example');
    expect(connector.profileCache.get('alice')?.databaseId).toBe(1001);
  });

  it('retains the historical key of an unattached managed user and records only a mention', () => {
    const email = '1005+erin_acme@users.noreply.github.com';
    const author = { name: 'Erin', email, date: '2026-01-07T10:00:00Z' };
    const unresolved = commitAuthorFragments(CTX, { ...author, user: null });
    const id = `email:${email}`;
    expect(unresolved?.externalId).toBe(id);
    expect(field(unresolved?.fragments ?? [], id, 'xref_mention')).toEqual(['github:erin_acme']);
    expect(field(unresolved?.fragments ?? [], id, 'commit_email')).toEqual([]);
    const attached = commitAuthorFragments(CTX, {
      ...author,
      user: { id: 1005, login: 'erin_acme' },
    });
    expect(field(attached?.fragments ?? [], '1005', 'xref')).toEqual(['github:erin_acme']);
  });

  it('does not mint a person from a GitHub App commit GitHub did not attach', () => {
    // The webhook path's lookup can return no author for an app's commit; its
    // own noreply address must not become an email-keyed member.
    expect(
      commitAuthorFragments(CTX, {
        user: null,
        name: 'dependabot[bot]',
        email: '49699333+dependabot[bot]@users.noreply.github.com',
        date: '2026-01-07T10:00:00Z',
      }),
    ).toBeNull();
  });

  it('does not put a login the author no longer holds on their identity', () => {
    // A noreply address carries the login its owner had *at commit time*.
    // GitHub resolves the commit by the numeric id, so after a rename the
    // resolved account and the address disagree — and the released login can
    // belong to somebody else now. `github:<stale login>` on this identity is
    // a reference to a stranger's profile, and core's deterministic rule reads
    // "X references what Y is" as the same person at 0.99. Only the account
    // the API returned can supply the owning login.
    const at = '2026-01-05T10:00:00Z';
    const renamed = commitAuthorFragments(CTX, {
      user: { id: 2006, login: 'frank-new' },
      name: 'Frank Former',
      email: '2006+frank@users.noreply.github.com',
      date: at,
    });
    expect(field(renamed?.fragments ?? [], '2006', 'xref')).toEqual([]);
    expect(field(renamed?.fragments ?? [], '2006', 'handle')).toEqual(['frank-new']);

    // When the address and the account agree, the reference is redundant with
    // the handle and profile URL, by construction.
    const same = commitAuthorFragments(CTX, {
      user: { id: 1002, login: 'bob' },
      name: 'Bob Builder',
      email: '1002+bob@users.noreply.github.com',
      date: at,
    });
    expect(field(same?.fragments ?? [], '1002', 'xref')).toEqual(['github:bob']);
    expect(field(same?.fragments ?? [], '1002', 'commit_email')).toEqual([]);
  });

  it('pages within a stream and resumes from a serialised cursor', async () => {
    const { connector } = harness();
    const ctx = ctxFor({ perPage: 2 });
    const first = await connector.backfill(ctx, null);
    assertTransientPrivacy(first);
    // Two members fill a page of two, so the members stream asks for page 2 first.
    expect(first.nextCursor).toMatchObject({ repoIndex: 0, stream: 'members', page: 2 });
    // acme/empty comes first alphabetically and has no stars; walk to widgets' stars.
    let cursor = first.nextCursor;
    let page = await connector.backfill(ctx, cursor);
    assertTransientPrivacy(page);
    while (cursor !== null && !(cursor.repoIndex === 1 && cursor.stream === 'stars')) {
      cursor = page.nextCursor;
      if (cursor === null) throw new Error('walk ended early');
      page = await connector.backfill(ctx, cursor);
    }
    // Three stargazers, two per page. Stars page over GraphQL, so the cursor
    // carries an opaque `after` string rather than a page number.
    expect(page.activities.map((a) => a.identityExternalId)).toEqual(['1001', '1002']);
    expect(page.nextCursor).toMatchObject({ repoIndex: 1, stream: 'stars', page: 'cursor:2' });
    const serialised = JSON.stringify(page.nextCursor);
    const resumed = await connector.backfill(ctx, GitHubCursor.parse(JSON.parse(serialised)));
    assertTransientPrivacy(resumed);
    // The bot on page 2 is dropped; the stream then advances to forks.
    expect(resumed.activities).toEqual([]);
    expect(resumed.nextCursor).toMatchObject({ repoIndex: 1, stream: 'forks', page: 1 });
  });

  it('a cursor past the last repo is done', async () => {
    const { connector } = harness();
    const page = await connector.backfill(ctxFor(), {
      perPage: 100,
      repoIndex: 2,
      stream: 'stars',
      page: 1,
      repos: ['acme/empty', 'acme/widgets'],
    });
    assertTransientPrivacy(page);
    expect(page.nextCursor).toBeNull();
    expect(page.fragments).toEqual([]);
  });
});

describe('partial failures', () => {
  /** Walk to the cursor a predicate picks out, so a test can drive one stream. */
  async function walkTo(
    connector: ReturnType<typeof createGitHubConnector>,
    ctx: ConnectorContext<GitHubConfig>,
    want: (c: GitHubCursor) => boolean,
  ): Promise<GitHubCursor> {
    let cursor: GitHubCursor | null = null;
    for (let guard = 0; guard < 100; guard += 1) {
      const page: Awaited<ReturnType<typeof connector.backfill>> = await connector.backfill(
        ctx,
        cursor,
      );
      assertTransientPrivacy(page);
      cursor = page.nextCursor;
      if (cursor === null) throw new Error('walk ended before the wanted cursor');
      if (want(cursor)) return cursor;
    }
    throw new Error('walk did not reach the wanted cursor');
  }

  it('treats GitHub refusing to page further as truncation, not failure', async () => {
    const { connector } = harness({ paginationLimited: '/repos/acme/widgets/forks' });
    const pages = await walk(connector, ctxFor());
    expect(pages.reduce((n, p) => n + (p.stats.truncatedStreams ?? 0), 0)).toBe(1);
    // The walk carried on into the next stream rather than ending the run.
    expect(pages.some((p) => p.cursor?.stream === 'issues')).toBe(true);
    expect(pages.at(-1)?.stats.truncatedStreams ?? 0).toBe(0);
  });

  it('skips a stream the repo cannot serve but fails on an error it cannot read', async () => {
    const notFound = harness({ stargazersError: 'not-found' });
    const stars = await walkTo(
      notFound.connector,
      ctxFor(),
      (c) => c.stream === 'stars' && c.repoIndex === 1,
    );
    const skipped = await notFound.connector.backfill(ctxFor(), stars);
    assertTransientPrivacy(skipped);
    expect(skipped.stats.skippedStreams).toBe(1);
    expect(skipped.nextCursor).toMatchObject({ stream: 'forks' });

    // A GraphQL error the connector cannot classify must not be read as
    // "no stargazers": that would drop the stream and never come back for it.
    const transient = harness({ stargazersError: 'transient' });
    await expect(transient.connector.backfill(ctxFor(), stars)).rejects.toThrow(
      /stargazers query returned no data/,
    );
  });

  it('fails the page rather than caching a whole GraphQL batch as missing', async () => {
    const client = {
      graphql: async () => ({
        data: null,
        errors: [{ message: 'Something went wrong while executing your query.' }],
      }),
    } as unknown as GitHubClient;
    await expect(fetchProfiles(client, ['alice'])).rejects.toThrow(/GraphQL lookup failed/);
  });

  it('stops when the context is aborted', async () => {
    const { connector } = harness();
    const controller = new AbortController();
    controller.abort();
    await expect(
      connector.backfill({ ...ctxFor(), signal: controller.signal }, null),
    ).rejects.toThrow();
  });
});

describe('the profile cache', () => {
  it('drops the least recently used so a 100k-star org stays bounded', () => {
    const cache = new ProfileCache(2);
    const p = (id: number): Profile => ({
      databaseId: id,
      login: `u${id}`,
      name: null,
      email: null,
      company: null,
      location: null,
      bio: null,
      websiteUrl: null,
      twitterUsername: null,
      avatarUrl: null,
      createdAt: null,
      socialAccounts: [],
    });
    cache.set('a', p(1));
    cache.set('b', p(2));
    cache.get('a'); // `a` is now the most recent, so `b` is the one to go.
    cache.set('c', p(3));
    expect(cache.size).toBe(2);
    expect(cache.has('b')).toBe(false);
    expect(cache.get('a')?.databaseId).toBe(1);
    expect(cache.get('c')?.databaseId).toBe(3);
    // A cached `null` ("this login is not a user") is remembered, not re-fetched.
    cache.set('d', null);
    expect(cache.has('d')).toBe(true);
    expect(cache.get('d')).toBeNull();
  });
});

describe('profiles', () => {
  it('batches 100 logins per GraphQL query', async () => {
    const logins = Array.from({ length: 150 }, (_, i) => `user${i}`);
    const queries: string[] = [];
    const client = {
      graphql: async (query: string) => {
        queries.push(query);
        const data: Record<string, unknown> = {};
        for (const m of query.matchAll(/(u\d+): user\(login: "([^"]+)"\)/g)) {
          data[m[1] as string] = { databaseId: 1, login: m[2], socialAccounts: { nodes: [] } };
        }
        return { data, errors: [] };
      },
    } as unknown as GitHubClient;
    const found = await fetchProfiles(client, logins);
    expect(found.size).toBe(150);
    expect(queries).toHaveLength(2);
    expect((queries[0]?.match(/user\(login:/g) ?? []).length).toBe(PROFILE_BATCH);
    expect((queries[1]?.match(/user\(login:/g) ?? []).length).toBe(50);
    expect(profileQuery(['a"b'])).toContain('user(login: "a\\"b")');
  });

  it('loses the email field, not the run, when the token lacks read:user', async () => {
    // `email` is the only field requiring `read:user`/`user:email`. Without
    // those scopes GitHub refuses the whole query with `INSUFFICIENT_SCOPES`,
    // so the batch must be retried without that field.
    const { connector, fake } = harness({ insufficientEmailScope: true });
    const pages = await walk(connector, ctxFor());
    const fragments = pages.flatMap((p) => p.fragments);

    expect(new Set(field(fragments, '1001', 'name'))).toEqual(new Set(['Alice Example']));
    expect(field(fragments, '1001', 'bio').length).toBeGreaterThan(0);
    // Commit emails come from REST and do not need the profile email scope.
    expect(field(fragments, '1001', 'email')).toEqual([]);
    expect(field(fragments, '1001', 'commit_email')).toEqual(['alice@acme.io']);

    // Probed once for the whole run, not once per batch: exactly one profile
    // query asked for `email`, and every later one did not.
    const profileQueries = fake.graphql.filter((g) => g.query.includes('user(login:'));
    expect(profileQueries.filter((g) => /\bemail\b/.test(g.query))).toHaveLength(1);
    expect(profileQueries.length).toBeGreaterThan(2);

    const warnings = [...new Set(pages.flatMap((p) => p.warnings ?? []))];
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/read:user/);
    expect(warnings[0]).toMatch(/continued without it/);
  });

  it('remembers the downgrade per run, and two runs do not clobber each other', () => {
    // A token that gains the scope must not be written off for the life of the
    // process, and a warning belongs to the run that raised it. The connector
    // is a module-level singleton and backfills are singletons *per
    // connection*, so a worker draining two connections shares this object:
    // interleaving must not lose either run's answer.
    const scope = new EmailScopeState();
    expect(scope.wantsEmail('run-1')).toBe(true);
    scope.downgrade('run-1', 'no email for you');
    expect(scope.wantsEmail('run-1')).toBe(false);
    expect(scope.warning('run-1')).toBe('no email for you');

    // A second run probes for itself.
    expect(scope.warning('run-2')).toBeNull();
    expect(scope.wantsEmail('run-2')).toBe(true);
    // Resetting the first run would make a scopeless token re-probe on every
    // batch and drop its warning.
    expect(scope.wantsEmail('run-1')).toBe(false);
    expect(scope.warning('run-1')).toBe('no email for you');

    scope.downgrade('run-2', 'nor you');
    expect(scope.warning('run-1')).toBe('no email for you');
    expect(scope.warning('run-2')).toBe('nor you');
  });

  it('keeps the tracked runs bounded, and an evicted run only re-probes', () => {
    const scope = new EmailScopeState();
    for (let i = 0; i < 40; i += 1) scope.downgrade(`run-${i}`, `reason ${i}`);
    // An evicted run re-probes, which is a cost and never a wrong answer.
    expect(scope.wantsEmail('run-0')).toBe(true);
    expect(scope.warning('run-0')).toBeNull();
    expect(scope.wantsEmail('run-39')).toBe(false);
    expect(scope.warning('run-39')).toBe('reason 39');
  });

  it('reads profiles again when the provider grant changes between runs', async () => {
    const options = { insufficientEmailScope: true };
    const { connector, fake } = harness(options);
    const profileQueries = (): number =>
      fake.graphql.filter((g) => g.query.includes('user(login:')).length;

    const first = (await walk(connector, ctxFor({}, 'ghp_test', 'run-1'))).flatMap(
      (p) => p.fragments,
    );
    expect(field(first, '1001', 'email')).toEqual([]);
    expect(connector.profileCache.size).toBeGreaterThan(0);

    // The operator grants the scope and runs again.
    options.insufficientEmailScope = false;
    const second = (await walk(connector, ctxFor({}, 'ghp_test', 'run-2'))).flatMap(
      (p) => p.fragments,
    );
    expect(new Set(field(second, '1001', 'email'))).toEqual(new Set(['alice@acme.io']));
    expect(
      byIdentity(second, '1001')
        .filter((f) => f.field === 'email')
        .every((f) => f.verified),
    ).toBe(true);

    // GitHub can remove a scope without changing the token string.
    options.insufficientEmailScope = true;
    const before = profileQueries();
    const third = (await walk(connector, ctxFor({}, 'ghp_test', 'run-3'))).flatMap(
      (p) => p.fragments,
    );
    expect(field(third, '1001', 'email')).toEqual([]);
    expect(profileQueries()).toBeGreaterThan(before);
  });

  it.each(['connection', 'token'])(
    'isolates cached profiles when the %s changes during a run',
    async (change) => {
      const options = { insufficientEmailScope: false };
      const { connector } = harness(options);
      const ctx = ctxFor();
      const first = await connector.backfill(ctx, null);
      expect(field(first.fragments, '1001', 'email')).toContain('alice@acme.io');
      options.insufficientEmailScope = true;
      const next =
        change === 'connection'
          ? { ...ctx, connectionId: 'another-connection' }
          : { ...ctx, credentials: { token: 'different-test-credential' } };
      const second = await connector.backfill(next, null);
      expect(field(second.fragments, '1001', 'email')).toEqual([]);
      expect(second.warnings?.some((w) => w.includes('read:user'))).toBe(true);
    },
  );

  it('omits an already cached email after GitHub reports a scope change on another page', async () => {
    const options = { insufficientEmailScope: false };
    const { connector } = harness(options);
    const ctx = ctxFor({ perPage: 1 });
    const first = await connector.backfill(ctx, null);
    expect(field(first.fragments, '1001', 'email')).toContain('alice@acme.io');
    options.insufficientEmailScope = true;
    const second = await connector.backfill(ctx, first.nextCursor);
    expect(second.warnings?.some((w) => w.includes('read:user'))).toBe(true);
    expect(field((await connector.backfill(ctx, null)).fragments, '1001', 'email')).toEqual([]);
  });

  it('reports a repeated GraphQL error once, with its count', () => {
    // GitHub sends the scope refusal once per alias; without deduplication, a
    // 100-login batch would repeat the same sentence a hundred times.
    const errors = Array.from({ length: 10 }, () => ({ message: 'nope' }));
    expect(new GraphqlLookupError([...errors, { message: 'and also' }]).message).toBe(
      'GitHub GraphQL lookup failed: nope (×10); and also',
    );
  });
});

/**
 * The backfill's client: `discover` itself is interactive (somebody is waiting
 * on `list_discovered_targets`), so the client's own waiting is driven here.
 */
function backfillClient(options: FakeOptions & { now?: () => number } = {}) {
  const fake = fakeGitHub(options);
  const sleeps: number[] = [];
  const client = new Client({
    token: 'ghp_test',
    fetch: fake.fetch,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
  const repos = () =>
    client.request<unknown[]>('GET /orgs/{org}/repos', { org: 'acme', per_page: 100 });
  return { fake, sleeps, repos };
}

describe('rate limits', () => {
  it('sleeps until reset when the remaining budget is under the floor', async () => {
    const nowMs = 1_760_000_000_000;
    const reset = Math.floor(nowMs / 1000) + 30;
    const { repos, sleeps } = backfillClient({ remaining: 10, reset, now: () => nowMs });
    await repos();
    expect(sleeps).toEqual([31_000]);
  });

  it('does not sleep with budget to spare', async () => {
    const { connector, sleeps } = harness({ remaining: 4000 });
    await connector.discover(ctxFor());
    expect(sleeps).toEqual([]);
  });

  it('retries a secondary rate limit after retry-after', async () => {
    const { repos, sleeps, fake } = backfillClient({ secondaryLimitOnce: '/orgs/acme/repos' });
    expect((await repos()).status).toBe(200);
    expect(sleeps).toEqual([2000]);
    expect(fake.calls.filter((c) => c.startsWith('GET /orgs/acme/repos'))).toHaveLength(2);
  });

  it('retries a GraphQL RATE_LIMITED error, which arrives as HTTP 200', async () => {
    const nowMs = 1_760_000_000_000;
    const reset = Math.floor(nowMs / 1000) + 45;
    const { connector, sleeps, fake } = harness({
      graphqlRateLimitOnce: true,
      reset,
      now: () => nowMs,
    });
    // The first profile batch is rate limited; the retry is what returns data.
    const pages = await walk(connector, ctxFor());
    expect(sleeps).toEqual([46_000]);
    expect(pages.flatMap((p) => p.fragments).some((f) => f.field === 'name')).toBe(true);
    expect(fake.graphql.filter((g) => g.query.includes('user(login:'))).not.toHaveLength(0);
  });
});

/**
 * Omitting the account birthday must leave `identityStart` using first
 * activity. Exercise the whole path: profile, fragments, observations on an
 * identity, then `identityStart`.
 */
describe('an account birthday is not a join date', () => {
  const BIRTHDAY = '2013-02-14T09:00:00Z';
  const profile: Profile = {
    databaseId: 1001,
    login: 'alice',
    name: 'Alice Example',
    email: 'alice@example.com',
    company: '@acme',
    location: 'Bristol',
    bio: 'builder',
    websiteUrl: 'https://alice.example',
    twitterUsername: 'alice_ex',
    avatarUrl: 'https://avatars.githubusercontent.com/u/1001?v=4',
    createdAt: BIRTHDAY,
    socialAccounts: [],
  };
  const ctx = { connectionId: 'conn-1', ingestRunId: 'run-1', now: () => NOW };

  it('emits no joined_at, and nothing else carrying the creation date', () => {
    const fragments = profileFragments(ctx, profile);
    expect(fragments.filter((f) => f.field === 'joined_at')).toEqual([]);
    expect(fragments.filter((f) => f.value === BIRTHDAY)).toEqual([]);
    // Omitting the birthday must not suppress the rest of the profile.
    expect(fragments.map((f) => f.field)).toContain('name');
  });

  it('leaves identityStart to fall back to the first activity', () => {
    const identity: Identity = {
      id: 'i-1',
      connectionId: 'conn-1',
      sourceKind: 'github',
      externalId: '1001',
      observations: profileFragments(ctx, profile).map((f) => ({
        identityId: 'i-1',
        field: f.field,
        value: f.value,
        valueNorm: f.value.toLowerCase(),
        verified: f.verified,
        observedAt: f.observedAt,
        ingestRunId: f.ingestRunId,
      })),
    };
    const firstActivity = Date.parse('2026-01-20T10:00:00Z');
    expect(identityStart(identity, { first: firstActivity, weeks: [], topics: [] })).toBe(
      firstActivity,
    );
    // Without activity, the account birthday must not stand in for a join date.
    expect(identityStart(identity, undefined)).toBeUndefined();
  });
});

describe('membership evidence readiness', () => {
  it('certifies only a complete new members walk and preserves unrelated durable state', async () => {
    const { connector } = harness();
    const ctx = {
      ...ctxFor({ perPage: 1 }),
      pieceStore: { unrelated: 'keep' } as Record<string, unknown>,
    };
    // A stored cursor cannot certify pages fetched without membership evidence.
    let page = await connector.backfill(ctx, {
      repoIndex: 0,
      stream: 'members',
      page: 2,
      repos: [],
    });
    expect(field(page.fragments, '1001', 'github_org')).toEqual(['acme']);
    expect(page.pieceStore?.['github:membershipEvidenceOrg']).toBeUndefined();
    expect(page.nextCursor).toMatchObject({ stream: 'members', page: 2 });
    ctx.pieceStore = page.pieceStore ?? {};
    page = await connector.backfill(ctx, page.nextCursor);
    expect(page.pieceStore?.['github:membershipEvidenceOrg']).toBeUndefined();
    ctx.pieceStore = page.pieceStore ?? {};
    page = await connector.backfill(ctx, page.nextCursor);
    expect(page.nextCursor).toBeNull();
    expect(page.pieceStore).toEqual({ unrelated: 'keep', 'github:membershipEvidenceOrg': 'acme' });
  });

  it.each([404, 422])('does not certify a skipped/truncated members walk (%s)', async (status) => {
    const fake = fakeGitHub();
    const connector = createGitHubConnector({
      fetch: async (input, init) => {
        if (String(input).includes('/members'))
          return new Response(
            JSON.stringify({ message: status === 422 ? 'pagination is limited' : 'Not Found' }),
            { status },
          );
        return fake.fetch(input, init);
      },
    });
    const page = await connector.backfill({ ...ctxFor(), pieceStore: {} }, null);
    expect(page.pieceStore?.['github:membershipEvidenceOrg']).toBeUndefined();
    expect((page.stats.skippedStreams ?? 0) + (page.stats.truncatedStreams ?? 0)).toBe(1);
  });
});

it.each([401, 403, 404])(
  'reports GitHub HTTP %i without the provider message or signed URL',
  async (status) => {
    const connector = createGitHubConnector({
      fetch: async () =>
        Response.json(
          {
            message: 'private-echo',
            documentation_url: 'https://example.test/?secret=private-echo',
          },
          { status },
        ),
    });
    const result = await connector.verify(ctxFor());
    expect(result.ok).toBe(false);
    expect(result.message).toContain(String(status));
    expect(JSON.stringify(result)).not.toContain('private-echo');
  },
);
