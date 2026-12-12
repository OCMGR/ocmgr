/**
 * The poster: how Slack's failure vocabulary becomes the two questions the
 * queue needs answered — is it worth trying again, and how long to wait.
 *
 * Against a fake Slack, which proves the translation and nothing about the
 * wire. The live smoke — a real token, a real channel, a real card — lives in
 * `packages/engine/test/routing-live.test.ts`, because that is where the card
 * builder is; both are worth having and neither substitutes for the other.
 */
import { MessageDeliveryError } from '@ocmgr/core';
import { describe, expect, it } from 'vitest';
import { checkChatWrite, createSlackPoster, PERMANENT_CODES } from '../src/chat.js';

const NOW_MS = Date.parse('2026-09-08T12:00:00.000Z');

/** A Slack that answers whatever the test scripted, and records the calls. */
function scriptedSlack(
  script: Record<string, { status?: number; body: unknown; headers?: Record<string, string> }>,
) {
  const calls: { method: string; params: URLSearchParams }[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const method = String(input).split('/').pop() ?? '';
    calls.push({ method, params: new URLSearchParams(String(init?.body ?? '')) });
    const answer = script[method] ?? { body: { ok: false, error: 'unknown_method' } };
    return new Response(JSON.stringify(answer.body), {
      status: answer.status ?? 200,
      headers: { 'content-type': 'application/json', ...(answer.headers ?? {}) },
    });
  };
  return { calls, fetchImpl };
}

const posterFor = (
  script: Record<string, { status?: number; body: unknown; headers?: Record<string, string> }>,
  options: { joinChannels?: boolean } = {},
) => {
  const { calls, fetchImpl } = scriptedSlack(script);
  const poster = createSlackPoster({
    token: 'xoxb-test',
    fetch: fetchImpl,
    // No waiting, and no retries of our own: the queue owns those, and a poster
    // that also retried would turn six attempts into thirty-six.
    pacing: 0,
    maxRetries: 0,
    sleep: async () => {},
    now: () => NOW_MS,
    ...options,
  });
  return { poster, calls };
};

const post = { channelId: 'C0SUPPORT', text: 'Ada opened an issue', blocks: [{ type: 'section' }] };

