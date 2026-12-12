import { describe, expect, it, vi } from 'vitest';
import { requestJsonWithRetries } from '../src/transport.js';
import { JudgmentError } from '../src/types.js';

describe('response body timeouts', () => {
  it.each([429, 503])('does not wait for stalled cleanup of HTTP %i', async (status) => {
    const request = requestJsonWithRetries(
      'POST',
      'https://api.typesafe.ai',
      '/v1/systemone',
      'k',
      {},
      {
        timeoutMs: 5,
        sleep: async () => {},
        fetch: async () =>
          new Response(new ReadableStream({ cancel: () => new Promise(() => {}) }), {
            status,
            headers: { 'retry-after': '7' },
          }),
      },
    ).catch((error: unknown) => error);
    const outcome = await Promise.race([
      request,
      new Promise((resolve) => setTimeout(() => resolve('cleanup still pending'), 100)),
    ]);
    expect(outcome).toMatchObject({
      kind: status === 429 ? 'rate_limit' : 'http',
      status,
      retryAfterSeconds: 7,
      refundable: status === 503,
    });
  });
  it.each([false, true])('retries an aborted body read (recovery: %s)', async (recovers) => {
    const sleep = vi.fn(async () => {});
    let calls = 0;
    const fetchBody: typeof fetch = async (_url, init) => {
      calls += 1;
      if (recovers && calls === 2) return new Response('\uFEFF{"ok":true}');
      const signal = init?.signal;
      if (!signal) throw new Error('missing timeout signal');
      // Headers arrived, but the body stalls until the attempt times out.
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{'));
            signal.addEventListener('abort', () => controller.error(signal.reason), {
              once: true,
            });
          },
        }),
      );
    };
    const request = requestJsonWithRetries(
      'POST',
      'https://api.typesafe.ai',
      '/v1/systemone',
      'k',
      {},
      { fetch: fetchBody, timeoutMs: 10, sleep },
    );
    if (recovers) {
      await expect(request).resolves.toEqual({ ok: true });
    } else {
      await expect(request).rejects.toMatchObject({
        name: 'JudgmentError',
        kind: 'network',
        message: new JudgmentError('network').message,
      });
    }
    expect(calls).toBe(2);
    expect(sleep).toHaveBeenCalledExactlyOnceWith(1000);
  });

  it('does not retry malformed JSON when no timeout occurred', async () => {
    const fetchBody = vi.fn<typeof fetch>(async () => new Response('{'));
    await expect(
      requestJsonWithRetries(
        'POST',
        'https://api.typesafe.ai',
        '/v1/systemone',
        'k',
        {},
        {
          fetch: fetchBody,
        },
      ),
    ).rejects.toMatchObject({ kind: 'invalid_response' });
    expect(fetchBody).toHaveBeenCalledTimes(1);
  });

  it('keeps a 429 and its Retry-After when the timeout fires while the body is cancelled', async () => {
    const sleep = vi.fn(async () => {});
    let calls = 0;
    const fetch429: typeof fetch = async (_url, init) => {
      calls += 1;
      const signal = init?.signal;
      if (!signal) throw new Error('missing timeout signal');
      // The status and header arrived; cancelling the body does not finish
      // until the attempt's timer aborts it.
      const body = new ReadableStream({
        cancel: () =>
          new Promise<void>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          }),
      });
      return new Response(body, { status: 429, headers: { 'retry-after': '7' } });
    };
    const request = requestJsonWithRetries(
      'POST',
      'https://api.typesafe.ai',
      '/v1/systemone',
      'k',
      {},
      { fetch: fetch429, timeoutMs: 10, sleep },
    );
    await expect(request).rejects.toMatchObject({
      name: 'JudgmentError',
      kind: 'rate_limit',
      status: 429,
      retryAfterSeconds: 7,
    });
    expect(calls).toBe(2);
    // The wait is the header's seven seconds, not the one-second default a
    // network failure would have been given.
    expect(sleep).toHaveBeenCalledExactlyOnceWith(7000);
  });
});

/**
 * A call the provider never answered, or answered with a 5xx, gives its unit
 * of the cap back; other answers keep the charge. The transport is where
 * "answered" is known.
 */
describe('which failures are refundable', () => {
  const call = (fetcher: typeof fetch, apiKey = 'k') =>
    requestJsonWithRetries(
      'POST',
      'https://api.typesafe.ai',
      '/v1/systemone',
      apiKey,
      {},
      {
        fetch: fetcher,
        timeoutMs: 50,
        sleep: async () => {},
      },
    );

  it('refunds a connection that never answered', async () => {
    await expect(
      call(async () => {
        throw new TypeError('fetch failed');
      }),
    ).rejects.toMatchObject({ kind: 'network', refundable: true });
  });

  it('refunds a timeout before any response arrived', async () => {
    const hang: typeof fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    await expect(call(hang)).rejects.toMatchObject({ kind: 'network', refundable: true });
  });

  it('refunds a 5xx', async () => {
    await expect(
      call(async () => Response.json({ error: 'down' }, { status: 503 })),
    ).rejects.toMatchObject({ kind: 'http', status: 503, refundable: true });
  });

  it('refunds a request that never left for want of a key', async () => {
    await expect(call(async () => Response.json({}), '')).rejects.toMatchObject({
      refundable: true,
    });
  });

  it.each([
    ['a 400', () => Response.json({ error: 'bad' }, { status: 400 }), 'http'],
    ['a 429', () => Response.json({}, { status: 429 }), 'rate_limit'],
    ['an unparseable 200', () => new Response('{'), 'invalid_response'],
  ])('charges %s', async (_name, respond, kind) => {
    await expect(call(async () => respond())).rejects.toMatchObject({ kind, refundable: false });
  });

  it('charges a timeout after the response had started', async () => {
    const stall: typeof fetch = async (_url, init) =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{'));
            init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason), {
              once: true,
            });
          },
        }),
      );
    await expect(call(stall)).rejects.toMatchObject({ kind: 'network', refundable: false });
  });

  it('charges a call one of whose attempts was answered', async () => {
    let n = 0;
    const answeredThenDropped: typeof fetch = async () => {
      n += 1;
      if (n === 1) return Response.json({}, { status: 429 });
      throw new TypeError('fetch failed');
    };
    await expect(call(answeredThenDropped)).rejects.toMatchObject({
      kind: 'network',
      refundable: false,
    });
    let m = 0;
    const failedThenDropped: typeof fetch = async () => {
      m += 1;
      if (m === 1) return Response.json({}, { status: 503 });
      throw new TypeError('fetch failed');
    };
    await expect(call(failedThenDropped)).rejects.toMatchObject({
      kind: 'network',
      refundable: true,
    });
  });
});
