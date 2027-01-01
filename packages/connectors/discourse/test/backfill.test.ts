/**
 * The Discourse connector against recorded fixtures: the verified-email
 * decision, the linked-login cross-references (the reason this connector earns
 * its keep), stream order and cursor resumption, the rate-limit shapes, and
 * every degradation that must not fail a run.
 *
 * No network and no clock: `fakeDiscourse` serves the fixtures and every sleep
 * is recorded rather than taken.
 */
import type { ActivityEvent, ConnectorContext, IdentityFragment } from '@ocmgr/core';
import { describe, expect, it } from 'vitest';
import { assertTransientPrivacy } from '../../../core/test/transient-activity.js';
import {
  ADMIN_PAGE_SIZE,
  createDiscourseConnector,
  type DiscourseAdminUser,
  DiscourseConfig,
  DiscourseCursor,
  type DiscourseDiscovery,
  emailVerification,
  flattenCategories,
  REQUEST_INTERVAL_MS,
} from '../src/index.js';
import { BASE_URL, type FakeOptions, fakeDiscourse } from './fake-discourse.js';

const NOW = '2026-09-08T12:00:00.000Z';
const NOW_MS = Date.parse(NOW);

const CREDENTIALS = { apiKey: 'k-test', apiUsername: 'system' };

function ctxFor(
  config: Partial<DiscourseConfig> = {},
  credentials: Record<string, string> = CREDENTIALS,
  ingestRunId = 'run-1',
): ConnectorContext<DiscourseConfig> {
  return {
    connectionId: 'conn-discourse',
    ingestRunId,
    // Pacing is exercised on its own below; elsewhere it only adds noise.
    config: DiscourseConfig.parse({ baseUrl: BASE_URL, pacing: 0, ...config }),
    credentials,
    now: () => NOW,
  };
}

function harness(options: FakeOptions & { now?: () => number } = {}) {
  const fake = fakeDiscourse(options);
  const sleeps: number[] = [];
  const connector = createDiscourseConnector({
    fetch: fake.fetch,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    now: options.now ?? (() => NOW_MS),
  });
  return { fake, sleeps, connector };
}

interface Page {
  cursor: DiscourseCursor | null;
  fragments: IdentityFragment[];
  activities: ActivityEvent[];
  stats: Record<string, number>;
  warnings: string[] | undefined;
}

/** Walk the backfill to completion, round-tripping each cursor through JSON. */
async function walk(
  connector: ReturnType<typeof createDiscourseConnector>,
  ctx: ConnectorContext<DiscourseConfig>,
  max = 60,
): Promise<Page[]> {
  const pages: Page[] = [];
  let cursor: DiscourseCursor | null = null;
  for (let i = 0; i < max; i += 1) {
    const before = cursor;
    const page = await connector.backfill(ctx, cursor);
    assertTransientPrivacy(page);
    pages.push({
      cursor: before,
      fragments: page.fragments,
      activities: page.activities,
      stats: page.stats,
      warnings: page.warnings,
    });
    if (page.nextCursor === null) return pages;
    cursor = DiscourseCursor.parse(JSON.parse(JSON.stringify(page.nextCursor)));
  }
  throw new Error('backfill did not finish');
}

const flat = <T>(pages: Page[], key: 'fragments' | 'activities'): T[] =>
  pages.flatMap((p) => p[key] as unknown as T[]);

const total = (pages: Page[], key: string): number =>
  pages.reduce((sum, p) => sum + (p.stats[key] ?? 0), 0);

const values = (fragments: IdentityFragment[], externalId: string, field: string): string[] =>
  fragments.filter((f) => f.externalId === externalId && f.field === field).map((f) => f.value);

