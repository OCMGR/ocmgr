/**
 * The Web API connector against recorded fixtures: the verified-email decision
 * (the whole reason this connector exists), stream order and cursor resumption,
 * and every degradation that must not fail a run.
 */
import type { ActivityEvent, ConnectorContext, IdentityFragment } from '@ocmgr/core';
import { describe, expect, it } from 'vitest';
import { assertTransientPrivacy } from '../../../core/test/transient-activity.js';
import {
  createSlackApiConnector,
  emailVerification,
  PROBE_USERS,
  SLACK_MANIFEST_HASH,
  SlackApiConfig,
  SlackApiCursor,
  type SlackApiDiscovery,
  TIER_INTERVAL_MS,
} from '../src/index.js';
import { botAndPersonIds, isPerson } from '../src/parse.js';
import { type FakeOptions, fakeSlack } from './fake-slack.js';

const NOW = '2026-09-07T12:00:00.000Z';
const NOW_MS = Date.parse(NOW);

function ctxFor(
  config: Partial<SlackApiConfig> = {},
  credentials: Record<string, string> = { token: 'xoxb-test' },
  ingestRunId = 'run-1',
): ConnectorContext<SlackApiConfig> {
  return {
    connectionId: 'conn-slack-api',
    ingestRunId,
    // Pacing is exercised on its own below; elsewhere it only adds noise.
    config: SlackApiConfig.parse({ pacing: 0, ...config }),
    credentials,
    now: () => NOW,
  };
}

function harness(options: FakeOptions & { now?: () => number } = {}) {
  const fake = fakeSlack(options);
  const sleeps: number[] = [];
  const connector = createSlackApiConnector({
    fetch: fake.fetch,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    now: options.now ?? (() => NOW_MS),
  });
  return { fake, sleeps, connector };
}

interface Page {
  cursor: SlackApiCursor | null;
  fragments: IdentityFragment[];
  activities: ActivityEvent[];
  stats: Record<string, number>;
  warnings: string[] | undefined;
}

/** Walk the backfill to completion, round-tripping each cursor through JSON. */
async function walk(
  connector: ReturnType<typeof createSlackApiConnector>,
  ctx: ConnectorContext<SlackApiConfig>,
  max = 50,
): Promise<Page[]> {
  const pages: Page[] = [];
  let cursor: SlackApiCursor | null = null;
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
    if (page.pieceStore) ctx.pieceStore = JSON.parse(JSON.stringify(page.pieceStore));
    if (page.nextCursor === null) return pages;
    cursor = SlackApiCursor.parse(JSON.parse(JSON.stringify(page.nextCursor)));
  }
  throw new Error('backfill did not finish');
}

const flat = <T>(pages: Page[], key: 'fragments' | 'activities'): T[] =>
  pages.flatMap((p) => p[key] as unknown as T[]);

const emailOf = (fragments: IdentityFragment[], externalId: string) =>
  fragments.find((f) => f.externalId === externalId && f.field === 'email');

const total = (pages: Page[], key: string): number =>
  pages.reduce((sum, p) => sum + (p.stats[key] ?? 0), 0);

