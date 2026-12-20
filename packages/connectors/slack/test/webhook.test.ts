/**
 * The Events API surface: signature verification (the only thing standing
 * between a public URL and forged identity data), the challenge handshake, and
 * the event → fragment/activity mapping.
 */
import type { ConnectorContext, WebhookRequest } from '@ocmgr/core';
import { describe, expect, it, vi } from 'vitest';
import {
  createSlackApiConnector,
  SIGNATURE_MAX_AGE_S,
  SlackApiConfig,
  SlackWebhookError,
  signRequest,
} from '../src/index.js';

const SECRET = '8f742231b10e8888abcd99yyyzzz85a5';
const NOW_MS = Date.parse('2026-09-07T12:00:00.000Z');
const TS = String(Math.floor(NOW_MS / 1000));

const channelFetch: typeof fetch = async (input, init) => {
  const method = String(input).split('/').at(-1);
  if (method === 'auth.test') return Response.json({ ok: true, team_id: 'T0ACME' });
  if (method === 'users.info') {
    // An app's bot user is a bot on Slack's user list; everyone else is a person.
    const user = new URLSearchParams(String(init?.body)).get('user');
    return Response.json({ ok: true, user: { id: user, is_bot: /BOT$/.test(user ?? '') } });
  }
  const id = new URLSearchParams(String(init?.body)).get('channel');
  return Response.json({
    ok: true,
    channel: {
      id,
      name: id === 'C0GENERAL' ? 'general' : 'other',
      is_channel: id !== 'D_DIRECT',
      is_private: id === 'C_PRIVATE',
      ...(id === 'D_DIRECT' ? {} : { is_archived: id === 'C_ARCHIVED' }),
    },
  });
};
const connector = createSlackApiConnector({ now: () => NOW_MS, fetch: channelFetch });

function ctxFor(
  config: Partial<SlackApiConfig> = {},
  credentials: Record<string, string> = { token: 'xoxb-test', signingSecret: SECRET },
): ConnectorContext<SlackApiConfig> {
  return {
    connectionId: 'conn-slack-api',
    ingestRunId: 'run-hook',
    config: SlackApiConfig.parse({ pacing: 0, teamId: 'T0ACME', ...config }),
    credentials,
    now: () => new Date(NOW_MS).toISOString(),
  };
}

/** A request Slack would have sent, correctly signed. */
function signed(body: unknown, opts: { timestamp?: string; secret?: string } = {}): WebhookRequest {
  const rawBody = typeof body === 'string' ? body : JSON.stringify(body);
  const timestamp = opts.timestamp ?? TS;
  return {
    method: 'POST',
    url: 'https://example.test/webhooks/slack',
    headers: {
      'Content-Type': 'application/json',
      'X-Slack-Request-Timestamp': timestamp,
      'X-Slack-Signature': signRequest(opts.secret ?? SECRET, timestamp, rawBody),
    },
    rawBody,
  };
}

const event = (e: Record<string, unknown>, id = 'Ev0PV52K21') => ({
  type: 'event_callback',
  event_id: id,
  team_id: 'T0ACME',
  event: e,
});