it.each(['category', 'topic', 'post', 'badge', 'badge grant'] as const)(
  'retains the %s checkpoint on malformed success responses and accepts a real empty list',
  async (kind) => {
    const categories = [{ id: 1, slug: 'first', name: 'First' }];
    const cursor =
      kind === 'category'
        ? null
        : DiscourseCursor.parse({
            stream: kind === 'topic' ? 'topics' : kind === 'post' ? 'posts' : 'badges',
            categories,
            page: 2,
            before: 123,
          });
    const snapshot = structuredClone(cursor);
    const envelope = (rows: unknown[]) => {
      if (kind === 'category') return { category_list: { categories: rows } };
      if (kind === 'topic') return { topic_list: { topics: rows } };
      if (kind === 'badge') return { badges: rows };
      if (kind === 'badge grant') return { user_badge_info: { user_badges: rows } };
      return { latest_posts: rows };
    };
    let payload: unknown = { errors: ['unavailable'] };
    const connector = createDiscourseConnector({
      fetch: async (input) =>
        Response.json(
          kind === 'topic' && new URL(String(input)).pathname === '/categories.json'
            ? { category_list: { categories } }
            : kind === 'badge grant' && new URL(String(input)).pathname === '/badges.json'
              ? { badges: [{ id: 5, name: 'Welcome' }] }
              : new URL(String(input)).pathname.startsWith('/admin/users/')
                ? []
                : payload,
        ),
    });
    const ctx = ctxFor({
      profiles: false,
      linkedAccounts: false,
      badges: kind.startsWith('badge'),
    });
    await expect(connector.backfill(ctx, cursor)).rejects.toThrow(`invalid ${kind} list`);
    payload = envelope([{}]);
    await expect(connector.backfill(ctx, cursor)).rejects.toThrow(`invalid ${kind} list`);
    expect(cursor).toEqual(snapshot);
    payload = envelope([]);
    const page = await connector.backfill(ctx, cursor);
    if (kind === 'post' || kind.startsWith('badge')) {
      expect(page.nextCursor).toBeNull();
      expect(page.pieceStore?.['discourse:lastCompletedAt']).toBe(NOW);
    } else expect(page.nextCursor?.stream).toBe('posts');
  },
);

// ---------------------------------------------------------------------------

describe('emailVerification', () => {
  const user = (extra: Partial<DiscourseAdminUser> = {}): DiscourseAdminUser =>
    ({ id: 12, username: 'ada', email: 'ada@example.com', active: true, ...extra }) as never;

  it('trusts an activated account: Discourse only sets `active` once the address was proved', () => {
    expect(emailVerification(user())).toEqual({ verified: true, reason: 'activated' });
  });

  it('refuses an account that was never activated', () => {
    expect(emailVerification(user({ active: false }))).toEqual({
      verified: false,
      reason: 'not_activated',
    });
  });

  /**
   * `active: false` and no `active` at all are both unverified and are not the
   * same fact. The first is "the confirmation mail went out and nobody clicked
   * it"; the second is "this payload does not say", which is the shape a
   * `WebHookUserSerializer` delivery can arrive in. The run log distinguishes
   * them so it does not report a failed confirmation that never happened.
   */
  it('separates "never activated" from "this payload does not say"', () => {
    const { active: _absent, ...noFlag } = user();
    expect(emailVerification(noFlag as DiscourseAdminUser)).toEqual({
      verified: false,
      reason: 'unknown_activation',
    });
  });

  /**
   * The question is about the secondary address the caller is holding, not
   * about `user.email` — so it answers before the primary is read, and an
   * account with no primary at all still gets `secondary` rather than a
   * `no_email` verdict about an address that was never the subject.
   */
  it('refuses a secondary address on an account that has no primary', () => {
    expect(emailVerification(user({ email: null }), { secondary: true })).toEqual({
      verified: false,
      reason: 'secondary',
    });
  });

  it('refuses a staged user even when Discourse marked it active', () => {
    // A staged row is an address Discourse harvested from a mail header. It is
    // frequently active, which is why this test comes before the `active` one.
    expect(emailVerification(user({ staged: true, active: true }))).toEqual({
      verified: false,
      reason: 'staged',
    });
  });

  it('never verifies a role mailbox, however active the account', () => {
    expect(emailVerification(user({ email: 'support@example.com' }))).toEqual({
      verified: false,
      reason: 'role_mailbox',
    });
  });

  it('never verifies a bot', () => {
    expect(emailVerification(user({ id: -1 }))).toEqual({
      verified: false,
      reason: 'not_a_person',
    });
  });

  it('never verifies a secondary address', () => {
    expect(emailVerification(user(), { secondary: true })).toEqual({
      verified: false,
      reason: 'secondary',
    });
  });

  it('says nothing about an account with no address', () => {
    expect(emailVerification(user({ email: null }))).toEqual({
      verified: false,
      reason: 'no_email',
    });
  });
});

describe('discover', () => {
  it('reports the site title and flattens subcategories into the list', async () => {
    const { connector } = harness();
    const found = (await connector.discover(ctxFor())) as DiscourseDiscovery;
    expect(found.site.title).toBe('Example Forum');
    expect(found.site.baseUrl).toBe(BASE_URL);
    expect(found.categories.map((c) => c.slug)).toEqual([
      'announcements',
      'releases',
      'support',
      'staff',
    ]);
    // A subcategory carries its parent, which is what lets a caller render the
    // tree from the flat list.
    expect(found.categories.find((c) => c.slug === 'releases')?.parentId).toBe(4);
    expect(found.userFields).toEqual({ '1': 'GitHub username', '2': 'Pronouns' });
  });

  it('honours a category filter', async () => {
    const { connector } = harness();
    const found = (await connector.discover(
      ctxFor({ categories: ['support', '7'] }),
    )) as DiscourseDiscovery;
    expect(found.categories).toHaveLength(4);
    expect(found.selected).toBe(2);
  });

  it('flattenCategories tolerates a payload with no subcategory lists', () => {
    expect(flattenCategories([{ id: 1, slug: 'a', name: 'A' }])).toEqual([
      { id: 1, slug: 'a', name: 'A', parentId: null },
    ]);
    expect(flattenCategories(undefined)).toEqual([]);
  });
});