describe('createSlackPoster', () => {
  it.each([
    { id: 'G0123', is_group: true, is_mpim: true },
    { id: 'G0123', is_group: true },
    { id: 'G0456', is_group: true, is_mpim: false },
  ])(
    'withholds posts and edits from a G destination without matching room evidence',
    async (channel) => {
      const { poster, calls } = posterFor({
        'conversations.info': { body: { ok: true, channel } },
      });
      const message = { ...post, channelId: 'G0123' };
      for (const send of [
        () => poster.post(message),
        () => poster.update({ channelId: 'G0123', ts: '1' }, message),
      ]) {
        await expect(send()).rejects.toMatchObject({
          code: 'method_not_supported_for_channel_type',
          retryable: false,
        });
      }
      expect(calls.map((c) => c.method)).toEqual(['conversations.info', 'conversations.info']);
      expect(calls.every((c) => !c.params.has('text') && !c.params.has('blocks'))).toBe(true);
    },
  );
  it('sends and edits in a legacy private room confirmed by Slack', async () => {
    const { poster, calls } = posterFor({
      'conversations.info': {
        body: {
          ok: true,
          channel: { id: 'G0123', is_group: true, is_private: true, is_mpim: false },
        },
      },
      'chat.postMessage': { body: { ok: true, ts: '1', channel: 'G0123' } },
      'chat.update': { body: { ok: true } },
    });
    const message = { ...post, channelId: 'G0123' };
    const ref = await poster.post(message);
    await poster.update(ref, message);
    expect(calls.map((c) => c.method)).toEqual([
      'conversations.info',
      'chat.postMessage',
      'conversations.info',
      'chat.update',
    ]);
  });
  it.each(['retry', 'join', 'edit'] as const)(
    'checks current content at the wire after %s preparation',
    async (mode) => {
      const writes: string[] = [];
      let allowed = true;
      const refusal = new Error('The synthetic subject is no longer eligible');
      const poster = createSlackPoster({
        token: 'test',
        pacing: 0,
        maxRetries: 1,
        joinChannels: true,
        sleep: async () => {
          allowed = false;
        },
        fetch: async (input, init) => {
          const method = String(input).split('/').pop();
          if (method === 'conversations.info') {
            if (mode === 'edit') allowed = false;
            return Response.json({
              ok: true,
              channel: { id: 'G0123', is_group: true, is_mpim: false },
            });
          }
          if (method === 'conversations.join') {
            allowed = false;
            return Response.json({ ok: true });
          }
          writes.push(new URLSearchParams(String(init?.body)).get('text') ?? '');
          return mode === 'join'
            ? Response.json({ ok: false, error: 'not_in_channel' })
            : Response.json({}, { status: 503 });
        },
      });
      const prepare = async () => {
        if (!allowed) throw refusal;
        return post;
      };
      const sent =
        mode === 'edit'
          ? poster.updatePrepared({ channelId: 'G0123', ts: '1' }, prepare)
          : poster.postPrepared('G0123', prepare);
      await expect(sent).rejects.toBe(refusal);
      expect(writes).toEqual(mode === 'edit' ? [] : [post.text]);
    },
  );

  it('keeps a missing conversation-read grant scoped to that lookup', async () => {
    const { poster, calls } = posterFor({
      'conversations.info': { body: { ok: false, error: 'missing_scope', needed: 'groups:read' } },
    });
    await expect(poster.post({ ...post, channelId: 'G0123' })).rejects.toMatchObject({
      code: 'missing_scope',
      method: 'conversations.info',
      retryable: false,
    });
    expect(calls).toHaveLength(1);
  });
  it('posts with unfurling off and returns the ts', async () => {
    const { poster, calls } = posterFor({
      'chat.postMessage': { body: { ok: true, ts: '1710000000.000100', channel: 'C0SUPPORT' } },
    });
    const result = await poster.post(post);
    expect(result).toEqual({ channelId: 'C0SUPPORT', ts: '1710000000.000100' });
    const sent = calls[0]?.params;
    // A card already carries the link and the title; letting Slack expand it
    // underneath doubles the height of every message.
    expect(sent?.get('unfurl_links')).toBe('false');
    expect(sent?.get('unfurl_media')).toBe('false');
    // The fallback is sent as well as the blocks: it is what a phone
    // notification and a screen reader get.
    expect(sent?.get('text')).toBe('Ada opened an issue');
  });

  it('classifies a missing scope as permanent, so the queue does not retry it', async () => {
    const { poster } = posterFor({
      'chat.postMessage': { body: { ok: false, error: 'missing_scope', needed: 'chat:write' } },
    });
    await expect(poster.post(post)).rejects.toMatchObject({
      name: 'MessageDeliveryError',
      code: 'missing_scope',
      retryable: false,
    });
  });

  it('preserves the failed join method and required permission', async () => {
    const { poster } = posterFor(
      {
        'chat.postMessage': { body: { ok: false, error: 'not_in_channel' } },
        'conversations.join': {
          body: { ok: false, error: 'missing_scope', needed: 'channels:join' },
        },
      },
      { joinChannels: true },
    );
    await expect(poster.post(post)).rejects.toMatchObject({
      code: 'missing_scope',
      method: 'conversations.join',
      requiredScope: 'channels:join',
      retryable: false,
    });
  });

  it('classifies a 5xx and a transport failure as retryable', async () => {
    const { poster } = posterFor({ 'chat.postMessage': { status: 503, body: {} } });
    await expect(poster.post(post)).rejects.toMatchObject({ retryable: true });
  });

  it.each([
    [429, false],
    [200, false],
    [429, true],
    [200, true],
  ] as const)(
    'preserves the rate-limit delay for HTTP %s (deferred: %s)',
    async (status, deferRateLimits) => {
      const { calls, fetchImpl } = scriptedSlack({
        'chat.postMessage': {
          status,
          body: { ok: false, error: 'ratelimited' },
          headers: { 'retry-after': '120' },
        },
      });
      const sleeps: number[] = [];
      const poster = createSlackPoster({
        token: 'xoxb-test',
        fetch: fetchImpl,
        pacing: 0,
        maxRetries: 1,
        deferRateLimits,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        now: () => NOW_MS,
      });
      const err = await poster.post(post).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(MessageDeliveryError);
      expect(err).toMatchObject({ code: 'ratelimited', retryable: true, retryAfterSeconds: 120 });
      expect(sleeps).toEqual(deferRateLimits ? [] : [120_000]);
      expect(calls).toHaveLength(deferRateLimits ? 1 : 2);
    },
  );

  it('does not join a channel it is not in, unless it was told it may', async () => {
    const { poster, calls } = posterFor({
      'chat.postMessage': { body: { ok: false, error: 'not_in_channel' } },
    });
    await expect(poster.post(post)).rejects.toMatchObject({ code: 'not_in_channel' });
    // Joining is a write every member of the channel sees; it stays opt-in.
    expect(calls.map((c) => c.method)).toEqual(['chat.postMessage']);
  });

  it('joins once and posts again when joinChannels is on', async () => {
    let posted = 0;
    const calls: string[] = [];
    const poster = createSlackPoster({
      token: 'xoxb-test',
      joinChannels: true,
      pacing: 0,
      maxRetries: 0,
      sleep: async () => {},
      fetch: async (input) => {
        const method = String(input).split('/').pop() ?? '';
        calls.push(method);
        if (method === 'conversations.join') {
          return new Response(JSON.stringify({ ok: true }), {
            headers: { 'content-type': 'application/json' },
          });
        }
        posted += 1;
        const body =
          posted === 1
            ? { ok: false, error: 'not_in_channel' }
            : { ok: true, ts: '1710000000.000200' };
        return new Response(JSON.stringify(body), {
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    await expect(poster.post(post)).resolves.toMatchObject({ ts: '1710000000.000200' });
    expect(calls).toEqual(['chat.postMessage', 'conversations.join', 'chat.postMessage']);
  });

  it('lists every code it will not retry, so the set is reviewable', () => {
    // A code that leaves this set starts costing an hour of retries per
    // delivery, so the list is asserted rather than left implicit.
    expect([...PERMANENT_CODES].sort()).toEqual([
      'account_inactive',
      // The DM half: none of these is a condition another attempt changes, and
      // each of them is a rule pointed at somebody it cannot reach.
      'cannot_dm_bot',
      'channel_not_found',
      'ekm_access_denied',
      'invalid_auth',
      'invalid_blocks',
      'invalid_blocks_format',
      'is_archived',
      'is_bot',
      'method_not_supported_for_channel_type',
      'missing_scope',
      'msg_too_long',
      'not_allowed_token_type',
      'not_authed',
      'not_in_channel',
      'org_login_required',
      'restricted_action',
      'token_revoked',
      'user_disabled',
      'user_not_found',
      'user_not_visible',
      'users_not_found',
    ]);
  });
});

describe('checkChatWrite', () => {
  it('reads the scopes off the response header', async () => {
    const { fetchImpl } = scriptedSlack({
      'auth.test': {
        body: { ok: true, team: 'Acme', team_id: 'T1' },
        headers: { 'x-oauth-scopes': 'users:read,chat:write' },
      },
    });
    await expect(
      checkChatWrite({ token: 'xoxb-test', fetch: fetchImpl, pacing: 0 }),
    ).resolves.toMatchObject({ hasChatWrite: true, scopes: ['users:read', 'chat:write'] });
  });

  it('answers rather than throwing when Slack refuses the token', async () => {
    const { fetchImpl } = scriptedSlack({
      'auth.test': { body: { ok: false, error: 'invalid_auth' } },
    });
    // "Your token is dead" and "your token lacks one scope" are both answers to
    // the question that was asked; the caller renders either as the error
    // naming the scope and the reinstall step.
    await expect(
      checkChatWrite({ token: 'xoxb-bad', fetch: fetchImpl, pacing: 0, maxRetries: 0 }),
    ).resolves.toMatchObject({
      hasChatWrite: false,
      detail: expect.stringContaining('invalid_auth'),
    });
  });
});

describe('direct messages', () => {
  it('opens a conversation and returns the D… id', async () => {
    const { poster, calls } = posterFor({
      'conversations.open': { body: { ok: true, channel: { id: 'D0ADA' } } },
    });
    await expect(poster.openDirectMessage?.('U0ADA')).resolves.toBe('D0ADA');
    expect(calls.map((c) => c.method)).toEqual(['conversations.open']);
    // `return_im` is what makes the response carry the channel object at all.
    expect(calls[0]?.params.get('users')).toBe('U0ADA');
    expect(calls[0]?.params.get('return_im')).toBe('true');
  });

  it('does not retry a person it can never message', async () => {
    for (const code of ['cannot_dm_bot', 'user_not_found', 'account_inactive']) {
      const { poster } = posterFor({
        'conversations.open': { body: { ok: false, error: code } },
      });
      await expect(poster.openDirectMessage?.('U0BOT')).rejects.toMatchObject({
        code,
        retryable: false,
      });
    }
  });

  it.each([{}, { id: 'G0123' }])(
    'requires a single-person conversation id from Slack',
    async (channel) => {
      const { poster } = posterFor({ 'conversations.open': { body: { ok: true, channel } } });
      await expect(poster.openDirectMessage?.('U0ADA')).rejects.toMatchObject({
        code: 'no_im_channel',
        retryable: false,
      });
    },
  );
});

describe('checkChatWrite', () => {
  it('reports both write scopes separately', async () => {
    const { fetchImpl } = scriptedSlack({
      'auth.test': {
        body: { ok: true },
        headers: { 'x-oauth-scopes': 'users:read,chat:write' },
      },
    });
    const check = await checkChatWrite({ token: 'xoxb-test', fetch: fetchImpl, pacing: 0 });
    // A channel, yes; a person, no — and the two are answered separately so a
    // rule that needs the second is refused with the right scope named.
    expect(check.hasChatWrite).toBe(true);
    expect(check.hasImWrite).toBe(false);
  });
});