describe('webhook lookup memo boundaries', () => {
  function harness() {
    let channel: Record<string, unknown> = {
      id: 'C0GENERAL',
      name: 'general',
      is_channel: true,
      is_private: false,
      is_archived: false,
    };
    let failure: Response | undefined;
    let channelCalls = 0;
    let deliveries = 0;
    const adapter = createSlackApiConnector({
      now: () => NOW_MS,
      maxRetries: 0,
      fetch: async (input, init) => {
        if (String(input).endsWith('/conversations.info')) {
          channelCalls++;
          return failure?.clone() ?? Response.json({ ok: true, channel });
        }
        return channelFetch(input, init);
      },
    });
    return {
      deliver: (config: Partial<SlackApiConfig> = {}) =>
        adapter.handleWebhook?.(
          ctxFor(config),
          signed(
            event(
              {
                type: 'reaction_added',
                user: 'U1ALICE',
                reaction: 'heart',
                item: {
                  type: 'message',
                  channel: 'C0GENERAL',
                  ts: `${1767225600 + deliveries}.000100`,
                },
              },
              `Ev-memo-${++deliveries}`,
            ),
          ),
        ),
      setChannel: (value: Record<string, unknown>) => {
        channel = value;
      },
      setFailure: (value: Response | undefined) => {
        failure = value;
      },
      channelCalls: () => channelCalls,
    };
  }

  it('shares a channel lookup across concurrent deliveries only', async () => {
    const h = harness();
    const results = await Promise.all([h.deliver(), h.deliver()]);
    expect(results.every((result) => result?.activities.length === 1)).toBe(true);
    expect(h.channelCalls()).toBe(1);
    expect((await h.deliver())?.activities).toHaveLength(1);
    expect(h.channelCalls()).toBe(2);
  });

  it.each([
    ['private', { is_private: true }, 'discardPrivateContent'],
    ['archived', { is_archived: true }, 'discardUnselectedChannel'],
    ['renamed', { name: 'other' }, 'discardUnselectedChannel'],
  ] as const)('rechecks a channel made %s after a successful delivery', async (_, change, flag) => {
    const h = harness();
    expect((await h.deliver({ channels: ['general'] }))?.activities).toHaveLength(1);
    h.setChannel({
      id: 'C0GENERAL',
      name: 'general',
      is_channel: true,
      is_private: false,
      is_archived: false,
      ...change,
    });
    expect(await h.deliver({ channels: ['general'] })).toMatchObject({
      fragments: [],
      activities: [],
      [flag]: true,
    });
    expect(h.channelCalls()).toBe(2);
  });

  it.each(['not_in_channel', 'channel_not_found', 'invalid_auth'])(
    'does not hide lost access (%s) behind a previously successful lookup',
    async (error) => {
      const h = harness();
      expect((await h.deliver())?.activities).toHaveLength(1);
      h.setFailure(Response.json({ ok: false, error }));
      await expect(h.deliver()).rejects.toMatchObject({ code: error });
      h.setFailure(undefined);
      expect((await h.deliver())?.activities).toHaveLength(1);
    },
  );

  it('does not retain incomplete channel metadata as a successful fill', async () => {
    const h = harness();
    h.setChannel({ id: 'C0GENERAL' });
    await expect(h.deliver()).rejects.toThrow('incomplete channel metadata');
    h.setChannel({
      id: 'C0GENERAL',
      name: 'general',
      is_channel: true,
      is_private: false,
      is_archived: false,
    });
    expect((await h.deliver())?.activities).toHaveLength(1);
    expect(h.channelCalls()).toBe(2);
  });

  it.each([429, 200, 503])('retries after a failed lookup (HTTP %s)', async (status) => {
    const h = harness();
    h.setFailure(Response.json({ ok: false, error: 'ratelimited' }, { status }));
    await expect(h.deliver()).rejects.toThrow();
    h.setFailure(undefined);
    expect((await h.deliver())?.activities).toHaveLength(1);
  });

  it('reapplies updated channel selection on the next delivery', async () => {
    const h = harness();
    expect((await h.deliver())?.activities).toHaveLength(1);
    expect(await h.deliver({ channels: ['other'] })).toMatchObject({
      activities: [],
      discardUnselectedChannel: true,
    });
  });
});