describe('verify', () => {
  it('reports the account the key acts as, and that the admin API is available', async () => {
    const { connector, fake } = harness();
    const result = await connector.verify(ctxFor());
    expect(result.ok).toBe(true);
    expect(result.details).toMatchObject({
      username: 'system',
      admin: true,
      adminApi: true,
      emailAccess: true,
      emailSeenOnProbe: true,
    });
    // Header auth, never `?api_key=`: the key must not reach an access log.
    expect(fake.auth).toEqual({ key: 'k-test', username: 'system' });
    expect(fake.urls.every((u) => !u.includes('api_key'))).toBe(true);
  });

  it('reports a key that is not an admin key, without failing', async () => {
    const { connector } = harness({ noAdmin: true });
    const result = await connector.verify(ctxFor());
    // A forum is still worth ingesting without the member list — topics and
    // posts produce identities — so this is a shout, not a failure.
    expect(result.ok).toBe(true);
    expect(result.details).toMatchObject({ adminApi: false, emailAccess: null });
    expect(result.message).toContain('not an "All users" key');
  });

  it('reports a key that can list users but not read their addresses', async () => {
    const { connector } = harness({ noEmails: true });
    const result = await connector.verify(ctxFor());
    expect(result.details).toMatchObject({ adminApi: true, emailAccess: false });
    expect(result.message).toContain('without email addresses');
  });

  it("does not mistake the key's own address for email access", async () => {
    // `include_email?` hands a staff member their own address whether or not
    // `show_emails` was honoured, and Discourse discloses a *staged* user's
    // address unconditionally. A probe that counted either would report full
    // access from a key that has none.
    const { connector } = harness({
      noEmails: true,
      currentUser: { id: 12, username: 'ada', admin: true },
    });
    const result = await connector.verify(ctxFor());
    expect(result.details.emailSeenOnProbe).toBe(false);
    expect(result.details.emailAccess).toBe(false);
  });

  it('fails when the key is refused outright', async () => {
    const { connector } = harness({ forbid: ['/session/current.json'] });
    const result = await connector.verify(ctxFor());
    expect(result.ok).toBe(false);
    expect(result.message).toContain('Discourse refused');
  });
});