describe('emailVerification', () => {
  const user = (profile: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    ({ id: 'U1', profile, ...extra }) as never;

  it('trusts a workspace address Slack said nothing else about', () => {
    expect(emailVerification(user({ email: 'a@acme.io' }))).toEqual({
      verified: true,
      reason: 'workspace_account',
    });
  });

  it('trusts a confirmed address', () => {
    expect(
      emailVerification(user({ email: 'a@acme.io' }, { is_email_confirmed: true })).verified,
    ).toBe(true);
  });

  it('refuses an address Slack says is unconfirmed', () => {
    expect(emailVerification(user({ email: 'a@acme.io' }, { is_email_confirmed: false }))).toEqual({
      verified: false,
      reason: 'unconfirmed',
    });
  });

  it('never verifies a role mailbox, however confirmed', () => {
    expect(
      emailVerification(user({ email: 'INFO@acme.io' }, { is_email_confirmed: true })),
    ).toEqual({ verified: false, reason: 'role_mailbox' });
  });

  it('says nothing about a user with no address', () => {
    expect(emailVerification(user({})).reason).toBe('no_email');
  });

  /**
   * The classes the "Slack said nothing, so the workspace asserted it" branch
   * is wrong about. All of these can arrive with `is_email_confirmed` absent;
   * treating them as verified would allow an unsupported auto-link at 0.99
   * on ADR 0006's deterministic rule.
   */
  describe('accounts the workspace did not vouch for', () => {
    it('refuses a Slack Connect member from another workspace', () => {
      expect(emailVerification(user({ email: 'a@other.io' }, { is_stranger: true }))).toEqual({
        verified: false,
        reason: 'external_account',
      });
    });

    it("refuses an account whose team_id is not the connection's", () => {
      expect(
        emailVerification(user({ email: 'a@other.io' }, { team_id: 'T_OTHER' }), {
          teamId: 'T_OURS',
        }),
      ).toEqual({ verified: false, reason: 'external_account' });
    });

    it("still trusts our own workspace's members when a team id is configured", () => {
      expect(
        emailVerification(user({ email: 'a@acme.io' }, { team_id: 'T_OURS' }), {
          teamId: 'T_OURS',
        }).verified,
      ).toBe(true);
    });

    it('does not call everyone external when no team id is configured', () => {
      expect(emailVerification(user({ email: 'a@acme.io' }, { team_id: 'T_OTHER' })).verified).toBe(
        true,
      );
    });

    it('refuses an invitation nobody has accepted', () => {
      expect(emailVerification(user({ email: 'a@acme.io' }, { is_invited_user: true }))).toEqual({
        verified: false,
        reason: 'never_signed_in',
      });
    });

    it('refuses a bot, even one with an address and a confirmation', () => {
      expect(
        emailVerification(user({ email: 'a@acme.io' }, { is_bot: true, is_email_confirmed: true })),
      ).toEqual({ verified: false, reason: 'not_a_person' });
    });

    /**
     * Guests are members of *this* workspace who reached it through a link
     * Slack sent to the address, which is the same proof of control a full
     * member's sign-up gives. Communities that run their whole external
     * membership on guest accounts would lose the deterministic tier entirely.
     */
    it('keeps trusting guests, which is deliberate', () => {
      expect(
        emailVerification(user({ email: 'a@acme.io' }, { is_restricted: true })).verified,
      ).toBe(true);
      expect(
        emailVerification(user({ email: 'a@acme.io' }, { is_ultra_restricted: true })).verified,
      ).toBe(true);
    });

    it('keeps trusting a deactivated member: they are still that person', () => {
      expect(emailVerification(user({ email: 'a@acme.io' }, { deleted: true })).verified).toBe(
        true,
      );
    });
  });
});

describe('what the user list says about who is not a person', () => {
  it('takes only is_bot and Slackbot as a bot; an app user is a person', () => {
    expect(
      botAndPersonIds([
        { id: 'UBOT', is_bot: true },
        { id: 'USLACKBOT', is_bot: false },
        { id: 'UHUMAN', is_bot: false },
        { id: 'UAPP', is_bot: false, is_app_user: true },
        { id: 'UNOWORD' },
        'nonsense',
      ]),
    ).toEqual({ bots: ['UBOT', 'USLACKBOT'], people: ['UHUMAN', 'UAPP'] });
  });

  it('keeps a person who authorised the app, and still refuses bots and Slackbot', () => {
    expect(isPerson({ id: 'UAPP', is_bot: false, is_app_user: true })).toBe(true);
    expect(isPerson({ id: 'UAPP2', is_app_user: true })).toBe(true);
    expect(isPerson({ id: 'UBOT', is_bot: true, is_app_user: true })).toBe(false);
    expect(isPerson({ id: 'USLACKBOT', is_bot: false, is_app_user: true })).toBe(false);
  });

  it('reports it from a users page of the Web API walk', async () => {
    const { connector } = harness();
    const ctx = ctxFor();
    const page = await connector.backfill(ctx, null);
    expect(page.nonPersonAccounts?.bots).toEqual(['B1BOT', 'USLACKBOT']);
    expect(page.nonPersonAccounts?.people).toContain('U1ALICE');
    expect(page.nonPersonAccounts?.observedAt).toEqual(expect.any(String));
  });
});

describe('verify', () => {
  it('reports the workspace and confirms the email scope', async () => {
    const { connector, fake } = harness();
    const result = await connector.verify(ctxFor());
    expect(result.ok).toBe(true);
    expect(result.details.emailScope).toBe(true);
    expect(result.details.team).toBe('Acme Community');
    expect(result.message).not.toMatch(/WARNING/);
    expect(fake.calls).toEqual(['auth.test', 'users.list']);
    expect(fake.params[1]?.limit).toBe(String(PROBE_USERS));
  });

  /**
   * A probe must look beyond bots at the top of `users.list`. The flag means
   * "does this install return addresses", so it has to be about a person.
   */
  it('looks past the bots at the top of the list for the email probe', async () => {
    const { connector } = harness({ userIds: ['USLACKBOT', 'U1ALICE'] });
    const result = await connector.verify(ctxFor());
    expect(result.details.emailSeenOnProbe).toBe(true);
    expect(result.details.probedUsers).toBe(2);
    expect(result.details.humansProbed).toBe(1);
  });

  it('does not count a bot’s own address as an address', async () => {
    // B1BOT has `bots@acme.io`; U3CHRIS is a person with no address at all.
    const { connector } = harness({ userIds: ['B1BOT', 'U3CHRIS'] });
    const result = await connector.verify(ctxFor());
    expect(result.details.emailSeenOnProbe).toBe(false);
    expect(result.details.humansProbed).toBe(1);
  });

  it('says nothing rather than false when the probe found no people', async () => {
    const { connector } = harness({ userIds: ['B1BOT', 'USLACKBOT'] });
    const result = await connector.verify(ctxFor());
    expect(result.details.emailSeenOnProbe).toBeNull();
    expect(result.details.humansProbed).toBe(0);
    // The header still carries the scope, so the operator is not warned off.
    expect(result.details.emailScope).toBe(true);
    expect(result.message).not.toMatch(/WARNING/);
  });

  it('warns loudly when users:read.email was not granted', async () => {
    const { connector } = harness({ noEmailScope: true });
    const result = await connector.verify(ctxFor());
    expect(result.ok).toBe(true);
    expect(result.details.emailScope).toBe(false);
    expect(result.details.emailSeenOnProbe).toBe(false);
    expect(result.message).toMatch(/WARNING: users:read\.email is not granted/);
  });

  /**
   * ADR 0019: a hint that names a command an operator has to assemble is not
   * actionable. This one carries the connection id and the workspace id the
   * token reported, so it can be pasted.
   */
  it('verifies stored OAuth bot credentials and detects a stale app manifest', async () => {
    const { connector } = harness();
    expect(
      await connector.verify(
        ctxFor(
          { app_id: 'A123', manifestHash: SLACK_MANIFEST_HASH },
          { access_token: 'xoxb-test' },
        ),
      ),
    ).toMatchObject({ ok: true, details: { auth: 'manifest', manifestStale: false } });
    expect(
      await connector.verify(
        ctxFor({ app_id: 'A123', manifestHash: 'old' }, { accessToken: 'xoxb-test' }),
      ),
    ).toMatchObject({ ok: true, details: { auth: 'manifest', manifestStale: true } });
  });
  it('prints the exact command that pins the connection, not a description of it', async () => {
    const { connector } = harness();
    const result = await connector.verify(ctxFor());
    expect(result.message).toContain(
      `ocmgr connection update conn-slack-api --config '{"teamId":"T0ACME"}'`,
    );
    expect(result.details.teamIdMatches).toBeNull();
  });

  it('once the config carries that teamId, verify says so and stops nagging', async () => {
    const { connector } = harness();
    const result = await connector.verify(ctxFor({ teamId: 'T0ACME' }));
    expect(result.details.teamIdMatches).toBe(true);
    expect(result.details.configuredTeamId).toBe('T0ACME');
    expect(result.message).not.toContain('connection update');
  });

  /**
   * `auth.test` cannot be wrong about which workspace a token
   * belongs to, so a stored id that contradicts it has no right reading — and
   * this is the expensive one: `isExternalAccount` reads `teamId`, so an id
   * that is not the token's own marks every member of the workspace external
   * and every address unverified, which is the deterministic tier gone with
   * nothing in any log. It fails, with the command that fixes it, and the
   * export connector fails on the same contradiction.
   */
  it('fails when the pinned teamId is not the one the token belongs to', async () => {
    const { connector } = harness();
    const result = await connector.verify(ctxFor({ teamId: 'T_OTHER' }));
    expect(result.ok).toBe(false);
    expect(result.details.teamIdMatches).toBe(false);
    expect(result.message).toMatch(/this connection's teamId is T_OTHER/);
    expect(result.message).toContain('marked external');
    expect(result.message).toContain(
      `ocmgr connection update conn-slack-api --config '{"teamId":"T0ACME"}'`,
    );
    // The details are the same report a passing verify returns, so a caller
    // reading `emailScope` or `chatWrite` off a failure still finds them.
    expect(result.details).toMatchObject({ teamId: 'T0ACME', configuredTeamId: 'T_OTHER' });
  });

  /**
   * The live demo's Web API connections polled #general for eight days and
   * read nothing: the app was never in the channel, every history read was
   * `not_in_channel`, and every poll still succeeded. Verify names it.
   */
  it('warns when history is on and the app is not in a selected channel', async () => {
    const { connector, fake } = harness();
    const result = await connector.verify(ctxFor({ history: true }));
    expect(result.ok).toBe(true);
    // #general has the app; #random does not; archived and private are not read.
    expect(result.details.historyUnreadable).toEqual(['random']);
    expect(result.message).toMatch(/WARNING: history is on but the app is not in #random/);
    expect(result.message).toContain('Invite @ocmgr');
    expect(result.message).toContain(
      `ocmgr connection update conn-slack-api --config '{"joinChannels":true}'`,
    );
    expect(fake.calls).toContain('conversations.list');
  });

  it('says nothing about history when every selected channel has the app', async () => {
    const { connector } = harness();
    const result = await connector.verify(ctxFor({ history: true, channels: ['general'] }));
    expect(result.details.historyUnreadable).toEqual([]);
    expect(result.message).not.toMatch(/WARNING/);
  });

  it('does not ask about channels when history is off or the read may join', async () => {
    for (const config of [{}, { history: true, joinChannels: true }]) {
      const { connector, fake } = harness();
      const result = await connector.verify(ctxFor(config));
      expect(result.details.historyUnreadable).toBeNull();
      expect(fake.calls).not.toContain('conversations.list');
    }
  });

  it('still verifies when the channel list is refused', async () => {
    const { connector } = harness({ missingScope: ['conversations.list'] });
    const result = await connector.verify(ctxFor({ history: true }));
    expect(result.ok).toBe(true);
    expect(result.details.historyUnreadable).toBeNull();
  });

  it.each(['missing membership', 'repeated cursor', 'user token'] as const)(
    'handles %s during membership verification',
    async (scenario) => {
      const fake = fakeSlack();
      const connector = createSlackApiConnector({
        sleep: async () => {},
        fetch: async (url, init) => {
          const response = await fake.fetch(url, init);
          const data = (await response.json()) as {
            bot_id?: string;
            channels?: { is_member?: boolean }[];
            response_metadata?: { next_cursor: string };
          };
          if (String(url).endsWith('/auth.test') && scenario === 'user token') delete data.bot_id;
          if (String(url).endsWith('/conversations.list')) {
            if (scenario === 'missing membership')
              for (const row of data.channels ?? []) delete row.is_member;
            if (scenario === 'repeated cursor') data.response_metadata = { next_cursor: '1' };
          }
          return Response.json(data, { headers: response.headers });
        },
      });
      const result = await connector.verify(ctxFor({ history: true }));
      if (scenario === 'user token') {
        expect(result.details.historyUnreadable).toBeNull();
        expect(fake.calls).not.toContain('conversations.list');
      } else {
        expect(result.ok).toBe(false);
        expect(result.message).toMatch(
          scenario === 'missing membership'
            ? /omitted channel membership/
            : /repeated the channel list cursor/,
        );
      }
    },
  );

  it('reports an exhausted channel lookup instead of verifying successfully', async () => {
    const { connector } = harness({ rateLimitAlways: ['conversations.list'] });
    expect(await connector.verify(ctxFor({ history: true }))).toMatchObject({
      ok: false,
      message: expect.stringContaining('ratelimited'),
    });
  });

  it('reports missing history permissions and only recommends a usable membership fix', async () => {
    const { connector } = harness({ scopes: ['users:read', 'team:read', 'channels:read'] });
    const result = await connector.verify(ctxFor({ history: true }));
    expect(result.details.missingScopes).toContain('channels:history');
    expect(result.message).toContain('Invite @ocmgr');
    expect(result.message).not.toContain(
      `ocmgr connection update conn-slack-api --config '{"joinChannels":true}'`,
    );
    const autoJoin = await connector.verify(ctxFor({ history: true, joinChannels: true }));
    expect(autoJoin.details.missingScopes).toContain('channels:join');
  });

  it('fails when the token cannot even list users', async () => {
    const { connector } = harness({ missingScope: ['users.list'] });
    const result = await connector.verify(ctxFor());
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/missing_scope/);
  });

  it('refuses to run without a token', async () => {
    const { connector } = harness();
    const result = await connector.verify(ctxFor({}, {}));
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/SLACK_BOT_TOKEN/);
  });
});

describe('discover', () => {
  it('refuses destinations from a token for a different workspace', async () => {
    const { connector } = harness();
    await expect(connector.discover(ctxFor({ teamId: 'T0OTHER' }))).rejects.toThrow(
      /different workspace/,
    );
  });
  it('uses a display name when a username is missing and omits ID-only choices', async () => {
    const fake = fakeSlack();
    const connector = createSlackApiConnector({
      fetch: async (url, init) => {
        if (String(url).endsWith('/users.list'))
          return Response.json({
            ok: true,
            members: [
              { id: 'UNAME', profile: { display_name: 'Alex Example' } },
              {
                id: 'UREAL',
                name: 'UREAL',
                real_name: ' ',
                profile: { real_name: ' Alex Example ' },
              },
              { id: 'UID', profile: { real_name: ' UID ' } },
              { id: 'UEMPTY', name: 'UEMPTY' },
            ],
          });
        if (String(url).endsWith('/conversations.list'))
          return Response.json({
            ok: true,
            channels: [{ id: 'CEMPTY', is_channel: true, is_private: false }],
          });
        return fake.fetch(url, init);
      },
    });
    const result = (await connector.discover(ctxFor())) as SlackApiDiscovery;
    expect(result.users).toMatchObject([
      { id: 'UNAME', name: 'Alex Example' },
      { id: 'UREAL', name: 'Alex Example' },
    ]);
    expect(result.channels).toEqual([]);
  });
  it('counts distinct people across overlaps and stops inside the page at 2,000', async () => {
    const fake = fakeSlack();
    let pages = 0;
    const connector = createSlackApiConnector({
      fetch: async (url, init) => {
        if (!String(url).endsWith('/users.list')) return fake.fetch(url, init);
        if (pages === 3) throw new Error('read past the cap');
        const first = pages++ * 999;
        return Response.json({
          ok: true,
          members: Array.from({ length: 1000 }, (_, i) => ({
            id: `U${first + i}`,
            name: `person-${first + i}`,
          })),
          response_metadata: { next_cursor: String(pages) },
        });
      },
    });
    const result = (await connector.discover(ctxFor({ usersPerPage: 1000 }))) as SlackApiDiscovery;
    expect(pages).toBe(3);
    expect(result.users).toHaveLength(2000);
    expect(new Set(result.users.map((u) => u.id))).toEqual(
      new Set(Array.from({ length: 2000 }, (_, i) => `U${i}`)),
    );
  });
  it('keeps the names already found when Slack repeats the user cursor', async () => {
    const fake = fakeSlack();
    let pages = 0;
    const connector = createSlackApiConnector({
      fetch: async (url, init) => {
        if (!String(url).endsWith('/users.list')) return fake.fetch(url, init);
        if (++pages > 2) throw new Error('repeated page');
        return Response.json({
          ok: true,
          members: [
            { id: 'U1', name: 'Alex' },
            { id: 'U2', name: pages === 1 ? '' : 'Jo' },
          ],
          response_metadata: { next_cursor: 'same' },
        });
      },
    });
    const result = (await connector.discover(ctxFor())) as SlackApiDiscovery;
    expect(result.users).toMatchObject([
      { id: 'U1', name: 'Alex' },
      { id: 'U2', name: 'Jo' },
    ]);
    expect(pages).toBe(2);
  });
  it.each([true, false])(
    'reconciles overlapping channels before applying includeArchived=%s',
    async (includeArchived) => {
      const fake = fakeSlack();
      const channel = { is_channel: true, is_private: false, is_member: true };
      let page = 0;
      const connector = createSlackApiConnector({
        fetch: async (url, init) => {
          if (!String(url).endsWith('/conversations.list')) return fake.fetch(url, init);
          page++;
          return Response.json({
            ok: true,
            channels: [
              { ...channel, id: 'CA', name: 'alpha', is_archived: page === 1 },
              { ...channel, id: 'CB', name: page === 1 ? 'beta' : '', is_archived: page === 2 },
              { ...channel, id: 'CC', name: page === 1 ? 'CC' : 'gamma', is_archived: false },
            ],
            response_metadata: { next_cursor: page === 1 ? '2' : '' },
          });
        },
      });
      const result = (await connector.discover(ctxFor({ includeArchived }))) as SlackApiDiscovery;
      const active = { id: 'CC', name: 'gamma', isArchived: false };
      expect(result.channels).toMatchObject(
        includeArchived
          ? [
              { id: 'CA', name: 'alpha', isArchived: true },
              { id: 'CB', name: 'beta', isArchived: true },
              active,
            ]
          : [active],
      );
      expect(result.selected).toBe(includeArchived ? 3 : 1);
    },
  );
  it('lists public, unarchived channels and never a private one', async () => {
    const { connector } = harness();
    const d = (await connector.discover(ctxFor())) as SlackApiDiscovery;
    expect(d.team).toEqual({ id: 'T0ACME', name: 'Acme Community', domain: 'acme-community' });
    expect(d.channels.map((c) => c.id)).toEqual(['C0GENERAL', 'C0RANDOM']);
    expect(d.selected).toBe(2);
  });

  it('includes archived channels on request, still not private ones', async () => {
    const { connector } = harness();
    const d = (await connector.discover(ctxFor({ includeArchived: true }))) as SlackApiDiscovery;
    expect(d.channels.map((c) => c.name)).toEqual(['archive-2024', 'general', 'random']);
  });
});

describe('backfill: users', () => {
  it('emails carry exactly the verification Slack supports', async () => {
    const { connector } = harness();
    const pages = await walk(connector, ctxFor({ usersPerPage: 3 }));
    const fragments = flat<IdentityFragment>(pages, 'fragments');

    expect(emailOf(fragments, 'U1ALICE')).toMatchObject({
      value: 'alice@acme.io',
      verified: true,
    });
    expect(emailOf(fragments, 'U2BOB')).toMatchObject({ verified: true });
    // No address at all, a shared mailbox, and one Slack says is unconfirmed.
    expect(emailOf(fragments, 'U3CHRIS')).toBeUndefined();
    expect(emailOf(fragments, 'U4INFO')).toMatchObject({ verified: false });
    expect(emailOf(fragments, 'U5DANA')).toMatchObject({ verified: false });

    expect(total(pages, 'emails')).toBe(5);
    expect(total(pages, 'verifiedEmails')).toBe(3);
    expect(total(pages, 'roleMailboxes')).toBe(1);
    expect(total(pages, 'unconfirmedEmails')).toBe(1);
  });

  it('skips bots and Slackbot, keeps deactivated people and dates them', async () => {
    const { connector } = harness();
    const pages = await walk(connector, ctxFor({ usersPerPage: 3 }));
    const ids = new Set(flat<IdentityFragment>(pages, 'fragments').map((f) => f.externalId));
    expect(ids.has('B1BOT')).toBe(false);
    expect(ids.has('USLACKBOT')).toBe(false);
    expect(ids.has('U6EVE')).toBe(true);
    expect(total(pages, 'skippedUsers')).toBe(2);

    const deactivated = flat<ActivityEvent>(pages, 'activities').filter(
      (a) => a.type === 'deactivated',
    );
    expect(deactivated).toHaveLength(1);
    // Stamped with the profile's own `updated`, not the ingest clock.
    expect(deactivated[0]?.occurredAt).toBe('2026-01-06T00:00:00.000Z');
  });

  it('pages users on Slack’s cursor and resumes mid-walk', async () => {
    const { connector, fake } = harness();
    const pages = await walk(connector, ctxFor({ usersPerPage: 3 }));
    const userPages = pages.filter((p) => p.stats.users !== undefined);
    expect(userPages.length).toBe(3);
    expect(fake.params.filter((p) => p.cursor !== undefined).length).toBeGreaterThan(0);

    // Resume from the cursor the first page handed back: the second call must
    // pick up exactly where the walk did.
    const resumeFrom = pages[1]?.cursor;
    expect(resumeFrom).toMatchObject({ stream: 'users', cursor: '3' });
    const resumed = await connector.backfill(ctxFor({ usersPerPage: 3 }), resumeFrom as never);
    assertTransientPrivacy(resumed);
    expect(resumed.fragments.map((f) => f.externalId)).toEqual(
      pages[1]?.fragments.map((f) => f.externalId),
    );
  });

  it('reads custom profile fields, which only users.profile.get labels', async () => {
    const { connector, fake } = harness();
    const pages = await walk(connector, ctxFor());
    const bob = flat<IdentityFragment>(pages, 'fragments').filter(
      (f) => f.externalId === 'U2BOB' && f.field === 'xref',
    );
    // `users.list` gives the value with no label, so `torvalds` is only a
    // GitHub handle because `users.profile.get` said the field is "GitHub".
    expect(bob.map((f) => f.value)).toEqual(['github:torvalds']);
    expect(fake.calls.filter((c) => c === 'users.profile.get')).toEqual(['users.profile.get']);
    expect(total(pages, 'profileCalls')).toBe(1);
  });

  it('degrades to a warning when profile fields are not available', async () => {
    const { connector } = harness({ missingScope: ['users.profile.get'] });
    const pages = await walk(connector, ctxFor());
    const fragments = flat<IdentityFragment>(pages, 'fragments');
    expect(fragments.some((f) => f.field === 'xref')).toBe(false);
    // The rest of the run is untouched — this is the whole point.
    expect(emailOf(fragments, 'U1ALICE')?.verified).toBe(true);
    expect(pages.some((p) => (p.warnings ?? []).some((w) => /custom profile fields/.test(w)))).toBe(
      true,
    );
  });

  it('leaves emails alone when the scope is missing, rather than inventing them', async () => {
    const { connector } = harness({ noEmailScope: true });
    const pages = await walk(connector, ctxFor());
    expect(total(pages, 'emails')).toBe(0);
    expect(flat<IdentityFragment>(pages, 'fragments').some((f) => f.field === 'email')).toBe(false);
  });
});

describe('backfill: channels', () => {
  it('walks membership per channel and skips Slackbot', async () => {
    const { connector } = harness();
    const pages = await walk(connector, ctxFor({ membersPerPage: 2 }));
    const memberships = flat<ActivityEvent>(pages, 'activities').filter(
      (a) => a.type === 'membership',
    );
    expect(memberships.map((a) => a.externalId).sort()).toEqual([
      'member:C0GENERAL:U1ALICE',
      'member:C0GENERAL:U2BOB',
      'member:C0GENERAL:U3CHRIS',
      'member:C0RANDOM:U1ALICE',
      'member:C0RANDOM:U4INFO',
    ]);
    expect(memberships[0]?.ref).toBe('#general');
    expect(memberships[0]?.payload).toMatchObject({ channel: 'C0GENERAL' });
  });

  it('restricts the walk to the configured channels', async () => {
    const { connector, fake } = harness();
    const pages = await walk(connector, ctxFor({ channels: ['#general'] }));
    expect(
      flat<ActivityEvent>(pages, 'activities').filter((a) => a.type === 'membership'),
    ).toHaveLength(3);
    expect(fake.params.filter((p) => p.channel === 'C0RANDOM')).toHaveLength(0);
  });

  it('reads no history at all unless asked', async () => {
    const { connector, fake } = harness();
    await walk(connector, ctxFor());
    expect(fake.calls).not.toContain('conversations.history');
  });

  it('turns history into activity and references, never text', async () => {
    const { connector } = harness();
    const pages = await walk(connector, ctxFor({ history: true }));
    const activities = flat<ActivityEvent>(pages, 'activities');
    const message = activities.find((a) => a.type === 'message');
    expect(message).toMatchObject({
      externalId: 'msg:C0GENERAL:1767229200.000100',
      identityExternalId: 'U1ALICE',
      occurredAt: '2026-01-01T01:00:00.000100Z',
      ref: '#general',
    });
    expect(message?.payload.text).toBeUndefined();
    expect(message?.payload.length).toBeGreaterThan(0);
    // The bot's message is skipped, the join is a join, the reaction is dated
    // by the message it sits on.
    expect(activities.filter((a) => a.type === 'message')).toHaveLength(1);
    expect(activities.filter((a) => a.type === 'join')).toHaveLength(1);
    expect(activities.filter((a) => a.type === 'reaction')).toHaveLength(1);
    const mention = flat<IdentityFragment>(pages, 'fragments').find(
      (f) => f.field === 'xref_mention',
    );
    expect(mention?.value).toBe('github:alice');
  });

  /**
   * An app that posts with a person's user token marks the message with its
   * `bot_id`, but `user` is the person. The live demo's personas post this
   * way, and every one of their messages was dropped. The app's own bot user
   * posting with a `bot_id` is still left out, by Slack's user list.
   */
  it('keeps a person’s post made through an app and still drops the app’s bot', async () => {
    const { connector, fake } = harness();
    fake.history.C0GENERAL?.push(
      {
        type: 'message',
        user: 'U2BOB',
        bot_id: 'B0LUMEN',
        app_id: 'A0LUMEN',
        text: 'posted through an app as Bob',
        ts: '1767240000.000400',
        reply_count: 2,
      },
      {
        type: 'message',
        user: 'B1BOT',
        bot_id: 'B1BOT',
        text: 'the bot user itself',
        ts: '1767243600.000500',
      },
    );
    fake.threads['C0GENERAL:1767240000.000400'] = [
      {
        type: 'message',
        user: 'U2BOB',
        bot_id: 'B0LUMEN',
        thread_ts: '1767240000.000400',
        ts: '1767240600.000410',
      },
      {
        type: 'message',
        user: 'B1BOT',
        bot_id: 'B1BOT',
        thread_ts: '1767240000.000400',
        ts: '1767241200.000420',
      },
    ];
    const pages = await walk(connector, ctxFor({ history: true }));
    const messages = flat<ActivityEvent>(pages, 'activities').filter((a) => a.type === 'message');
    expect(messages.map((a) => a.externalId)).toEqual(
      expect.arrayContaining(['msg:C0GENERAL:1767240000.000400']),
    );
    expect(messages.find((a) => a.externalId.endsWith('1767240000.000400'))).toMatchObject({
      identityExternalId: 'U2BOB',
    });
    expect(
      messages.find((a) => a.externalId.endsWith('1767240600.000410'))?.identityExternalId,
    ).toBe('U2BOB');
    expect(messages.some((a) => a.identityExternalId === 'B1BOT')).toBe(false);
    expect(total(pages, 'replies')).toBe(1);
    expect(total(pages, 'messages') + total(pages, 'replies')).toBe(messages.length);
  });
});

describe('degradation and rate limits', () => {
  it('waits out Retry-After and carries on', async () => {
    const { connector, sleeps } = harness({ rateLimitOnce: ['users.list'] });
    const pages = await walk(connector, ctxFor());
    expect(sleeps).toContain(3000);
    expect(total(pages, 'rateLimited')).toBeGreaterThan(0);
    expect(flat<IdentityFragment>(pages, 'fragments').length).toBeGreaterThan(0);
  });

  it('retries a 5xx with a backoff', async () => {
    const { connector, sleeps } = harness({ serverErrorOnce: ['conversations.list'] });
    const pages = await walk(connector, ctxFor());
    expect(sleeps[0]).toBe(2000);
    expect(pages.length).toBeGreaterThan(0);
  });

  it('gives up on a permanently rate-limited history and finishes the run', async () => {
    const { connector } = harness({ rateLimitAlways: ['conversations.history'] });
    const pages = await walk(connector, ctxFor({ history: true }));
    expect(total(pages, 'skippedChannels')).toBe(2);
    expect(
      pages.some((p) => (p.warnings ?? []).some((w) => /history is unavailable/.test(w))),
    ).toBe(true);
    // Identities still arrived; only the optional stream was lost.
    expect(flat<IdentityFragment>(pages, 'fragments').length).toBeGreaterThan(0);
  });

  it('skips a channel it is not in rather than failing', async () => {
    const { connector, fake } = harness({ notInChannel: ['C0GENERAL'] });
    const pages = await walk(connector, ctxFor({ history: true }));
    expect(total(pages, 'skippedChannels')).toBe(1);
    expect(fake.joined).toEqual([]);
  });

  it('joins a public channel only when the operator asked it to', async () => {
    const { connector, fake } = harness({ notInChannel: ['C0GENERAL'] });
    const pages = await walk(connector, ctxFor({ history: true, joinChannels: true }));
    expect(fake.joined).toEqual(['C0GENERAL']);
    expect(total(pages, 'skippedChannels')).toBe(0);
    expect(
      flat<ActivityEvent>(pages, 'activities').some((a) => a.externalId.startsWith('msg:')),
    ).toBe(true);
  });

  it('paces repeat calls to a method at its documented tier', async () => {
    // A frozen clock makes every gap zero, so every repeat call pays the full
    // interval — which is what the assertion wants to see.
    const { connector, sleeps } = harness();
    await walk(connector, ctxFor({ usersPerPage: 3, pacing: 1 }));
    expect(sleeps).toContain(TIER_INTERVAL_MS[2]);
  });
});

it('applies the current channel selection and history setting on resumed pages', async () => {
  const { connector, fake } = harness();
  const cursor = SlackApiCursor.parse({
    stream: 'history',
    channels: [{ id: 'C0RANDOM', name: 'random' }],
  });
  for (const config of [{ channels: ['general'], history: true }, { history: false }]) {
    const page = await connector.backfill(ctxFor(config), cursor);
    expect(page.activities).toEqual([]);
  }
  expect(fake.calls).not.toContain('conversations.history');
});

it('reports rejected OAuth tokens without reflecting Slack diagnostics', async () => {
  const connector = createSlackApiConnector({
    fetch: async () =>
      Response.json({
        ok: false,
        error: 'invalid_auth',
        needed: 'private-echo',
        provided: 'private-echo',
      }),
  });
  const result = await connector.verify(ctxFor({}, { access_token: 'private-echo' }));
  expect(result.ok).toBe(false);
  expect(result.message).toContain('Slack rejected the token');
  expect(JSON.stringify(result)).not.toContain('private-echo');
});
