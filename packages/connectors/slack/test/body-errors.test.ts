/**
 * A body over the byte limit, or one that stalls past the read deadline, is
 * neither invalid JSON nor a Slack error: the first is
 * `response_too_large`, the second a transport failure retried as one.
 */
import { afterEach, expect, it, vi } from 'vitest';
import { SlackApiError, SlackClient } from '../src/api-client.js';

afterEach(() => {
  vi.useRealTimers();
});

function endless(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    pull(c) {
      c.enqueue(new Uint8Array(1024 * 1024));
    },
  });
}

it('reports a 9 MiB body as response_too_large, not invalid_json, and does not retry it', async () => {
  let calls = 0;
  const client = new SlackClient({
    token: 'xoxb-test',
    pacing: 0,
    sleep: async () => {},
    fetch: async () => {
      calls += 1;
      return new Response(endless(), { headers: { 'content-type': 'application/json' } });
    },
  });
  const failure = await client.call('users.list').catch((e: unknown) => e);
  expect(failure).toBeInstanceOf(SlackApiError);
  expect((failure as SlackApiError).code).toBe('response_too_large');
  expect(calls).toBe(1);
});

it('retries a body that stalls past the deadline, then reports it as network', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let calls = 0;
  const sleeps: number[] = [];
  const client = new SlackClient({
    token: 'xoxb-test',
    pacing: 0,
    maxRetries: 1,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    fetch: async () => {
      calls += 1;
      return new Response(new ReadableStream<Uint8Array>());
    },
  });
  const failure = client.call('users.list').catch((e: unknown) => e);
  await vi.advanceTimersByTimeAsync(30_000);
  await vi.advanceTimersByTimeAsync(30_000);
  const error = await failure;
  expect(error).toBeInstanceOf(SlackApiError);
  expect((error as SlackApiError).code).toBe('network');
  expect(calls).toBe(2);
  expect(sleeps).toEqual([2000]);
});

it('still calls a body that is not JSON invalid_json', async () => {
  const client = new SlackClient({
    token: 'xoxb-test',
    pacing: 0,
    fetch: async () => new Response('<html>login</html>'),
  });
  await expect(client.call('users.list')).rejects.toThrow('invalid_json');
});

it('refuses redirects on Slack posts and returns a fixed transport error', async () => {
  const transport = vi.fn<typeof fetch>().mockRejectedValue(new Error('fixture transport detail'));
  const client = new SlackClient({ token: 'fixture', fetch: transport, maxRetries: 0 });
  await expect(client.call('chat.postMessage', { text: 'fixture' })).rejects.toMatchObject({
    code: 'network',
    message: 'Slack chat.postMessage failed: network',
  });
  expect(transport).toHaveBeenCalledWith(
    'https://slack.com/api/chat.postMessage',
    expect.objectContaining({ redirect: 'error' }),
  );
});

it('keeps only known Slack error codes and required scopes in verification errors', async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ ok: false, error: 'fixture_detail' }))
    .mockResolvedValueOnce(
      Response.json({
        ok: false,
        error: 'missing_scope',
        needed: 'users:read,fixture_detail',
        provided: 'fixture_detail',
      }),
    );
  const client = new SlackClient({ token: 'fixture', fetch, pacing: 0 });
  await expect(client.call('auth.test')).rejects.toMatchObject({
    message: 'Slack auth.test failed: unknown_error',
    code: 'unknown_error',
  });
  await expect(client.call('auth.test')).rejects.toMatchObject({
    message: 'Slack auth.test failed: missing_scope (needs users:read)',
    needed: 'users:read',
    provided: undefined,
  });
});

it.each(['breaks off', 'stalls'] as const)(
  'sends a message once when the answer %s: Slack can have posted it',
  async (how) => {
    if (how === 'stalls') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const calls: string[] = [];
    const client = new SlackClient({
      token: 'xoxb-test',
      pacing: 0,
      sleep: async () => {},
      fetch: async (input) => {
        calls.push(String(input).split('/').pop() ?? '');
        return new Response(
          new ReadableStream({
            pull: (body) =>
              how === 'stalls' ? new Promise(() => {}) : body.error(new TypeError('terminated')),
          }),
        );
      },
    });
    const failure = client.call('chat.postMessage', { channel: 'C1' }).catch((e: unknown) => e);
    if (how === 'stalls') await vi.advanceTimersByTimeAsync(31_000);
    expect(await failure).toMatchObject({ name: 'SlackApiError', code: 'invalid_json' });
    expect(calls).toEqual(['chat.postMessage']);
  },
);