describe('backfill', () => {
  it('walks users, then topics per category, then posts, then badges', async () => {
    const { connector, fake } = harness();
    const pages = await walk(connector, ctxFor());
    expect(pages.map((p) => p.cursor?.stream ?? 'users')).toEqual([
      'users',
      'topics',
      'topics',
      'topics',
      'topics',
      'topics',
      'posts',
      'badges',
      'badges',
    ]);
    // The admin list is asked for on an immutable column, ascending. The
    // default order is `last_seen_at DESC`, which reshuffles while the walk
    // runs and would make a multi-page walk skip and repeat members.
    const listCall = fake.urls.find((u) => u.includes('/admin/users/list/'));
    expect(listCall).toContain('order=created');
    expect(listCall).toContain('asc=true');
    expect(listCall).toContain('show_emails=true');
  });

  it('emits the member list with the right verification verdicts', async () => {
    const { connector } = harness();
    const pages = await walk(connector, ctxFor());
    const fragments = flat<IdentityFragment>(pages, 'fragments');

    const ada = fragments.filter((f) => f.externalId === '12');
    expect(ada.find((f) => f.field === 'email' && f.value === 'ada@example.com')?.verified).toBe(
      true,
    );
    // A secondary address is emitted, and is never verified: the payload is a
    // flat list of strings with no per-address status.
    expect(
      ada.find((f) => f.field === 'email' && f.value === 'ada.lovelace@work.example')?.verified,
    ).toBe(false);
    expect(values(fragments, '12', 'handle')).toContain('ada');
    expect(values(fragments, '12', 'profile_url')).toContain(`${BASE_URL}/u/ada`);
    expect(values(fragments, '12', 'joined_at')).toEqual(['2024-02-03T10:15:00.000Z']);

    // Never activated: the confirmation mail went out and nobody clicked it.
    expect(fragments.find((f) => f.externalId === '13' && f.field === 'email')?.verified).toBe(
      false,
    );
    // A role mailbox is shared, so it may never carry a deterministic link.
    expect(fragments.find((f) => f.externalId === '14' && f.field === 'email')?.verified).toBe(
      false,
    );

    // Bots are not members: Discourse settles it with the sign of the id.
    expect(fragments.some((f) => f.externalId === '-1')).toBe(false);
    // Staged users are off by default.
    expect(fragments.some((f) => f.externalId === '15')).toBe(false);

    // Ada and the suspended member: being suspended says nothing about whether
    // the address is theirs, so it does not touch the verdict.
    expect(total(pages, 'verifiedEmails')).toBe(2);
    // `support@` and the forum's own `system@`: both function addresses, and
    // core's role-mailbox list knows them.
    expect(total(pages, 'roleMailboxes')).toBe(2);
    expect(total(pages, 'notActivated')).toBe(1);
  });

  it('keeps staged users when asked, and still refuses to verify them', async () => {
    const { connector } = harness();
    const pages = await walk(connector, ctxFor({ includeStaged: true }));
    const fragments = flat<IdentityFragment>(pages, 'fragments');
    const staged = fragments.find((f) => f.externalId === '15' && f.field === 'email');
    expect(staged?.value).toBe('someone@partner.example');
    expect(staged?.verified).toBe(false);
  });

  it('drops suspended members when asked, and records the suspension otherwise', async () => {
    const { connector } = harness();
    const kept = await walk(connector, ctxFor());
    const suspension = flat<ActivityEvent>(kept, 'activities').find((a) => a.type === 'suspended');
    expect(suspension).toMatchObject({
      externalId: 'suspended:16:2026-01-15T00:00:00.000Z',
      identityExternalId: '16',
      occurredAt: '2026-01-15T00:00:00.000Z',
    });

    const dropped = await walk(
      connector,
      ctxFor({ includeSuspended: false }, CREDENTIALS, 'run-2'),
    );
    expect(flat<IdentityFragment>(dropped, 'fragments').some((f) => f.externalId === '16')).toBe(
      false,
    );
  });

  it('reads the profile slots as self-claims and the linked logins as cross-references', async () => {
    const { connector } = harness();
    const pages = await walk(connector, ctxFor());
    const fragments = flat<IdentityFragment>(pages, 'fragments');
    const adaXrefs = values(fragments, '12', 'xref');

    // The website slot is a URL the member typed about themselves.
    expect(adaXrefs).toContain('github:adalovelace');
    // A custom user field labelled "GitHub username" holds a bare handle; the
    // label comes from /site.json, because the payload keys fields by id.
    expect(adaXrefs).toContain('github:torvalds');
    // Links in the bio are self-claims too — the member wrote the bio.
    expect(adaXrefs).toContain('twitter:ada_l');
    expect(values(fragments, '12', 'url')).toContain('https://ada.example.org/notes');
    expect(values(fragments, '12', 'location_city')).toContain('London, United Kingdom');

    // `external_ids` — the gold. GitHub's provider uid *is* the numeric GitHub
    // user id our GitHub connector keys identities on, so it goes in the
    // `github-id:` namespace and links deterministically; every other provider is
    // scoped under `sso-v2:` so a numeric id never pretends to be a handle.
    expect(adaXrefs).toContain('github-id:9876543');
    expect(adaXrefs).toContain('sso-v2:google_oauth2:104857382910473829105');

    // `associated_accounts`, when a forum sends it, carries the login rather
    // than the uid — and an email-shaped description is an address, unverified.
    const graceXrefs = values(fragments, '13', 'xref');
    expect(graceXrefs).toContain('github:gracehopper');
    const graceEmails = fragments.filter((f) => f.externalId === '13' && f.field === 'email');
    expect(graceEmails.find((f) => f.value === 'grace.hopper@gmail.com')?.verified).toBe(false);
    // Discourse Connect: the customer's own IdP id, so their internal user id
    // can bridge the forum to anything else that carries it.
    // Scoped to the forum's own host: this connection declares no `idp`, so the
    // customer's internal account number is comparable inside this forum and
    // nowhere else.
    expect(graceXrefs).toContain('sso-v2:discourse_connect@forum.example.com:EMP-4471');
    expect(graceEmails.find((f) => f.value === 'g.hopper@corp.example')?.verified).toBe(false);
  });

  it('skips the per-member calls when they are turned off', async () => {
    const { connector, fake } = harness();
    const pages = await walk(connector, ctxFor({ profiles: false, linkedAccounts: false }));
    expect(fake.calls.some((c) => c.startsWith('/u/'))).toBe(false);
    expect(fake.calls.some((c) => /^\/admin\/users\/\d+\.json$/.test(c))).toBe(false);
    // The member list itself is untouched by the switch.
    expect(total(pages, 'users')).toBe(5);
  });

  it('attributes a topic to its author, not to whoever posted last', async () => {
    const { connector } = harness();
    const pages = await walk(connector, ctxFor());
    const topics = flat<ActivityEvent>(pages, 'activities').filter(
      (a) => a.type === 'topic_created',
    );
    const welcome = topics.find((a) => a.externalId === 'topic:101');
    expect(welcome).toMatchObject({
      identityExternalId: '12',
      occurredAt: '2024-02-04T09:00:00.000Z',
      ref: `${BASE_URL}/t/welcome-to-the-forum/101`,
    });
    expect(welcome?.payload).toMatchObject({
      category_id: 4,
      category: 'announcements',
      category_name: 'Announcements',
    });
    // A topic with no posters at all is counted, not invented.
    expect(total(pages, 'unattributedTopics')).toBe(1);
  });

  it('imports topic-list user_id authors when the post stream is disabled', async () => {
    // Hosted Discourse sends posters[].user_id, with user details outside the
    // topic. A post walk must not mask a topic stream that cannot read it.
    const { connector } = harness();
    const pages = await walk(connector, ctxFor({ posts: false }));
    const topics = flat<ActivityEvent>(pages, 'activities').filter(
      (a) => a.externalId === 'topic:101',
    );
    expect(topics).toHaveLength(1);
    expect(topics[0]).toMatchObject({ type: 'topic_created', identityExternalId: '12' });
  });

  it('pages a category on `more_topics_url`, not on the number of topics', async () => {
    const { connector, fake } = harness();
    await walk(connector, ctxFor());
    const announcements = fake.urls.filter((u) => u.includes('/c/announcements/'));
    expect(announcements).toHaveLength(2);
    expect(announcements[1]).toContain('page=1');
  });

  it('gives a topic its first post the same external id, so the streams overlap for free', async () => {
    const { connector } = harness();
    const pages = await walk(connector, ctxFor());
    const activities = flat<ActivityEvent>(pages, 'activities');
    // `/posts.json` sees post_number 1 of topic 101 and emits `topic:101`,
    // which the topic walk emitted too. Ingest keys activity on
    // (connection, external_id), so the event is stored once.
    const forTopic101 = activities.filter((a) => a.externalId === 'topic:101');
    expect(forTopic101).toHaveLength(2);
    expect(new Set(forTopic101.map((a) => a.type))).toEqual(new Set(['topic_created']));
    expect(new Set(forTopic101.map((a) => a.identityExternalId))).toEqual(new Set(['12']));
    // A reply is its own event.
    expect(activities.find((a) => a.externalId === 'post:9006')).toMatchObject({
      type: 'post_created',
      identityExternalId: '13',
      ref: `${BASE_URL}/t/welcome-to-the-forum/101/2`,
      payload: { category_id: 4, category: 'announcements', category_name: 'Announcements' },
    });
  });

  it('never stores post text, and reads the references in it as mentions', async () => {
    const { connector } = harness();
    const pages = await walk(connector, ctxFor());
    const activities = flat<ActivityEvent>(pages, 'activities');
    const reply = activities.find((a) => a.externalId === 'post:9010');
    expect(reply?.payload.text).toBeUndefined();

    // Grace linked a repository. Keep the content reference intact.
    const fragments = flat<IdentityFragment>(pages, 'fragments');
    expect(values(fragments, '13', 'xref_mention')).toContain('site:github.com/adalovelace/notes');
    expect(values(fragments, '13', 'xref_mention')).not.toContain('github:adalovelace');
    expect(values(fragments, '13', 'xref')).not.toContain('github:adalovelace');
  });

  it('carries transient words even when the legacy flag is on', async () => {
    const { connector } = harness();
    const pages = await walk(connector, ctxFor({ storeText: true }));
    const reply = flat<ActivityEvent>(pages, 'activities').find(
      (a) => a.externalId === 'post:9010',
    );
    expect(reply?.payload.text).toBeUndefined();
    expect(reply?.body).toContain('Try the link in the email');
  });

  it('skips the small actions Discourse writes into a topic', async () => {
    const { connector } = harness();
    const pages = await walk(connector, ctxFor());
    // post 9007 is `post_type: 3` — "closed this topic" — and is not community
    // activity, nor is the system account a member.
    expect(flat<ActivityEvent>(pages, 'activities').some((a) => a.externalId === 'post:9007')).toBe(
      false,
    );
    expect(total(pages, 'skippedPosts')).toBe(1);
  });

  it('reads who was granted each badge the forum lists', async () => {
    const { connector, fake } = harness();
    const pages = await walk(connector, ctxFor({ topics: false, posts: false }));
    const granted = flat<ActivityEvent>(pages, 'activities').filter(
      (a) => a.type === 'badge_granted',
    );
    // In badge order; the bot's grant is nobody's, and an ungranted badge costs no request.
    expect(granted.map((a) => [a.externalId, a.identityExternalId, a.payload])).toEqual([
      ['badge:21', '12', { badge_id: 3, title: 'Regular' }],
      ['badge:33', '13', { badge_id: 5, title: 'Welcome' }],
      ['badge:31', '12', { badge_id: 5, title: 'Welcome' }],
    ]);
    expect(granted[0]).toMatchObject({
      occurredAt: '2024-03-01T10:00:00.000Z',
      ref: `${BASE_URL}/badges/3/regular`,
    });
    expect(fake.calls.filter((path) => path === '/user_badges.json')).toHaveLength(2);
    expect(total(pages, 'badges')).toBe(3);
  });

  it('pages a badge by offset and names holders to a key that cannot list members', async () => {
    const { connector, fake } = harness({ padGrantsTo: 130, noAdmin: true });
    const pages = await walk(connector, ctxFor({ topics: false, posts: false }));
    expect(fake.urls.filter((u) => u.includes('badge_id=5')).map((u) => new URL(u).search)).toEqual(
      ['?badge_id=5&offset=0', '?badge_id=5&offset=96'],
    );
    const ids = flat<ActivityEvent>(pages, 'activities').map((a) => a.externalId);
    expect(new Set(ids).size).toBe(129);
    expect(values(flat<IdentityFragment>(pages, 'fragments'), '12', 'handle')).toContain('ada');
  });

  it('reads the badge list once per walk across queued runs', async () => {
    const { connector, fake } = harness();
    const first = DiscourseCursor.parse({ stream: 'badges', categories: [] });
    const page = await connector.backfill(ctxFor(), first);
    expect(page.nextCursor).toMatchObject({ badge: 5 });
    await connector.backfill(ctxFor({}, CREDENTIALS, 'run-2'), page.nextCursor);
    expect(fake.calls.filter((path) => path === '/badges.json')).toHaveLength(1);
    await connector.backfill(ctxFor({}, CREDENTIALS, 'run-3'), first);
    expect(fake.calls.filter((path) => path === '/badges.json')).toHaveLength(2);
  });

  it.each([false, true])(
    'skips a deleted badge and finishes even if all badges are off (%s)',
    async (off) => {
      const fake = fakeDiscourse();
      const connector = createDiscourseConnector({
        fetch: (input, init) => {
          const id = new URL(String(input)).searchParams.get('badge_id');
          if (id === '3' || (off && id === '5'))
            return Promise.resolve(new Response(null, { status: 404 }));
          return fake.fetch(input, init);
        },
      });
      const first = DiscourseCursor.parse({ stream: 'badges', categories: [] });
      const page = await connector.backfill(ctxFor(), first);
      expect(page.nextCursor).toMatchObject({ badge: 5, page: 0 });
      const last = await connector.backfill(ctxFor(), page.nextCursor);
      expect(last.activities.map((a) => a.externalId)).toEqual(off ? [] : ['badge:33', 'badge:31']);
      expect(last.nextCursor).toBeNull();
    },
  );

  it('resumes badges at the next one when the saved badge is gone', async () => {
    const { connector } = harness();
    const saved = DiscourseCursor.parse({ stream: 'badges', page: 4, badge: 4, categories: [] });
    const page = await connector.backfill(ctxFor(), saved);
    expect(page.activities.map((a) => a.externalId)).toEqual(['badge:33', 'badge:31']);
    expect(page.nextCursor).toBeNull();
  });

  it('reads no badges when they are turned off', async () => {
    const { connector, fake } = harness();
    await walk(connector, ctxFor({ badges: false }));
    expect(fake.calls.some((path) => path.includes('badges'))).toBe(false);
    const saved = DiscourseCursor.parse({ stream: 'badges', categories: [] });
    expect((await connector.backfill(ctxFor({ badges: false }), saved)).nextCursor).toBeNull();
  });

  it('resumes a run from a serialised cursor, mid-stream', async () => {
    const { connector } = harness({ padPostsTo: 60 });
    const ctx = ctxFor({ badges: false });
    const all = await walk(connector, ctx);
    // Two post pages: 50 then 10, walked backwards by `before`.
    const postPages = all.filter((p) => p.cursor?.stream === 'posts');
    expect(postPages).toHaveLength(2);
    const resumeFrom = postPages[1]?.cursor;
    expect(resumeFrom?.before).toBeTypeOf('number');

    const { connector: second } = harness({ padPostsTo: 60 });
    const page = await second.backfill(
      ctxFor({ badges: false }),
      DiscourseCursor.parse(JSON.parse(JSON.stringify(resumeFrom))),
    );
    assertTransientPrivacy(page);
    expect(page.nextCursor).toBeNull();
    expect(page.activities).toEqual(postPages[1]?.activities);
  });

  it('pages the member list until a short page ends it', async () => {
    const { connector, fake } = harness({ padUsersTo: ADMIN_PAGE_SIZE + 3 });
    const pages = await walk(
      connector,
      // The per-member calls are what make a padded list slow; the paging under
      // test is the list itself.
      ctxFor({
        profiles: false,
        linkedAccounts: false,
        topics: false,
        posts: false,
        badges: false,
      }),
    );
    expect(pages).toHaveLength(2);
    expect(pages[1]?.cursor?.page).toBe(2);
    expect(fake.urls.filter((u) => u.includes('/admin/users/list/'))).toHaveLength(2);
  });
});