describe('signature verification', () => {
  it('exposes a network-free shared verifier while retaining challenge and freshness handling', async () => {
    const fetch = vi.fn(async () => {
      throw new Error('Verifier must not fetch');
    });
    const adapter = createSlackApiConnector({ now: () => NOW_MS, fetch });
    const request = signed({ type: 'url_verification', challenge: 'shared-challenge' });
    const unpinned = ctxFor();
    delete unpinned.config.teamId;
    expect(adapter.durableState).toBe(true);
    expect(() => adapter.verifyWebhook?.(unpinned, request)).not.toThrow();
    expect((await adapter.handleWebhook?.(unpinned, request))?.response?.body).toBe(
      'shared-challenge',
    );
    const stale = signed(event({ type: 'unknown' }), {
      timestamp: String(Number(TS) - SIGNATURE_MAX_AGE_S - 1),
    });
    expect(() => adapter.verifyWebhook?.(ctxFor(), stale)).toThrow(SlackWebhookError);
    expect(() => adapter.verifyWebhook?.(ctxFor(), { ...request, method: 'GET' })).toThrow('POST');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('trusted replay bypasses expired signatures but still validates the signed workspace', async () => {
    const fetch = vi.fn(async () => {
      throw new Error('Workspace rejection must precede network');
    });
    const adapter = createSlackApiConnector({ now: () => NOW_MS, fetch });
    const trusted = { ...ctxFor(), credentials: {}, webhookVerified: true };
    const request = { ...signed(event({ type: 'unknown' })), headers: {} };
    expect((await adapter.handleWebhook?.(trusted, request))?.providerEventId).toBe('Ev0PV52K21');
    await expect(
      adapter.handleWebhook?.(
        { ...trusted, config: SlackApiConfig.parse({ teamId: 'T_OTHER' }) },
        request,
      ),
    ).rejects.toMatchObject({ reason: 'wrong_workspace' });
    await expect(
      adapter.handleWebhook?.({ ...trusted, config: SlackApiConfig.parse({}) }, request),
    ).rejects.toMatchObject({ reason: 'wrong_workspace' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('accepts a correctly signed request', async () => {
    const req = signed(event({ type: 'unknown_thing' }));
    await expect(connector.handleWebhook?.(ctxFor(), req)).resolves.toMatchObject({
      providerEventId: 'Ev0PV52K21',
      fragments: [],
      activities: [],
    });
  });

  it('refuses a body that was altered after signing', async () => {
    const req = signed(event({ type: 'team_join' }));
    const tampered = { ...req, rawBody: `${req.rawBody} ` };
    await expect(connector.handleWebhook?.(ctxFor(), tampered)).rejects.toThrow(SlackWebhookError);
  });

  it('refuses a signature made with another secret', async () => {
    const req = signed(event({ type: 'team_join' }), { secret: 'not-the-secret' });
    await expect(connector.handleWebhook?.(ctxFor(), req)).rejects.toMatchObject({
      reason: 'bad_signature',
    });
  });

  it('refuses a replay from outside the freshness window', async () => {
    const stale = String(Math.floor(NOW_MS / 1000) - SIGNATURE_MAX_AGE_S - 1);
    const req = signed(event({ type: 'team_join' }), { timestamp: stale });
    await expect(connector.handleWebhook?.(ctxFor(), req)).rejects.toMatchObject({
      reason: 'stale_timestamp',
    });
  });

  it('refuses a request with no signature headers at all', async () => {
    const req: WebhookRequest = {
      method: 'POST',
      url: 'https://example.test/webhooks/slack',
      headers: {},
      rawBody: '{}',
    };
    await expect(connector.handleWebhook?.(ctxFor(), req)).rejects.toMatchObject({
      reason: 'missing_headers',
    });
  });

  it('says which variable is missing when there is no signing secret', async () => {
    const req = signed(event({ type: 'team_join' }));
    await expect(
      connector.handleWebhook?.(ctxFor({}, { token: 'xoxb-test' }), req),
    ).rejects.toThrow(/SLACK_SIGNING_SECRET/);
  });

  it('reads the headers whatever case the proxy gave them', async () => {
    const req = signed(event({ type: 'unknown_thing' }));
    const lower: WebhookRequest = {
      ...req,
      headers: Object.fromEntries(
        Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), v]),
      ),
    };
    await expect(connector.handleWebhook?.(ctxFor(), lower)).resolves.toBeDefined();
  });
});

describe('url_verification', () => {
  it('answers the challenge verbatim, and only after verifying', async () => {
    const req = signed({ type: 'url_verification', token: 'x', challenge: 'abc123' });
    const unpinned = ctxFor();
    delete unpinned.config.teamId;
    const result = await connector.handleWebhook?.(unpinned, req);
    expect(result?.response).toEqual({ status: 200, body: 'abc123', contentType: 'text/plain' });
    expect(result?.fragments).toEqual([]);

    const forged = { ...req, headers: { ...req.headers, 'X-Slack-Signature': 'v0=deadbeef' } };
    await expect(connector.handleWebhook?.(ctxFor(), forged)).rejects.toThrow(SlackWebhookError);
  });
});

describe('events', () => {
  const handle = (e: Record<string, unknown>, config: Partial<SlackApiConfig> = {}) =>
    connector.handleWebhook?.(ctxFor(config), signed(event(e)));

  const member = {
    id: 'U9NEW',
    name: 'nina',
    real_name: 'Nina New',
    updated: 1767225600,
    is_email_confirmed: true,
    profile: {
      real_name: 'Nina New',
      email: 'nina@acme.io',
      image_512: 'https://avatars.slack-edge.com/U9NEW_512.png',
    },
  };

  it('team_join brings the whole profile, verified email and all', async () => {
    const result = await handle({ type: 'team_join', user: member, event_ts: '1767225600.000100' });
    expect(result?.fragments).toContainEqual(
      expect.objectContaining({ field: 'email', value: 'nina@acme.io', verified: true }),
    );
    expect(result?.activities).toContainEqual(
      expect.objectContaining({ type: 'join', externalId: 'team_join:U9NEW' }),
    );
  });

  it('user_change updates the profile without inventing a join', async () => {
    const result = await handle({ type: 'user_change', user: { ...member, title: 'Staff' } });
    expect(result?.fragments.some((f) => f.field === 'email')).toBe(true);
    expect(result?.activities).toEqual([]);
  });

  it('user_change on a deactivated account records the deactivation', async () => {
    const result = await handle({ type: 'user_change', user: { ...member, deleted: true } });
    expect(result?.activities).toContainEqual(expect.objectContaining({ type: 'deactivated' }));
  });

  it('omits a deleted user when includeDeleted is false', async () => {
    const result = await handle(
      { type: 'user_change', user: { ...member, deleted: true } },
      { includeDeleted: false },
    );
    expect(result).toMatchObject({ fragments: [], activities: [] });
  });

  it.each(['C0GENERAL', '#GENERAL'])(
    'honours a selected channel by ID or name (%s)',
    async (selected) => {
      const message = {
        type: 'message',
        channel: 'C0GENERAL',
        user: 'U1ALICE',
        ts: '1767225600.000100',
      };
      const allowed = await handle(message, { channels: [selected] });
      expect(allowed?.activities).toHaveLength(1);
      expect(allowed?.confirmedSlackChannel).toBe(true);
      expect(
        await handle({ ...message, channel: 'C_OTHER' }, { channels: [selected] }),
      ).toMatchObject({ fragments: [], activities: [], discardUnselectedChannel: true });
    },
  );

  it('ignores archived channels unless explicitly included', async () => {
    const message = {
      type: 'message',
      channel: 'C_ARCHIVED',
      user: 'U1ALICE',
      ts: '1767225600.000100',
    };
    expect(await handle(message)).toMatchObject({ fragments: [], activities: [] });
    expect((await handle(message, { includeArchived: true }))?.activities).toHaveLength(1);
  });

  it.each(['C_PRIVATE', 'D_DIRECT'])(
    'ignores reaction activity in non-public conversations (%s)',
    async (channel) => {
      const result = await handle({
        type: 'reaction_added',
        user: 'U1ALICE',
        reaction: 'heart',
        item: { type: 'message', channel, ts: '1767225600.000100' },
      });
      expect(result).toMatchObject({ fragments: [], activities: [] });
      if (channel === 'C_PRIVATE') expect(result?.discardPrivateContent).toBe(true);
    },
  );

  it('does not acknowledge an unresolved channel selection', async () => {
    const failing = createSlackApiConnector({
      now: () => NOW_MS,
      fetch: async () => Response.json({ ok: false, error: 'invalid_auth' }),
    });
    await expect(
      failing.handleWebhook?.(
        ctxFor({ channels: ['general'] }),
        signed(
          event({
            type: 'message',
            channel: 'C0GENERAL',
            user: 'U1ALICE',
            ts: '1767225600.000100',
          }),
        ),
      ),
    ).rejects.toThrow();
  });

  it('drops an app bot message exactly as history does, so a Tightknit post keeps its author', async () => {
    // An app posting with a bot token (Tightknit mirroring a site post) arrives
    // with the bot's own user id, a bot_id and no subtype. History drops it;
    // the Events API must too, or it claims msg:<channel>:<ts> for the bot and
    // the companion stream's row for the real author collides with it. Slack's
    // user list says the author is a bot, which is what leaves it out.
    const bot = {
      type: 'message',
      channel: 'C0GENERAL',
      user: 'U0TIGHTKNITBOT',
      bot_id: 'B0TIGHTKNIT',
      ts: '1767225600.000100',
      text: 'posted from the site',
    };
    expect(await handle(bot)).toMatchObject({ fragments: [], activities: [] });
    const { bot_id: _drop, ...person } = bot;
    expect((await handle({ ...person, user: 'U1ALICE' }))?.activities).toHaveLength(1);
  });

  it('keeps a person’s post made through an app with their user token', async () => {
    // Slack marks it with the app's bot_id, but the author is the person.
    const result = await handle({
      type: 'message',
      channel: 'C0GENERAL',
      user: 'U1ALICE',
      bot_id: 'B0LUMEN',
      ts: '1767225600.000200',
      text: 'posted through an app',
    });
    expect(result?.activities).toEqual([
      expect.objectContaining({
        externalId: 'msg:C0GENERAL:1767225600.000200',
        identityExternalId: 'U1ALICE',
      }),
    ]);
  });

  it('ignores a bot joining the workspace', async () => {
    const result = await handle({ type: 'team_join', user: { ...member, is_bot: true } });
    expect(result?.fragments).toEqual([]);
    expect(result?.activities).toEqual([]);
  });

  it('member_joined_channel is a real, dated join', async () => {
    const result = await handle({
      type: 'member_joined_channel',
      user: 'U1ALICE',
      channel: 'C0GENERAL',
      channel_type: 'C',
      inviter: 'U2BOB',
      event_ts: '1767229200.000400',
    });
    expect(result?.activities[0]).toMatchObject({
      type: 'join',
      identityExternalId: 'U1ALICE',
      occurredAt: '2026-01-01T01:00:00.000400Z',
      payload: { channel: 'C0GENERAL', inviter: 'U2BOB' },
    });
  });

  it('a channel message becomes activity and references, never text', async () => {
    const result = await handle({
      type: 'message',
      channel_type: 'channel',
      user: 'U1ALICE',
      channel: 'C0GENERAL',
      text: 'see <https://github.com/alice> and mail me at alice@acme.io',
      ts: '1767229200.000100',
    });
    expect(result?.activities[0]).toMatchObject({
      type: 'message',
      // The same id `conversations.history` would give it, so a backfill that
      // covers the same message appends nothing.
      externalId: 'msg:C0GENERAL:1767229200.000100',
      // Live rows name the public channel as history and membership rows do.
      payload: { channel: 'C0GENERAL', channel_name: 'general', networkVisibility: 'public' },
    });
    expect(result?.activities[0]?.payload.text).toBeUndefined();
    expect(result?.fragments.map((f) => `${f.field}:${f.value}`)).toEqual([
      'xref_mention:github:alice',
      'xref_mention:mailto:alice@acme.io',
    ]);
  });

  it('keeps messages on their source UTC day through verified delivery and replay', async () => {
    for (const [ts, occurredAt] of [
      ['1767657599.999999', '2026-01-05T23:59:59.999999Z'],
      ['1767657600.000001', '2026-01-06T00:00:00.000001Z'],
    ] as const) {
      const request = signed(
        event({
          type: 'message',
          channel_type: 'channel',
          channel: 'C0GENERAL',
          user: 'U1ALICE',
          ts,
          text: 'see <https://github.com/alice>',
        }),
      );
      const first = await connector.handleWebhook?.(ctxFor(), request);
      const replay = await connector.handleWebhook?.(
        { ...ctxFor(), webhookVerified: true },
        { ...request, headers: {} },
      );
      expect(first?.activities[0]).toMatchObject({ externalId: `msg:C0GENERAL:${ts}`, occurredAt });
      expect(replay?.activities).toEqual(first?.activities);
      expect(first?.fragments[0]?.observedAt).toBe('2026-01-06T00:00:00.000Z');
    }
  });

  it('keeps the text only when the connection asked for it', async () => {
    const result = await handle(
      {
        type: 'message',
        channel_type: 'channel',
        user: 'U1ALICE',
        channel: 'C0GENERAL',
        text: 'hello',
        ts: '1767229200.000100',
      },
      { storeMessageText: true },
    );
    expect(result?.activities[0]?.payload.text).toBeUndefined();
    expect(result?.activities[0]?.body).toBe('hello');
  });

  it('ignores a direct message', async () => {
    const result = await handle({
      type: 'message',
      channel_type: 'im',
      user: 'U1ALICE',
      channel: 'D0PRIVATE',
      text: 'psst',
      ts: '1767229200.000100',
    });
    expect(result?.activities).toEqual([]);
  });

  it.each([
    { type: 'member_joined_channel', channel_type: 'G', channel: 'C1RESTRICTED' },
    {
      type: 'reaction_added',
      reaction: 'wave',
      item: { channel: 'D1DIRECT', ts: '1767229200.000100' },
    },
  ])('omits private $type activity', async (event) => {
    const result = await handle({ ...event, user: 'U1ALICE' });
    expect(result).toMatchObject({ fragments: [], activities: [] });
  });

  it('reaction_added matches the id the history backfill would emit', async () => {
    const result = await handle({
      type: 'reaction_added',
      user: 'U2BOB',
      reaction: 'wave',
      item: { type: 'message', channel: 'C0GENERAL', ts: '1767229200.000100' },
      event_ts: '1767229300.000500',
    });
    expect(result?.activities[0]).toMatchObject({
      type: 'reaction',
      externalId: 'reaction:C0GENERAL:1767229200.000100:wave:U2BOB',
      identityExternalId: 'U2BOB',
      occurredAt: '2026-01-01T01:01:40.000500Z',
    });
  });

  it('an event we do not handle is an empty result, never an error', async () => {
    await expect(
      handle({ type: 'channel_rename', channel: { id: 'C0GENERAL' } }),
    ).resolves.toMatchObject({ fragments: [], activities: [] });
  });
});

/** `handleWebhook` is optional on the interface; this connector always has it. */
const hook = (ctx: ConnectorContext<SlackApiConfig>, req: WebhookRequest) => {
  const fn = connector.handleWebhook;
  if (fn === undefined) throw new Error('the slack connector has no handleWebhook');
  return fn(ctx, req);
};

/**
 * A signing secret belongs to the Slack *app*, not to a workspace. An app
 * installed into two workspaces signs both deliveries with the same key, so a
 * valid signature proves the delivery came from our app and says nothing about
 * which workspace it came from. Without the check, workspace B's members would
 * be ingested as this connection's people — past RLS, because the connection is
 * what decides the tenant.
 */
describe('the workspace an event claims to be from', () => {
  const foreign = {
    type: 'event_callback',
    event_id: 'Ev0FOREIGN',
    team_id: 'T0OTHER',
    event: {
      type: 'team_join',
      event_ts: '1757246400.000100',
      user: { id: 'U9SPY', name: 'spy', profile: { email: 'spy@other.test' } },
    },
  };

  it('refuses a correctly signed event from another workspace', async () => {
    await expect(hook(ctxFor({ teamId: 'T0ACME' }), signed(foreign))).rejects.toMatchObject({
      reason: 'wrong_workspace',
    });
  });

  it('accepts the same event when it is this connection’s workspace', async () => {
    const own = { ...foreign, team_id: 'T0ACME' };
    const result = await hook(ctxFor({ teamId: 'T0ACME' }), signed(own));
    expect(result.fragments.some((f) => f.field === 'email')).toBe(true);
  });

  it('refuses data before this connection has a pinned workspace', async () => {
    const unpinned = ctxFor();
    delete unpinned.config.teamId;
    await expect(hook(unpinned, signed(foreign))).rejects.toMatchObject({
      reason: 'wrong_workspace',
    });
  });

  it.each([undefined, ''])(
    'refuses a signed callback without a workspace (%s)',
    async (team_id) => {
      await expect(hook(ctxFor(), signed({ ...foreign, team_id }))).rejects.toMatchObject({
        reason: 'wrong_workspace',
      });
    },
  );

  it('does not verify a Slack Connect member’s address', async () => {
    const stranger = {
      type: 'event_callback',
      event_id: 'Ev0STRANGER',
      team_id: 'T0ACME',
      event: {
        type: 'user_change',
        user: {
          id: 'U9EXT',
          name: 'ext',
          is_stranger: true,
          profile: { email: 'someone@partner.test' },
        },
      },
    };
    const result = await hook(ctxFor({ teamId: 'T0ACME' }), signed(stranger));
    expect(result.fragments.find((f) => f.field === 'email')).toMatchObject({ verified: false });
  });
});