describe('degradations', () => {
  it('carries on without the member list when the key is not an admin key', async () => {
    const { connector } = harness({ noAdmin: true });
    const pages = await walk(connector, ctxFor());
    // The run still produced a forum's worth of activity.
    expect(flat<ActivityEvent>(pages, 'activities').length).toBeGreaterThan(0);
    expect(pages.at(-1)?.warnings?.join(' ')).toContain('member list is unavailable');
    // And the warning is on every page it held for, so the report cannot lose it.
    expect(pages.every((p) => (p.warnings ?? []).length > 0)).toBe(true);
  });

  it('warns once when the member list comes back with no addresses at all', async () => {
    const { connector } = harness({ noEmails: true });
    const pages = await walk(connector, ctxFor());
    expect(pages.at(-1)?.warnings?.join(' ')).toContain('returned no email addresses');
  });

  it('skips a category it may not read, and keeps the rest', async () => {
    const { connector } = harness({ forbid: ['/c/support/'] });
    const pages = await walk(connector, ctxFor());
    expect(pages.at(-1)?.warnings?.join(' ')).toContain('#support');
    expect(total(pages, 'skippedCategories')).toBe(1);
    // The other categories still produced their topics.
    expect(total(pages, 'topics')).toBeGreaterThan(0);
  });

  it('survives a profile that 404s', async () => {
    const { connector } = harness({ forbid: ['/u/grace.json'] });
    const pages = await walk(connector, ctxFor());
    const fragments = flat<IdentityFragment>(pages, 'fragments');
    // No bio for Grace, but the admin-list fragments and her linked accounts
    // are all still there.
    expect(values(fragments, '13', 'bio')).toEqual([]);
    expect(values(fragments, '13', 'handle')).toContain('grace');
    expect(values(fragments, '13', 'xref')).toContain('github:gracehopper');
  });

  /**
   * The other streams say so when the key cannot read them; this one used
   * to return an empty page and end the walk, which reads exactly like a forum
   * with no posts. `/posts.json` is refused by a `login_required` forum and by
   * a granular key scoped to users but not posts, and a run that quietly
   * reported zero activity is the worst way to learn either.
   */
  it('warns when the site-wide post stream is refused, rather than reporting no activity', async () => {
    const { connector } = harness({ forbid: ['/posts.json'] });
    const pages = await walk(connector, ctxFor());
    expect(pages.at(-1)?.warnings?.join(' ')).toContain('/posts.json');
    expect(total(pages, 'posts')).toBe(0);
    // Members and topics are unaffected, so the run is still worth having.
    expect(total(pages, 'users')).toBeGreaterThan(0);
    expect(total(pages, 'topics')).toBeGreaterThan(0);
  });

  it.each(['/badges.json', '/user_badges.json'])('warns when %s is refused', async (path) => {
    const { connector } = harness({ forbid: [path] });
    const pages = await walk(connector, ctxFor());
    expect(pages.at(-1)?.warnings?.join(' ')).toContain('Global or Read-only scope');
    expect(total(pages, 'badges')).toBe(0);
    expect(total(pages, 'posts')).toBeGreaterThan(0);
  });

  /**
   * A forum behind `login_required`, or a Cloudflare interstitial, answers 200
   * with an HTML login page. Handing the caller an object full of `undefined`
   * is the failure mode worth naming: the walk would report success and emit
   * nothing.
   */
  it('names an HTML page served as a 200 instead of parsing it as JSON', async () => {
    const { connector } = harness({ htmlPage: ['/session/current.json'] });
    const result = await connector.verify(ctxFor());
    expect(result.ok).toBe(false);
    expect(result.message).toContain('invalid_json');
  });

  it('leaves a run with no warnings alone', async () => {
    const { connector } = harness();
    const pages = await walk(connector, ctxFor());
    expect(pages.every((p) => p.warnings === undefined)).toBe(true);
  });

  it("keeps one run's warnings out of the next", async () => {
    const { connector } = harness({ noAdmin: true });
    const first = await walk(connector, ctxFor({}, CREDENTIALS, 'run-a'));
    expect(first.at(-1)?.warnings).toBeDefined();
    const { connector: healthy } = harness();
    const second = await walk(healthy, ctxFor({}, CREDENTIALS, 'run-b'));
    expect(second.at(-1)?.warnings).toBeUndefined();
  });
});

describe('rate limits', () => {
  it("honours `Retry-After` on the middleware's plain-text 429", async () => {
    const { connector, sleeps } = harness({ rateLimitOnce: ['/categories.json'] });
    const found = (await connector.discover(ctxFor())) as DiscourseDiscovery;
    expect(found.categories.length).toBeGreaterThan(0);
    expect(sleeps).toContain(3_000);
  });

  it("reads `extras.wait_seconds` when the controller's JSON 429 has no header", async () => {
    const { connector, sleeps } = harness({ rateLimitJsonOnce: ['/categories.json'] });
    const found = (await connector.discover(ctxFor())) as DiscourseDiscovery;
    expect(found.categories.length).toBeGreaterThan(0);
    expect(sleeps).toContain(4_000);
  });

  it('gives up after the retries and reports the limit rather than a mystery', async () => {
    const { connector } = harness({ rateLimitAlways: ['/session/current.json'] });
    const result = await connector.verify(ctxFor());
    expect(result.ok).toBe(false);
    expect(result.message).toContain('too_many_requests');
  });

  it('retries a 5xx with a growing backoff', async () => {
    const { connector, sleeps } = harness({ serverErrorOnce: ['/categories.json'] });
    await connector.discover(ctxFor());
    expect(sleeps).toContain(2_000);
  });

  it('paces itself to the per-key budget across pages, not per page', async () => {
    // A single clock that never advances: every call after the first must wait
    // out the whole interval, which is what proves the pacing is shared rather
    // than reset when the connector makes a fresh client for the next page.
    const { connector, sleeps } = harness({ now: () => NOW_MS });
    await walk(connector, ctxFor({ pacing: 1 }));
    expect(sleeps.length).toBeGreaterThan(5);
    expect(new Set(sleeps)).toEqual(new Set([REQUEST_INTERVAL_MS]));
  });
});

it('reports DNS failure without echoing the supplied host or transport diagnostics', async () => {
  const connector = createDiscourseConnector({
    fetch: async () => {
      throw new TypeError('fetch failed secret-value', {
        cause: Object.assign(new Error('private detail'), { code: 'ENOTFOUND' }),
      });
    },
    sleep: async () => {},
  });
  const result = await connector.verify(ctxFor());
  expect(result.ok).toBe(false);
  expect(result.message).not.toContain(new URL(BASE_URL).hostname);
  expect(result.message).toContain('ENOTFOUND');
  expect(result.message).not.toContain('secret-value');
});

it('resumes topic pages against the current category selection and stream switches', async () => {
  const { connector, fake } = harness();
  const categories = [
    { id: 4, slug: 'announcements', name: 'Announcements' },
    { id: 5, slug: 'support', name: 'Support' },
  ];
  const cursor = DiscourseCursor.parse({ stream: 'topics', page: 0, categories });
  const ctx = ctxFor({ categories: ['support'], posts: false, badges: false });
  const skipped = await connector.backfill(ctx, cursor);
  expect(skipped.activities).toEqual([]);
  expect(skipped.nextCursor?.categoryIndex).toBe(1);
  expect(fake.calls.some((url) => url.includes('/c/announcements/'))).toBe(false);
  expect((await connector.backfill(ctx, skipped.nextCursor)).activities.length).toBeGreaterThan(0);
  const before = fake.calls.length;
  expect((await connector.backfill(ctx, { ...cursor, stream: 'posts' })).nextCursor).toBeNull();
  expect(
    (await connector.backfill(ctxFor({ topics: false, posts: false, badges: false }), cursor))
      .nextCursor,
  ).toBeNull();
  expect(fake.calls.length).toBe(before);
});
