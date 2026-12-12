/**
 * egressFetch end to end with real transports: a WHATWG
 * `Request` input, the global (Node-bundled) fetch and this package's undici
 * fetch under deny, and an injected lookup in place of DNS.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fetch as undiciFetch } from 'undici';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  configureEgress,
  egressFetch,
  type LookupLike,
  MAX_BUFFERED_REQUEST_BYTES,
  pinnedDispatcherFor,
  policyFetch,
} from '../src/index.js';

const npmFetch = undiciFetch as unknown as typeof fetch;
let server: Server;
let port: number;
const seen: {
  method: string;
  host: string;
  body: string;
  header: string;
  length: string | undefined;
  encoding: string | undefined;
}[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      seen.push({
        method: String(req.method),
        host: String(req.headers.host),
        body,
        header: String(req.headers['x-probe']),
        length: req.headers['content-length'],
        encoding: req.headers['transfer-encoding'],
      });
      if (req.url === '/moved') {
        res.writeHead(302, { location: '/ok' });
        res.end();
        return;
      }
      res.setHeader('content-type', 'application/json');
      res.end('{"ok":true}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});
afterEach(() => {
  seen.length = 0;
  configureEgress('allow');
});

it.each([
  ['the global fetch', () => globalThis.fetch],
  ["this package's undici fetch", () => npmFetch],
])('pins public.test to 127.0.0.1 through %s, and refuses its redirects', async (_name, get) => {
  const nativeFetch = get();
  const dispatcher = pinnedDispatcherFor(['127.0.0.1'], nativeFetch);
  try {
    const response = await nativeFetch(`http://public.test:${port}/ok`, {
      redirect: 'error',
      dispatcher,
    } as unknown as RequestInit);
    await expect(response.json()).resolves.toEqual({ ok: true });
    expect(seen.at(-1)?.host).toBe(`public.test:${port}`);
    await expect(
      nativeFetch(`http://public.test:${port}/moved`, {
        redirect: 'error',
        dispatcher,
      } as unknown as RequestInit),
    ).rejects.toThrow();
    expect(seen.map((s) => s.host)).not.toContain(undefined);
  } finally {
    await dispatcher.destroy();
  }
});

it("takes a WHATWG Request apart for this package's undici fetch", async () => {
  const request = new Request(`http://127.0.0.1:${port}/ok`, {
    method: 'POST',
    headers: { 'x-probe': 'from-request' },
    body: 'payload',
  });
  const response = await egressFetch('allow', npmFetch)(request);
  await expect(response.json()).resolves.toEqual({ ok: true });
  expect(seen.at(-1)).toMatchObject({ method: 'POST', body: 'payload', header: 'from-request' });
  // policyFetch is the same transport under the default allow policy.
  await (await policyFetch(new Request(`http://127.0.0.1:${port}/ok`))).arrayBuffer();
  expect(seen.at(-1)?.method).toBe('GET');
});

it('under deny, a Request to an admitted origin still refuses redirects, on either fetch', async () => {
  const origin = `http://127.0.0.1:${port}`;
  configureEgress('deny', { admit: { events: origin } });
  for (const nativeFetch of [globalThis.fetch, npmFetch]) {
    const events = egressFetch('deny', nativeFetch, { site: 'events' });
    const response = await events(
      new Request(`${origin}/ok`, { method: 'PUT', headers: { 'x-probe': 'p' }, body: 'b' }),
    );
    await expect(response.json()).resolves.toEqual({ ok: true });
    expect(seen.at(-1)).toMatchObject({ method: 'PUT', body: 'b', header: 'p' });
    await expect(events(new Request(`${origin}/moved`))).rejects.toThrow();
  }
});

it('under deny, resolves through the injected lookup and classifies its answers', async () => {
  const lookup = vi.fn<LookupLike>(async () => ['127.0.0.1']);
  const native = vi.fn<typeof fetch>();
  await expect(
    egressFetch('deny', native, { lookup })(`http://public.test:${port}/ok`),
  ).rejects.toThrow('denied');
  expect(lookup).toHaveBeenCalledWith('public.test');
  expect(native).not.toHaveBeenCalled();
});

it.each([
  ['the global fetch', () => globalThis.fetch],
  ["this package's undici fetch", () => npmFetch],
])(
  'under deny, drives %s with the checked URL, the Request fields and its pinned dispatcher',
  async (_name, get) => {
    const lookup = vi.fn<LookupLike>(async () => ['1.1.1.1']);
    const real = get();
    // The dispatcher pins public.test to 1.1.1.1, which a test cannot reach. An
    // IP-literal URL never consults the pin, so re-aiming only the URL at the
    // local server still sends the request through the very dispatcher
    // egressFetch built, which the bundled fetch must accept.
    const native = vi.fn<typeof fetch>((input, init) =>
      real(String(input).replace('http://public.test', `http://127.0.0.1:${port}`), init),
    );
    const response = await egressFetch('deny', native, { lookup })(
      new Request('http://public.test/ok', {
        method: 'POST',
        headers: { 'x-probe': 'p' },
        body: 'b',
      }),
    );
    await expect(response.json()).resolves.toEqual({ ok: true });
    expect(lookup).toHaveBeenCalledWith('public.test', expect.any(AbortSignal));
    expect(native.mock.calls[0]?.[0]).toBe('http://public.test/ok');
    expect(native.mock.calls[0]?.[1]).toMatchObject({
      redirect: 'error',
      dispatcher: expect.anything(),
    });
    expect(seen.at(-1)).toMatchObject({ method: 'POST', body: 'b', header: 'p' });
    await expect(
      egressFetch('deny', native, { lookup })('http://public.test/moved'),
    ).rejects.toThrow();
  },
);

describe('a Request body keeps its length', () => {
  const fetches = [
    ['the global fetch', () => globalThis.fetch],
    ["this package's undici fetch", () => npmFetch],
  ] as const;
  const origin = () => `http://127.0.0.1:${port}`;
  const policies = [
    ['allow', (nativeFetch: typeof fetch) => egressFetch('allow', nativeFetch)],
    [
      'deny, admitted',
      (nativeFetch: typeof fetch) => {
        configureEgress('deny', { admit: { events: origin() } });
        return egressFetch('deny', nativeFetch, { site: 'events' });
      },
    ],
    [
      'deny, pinned',
      (nativeFetch: typeof fetch) =>
        egressFetch(
          'deny',
          (input, init) => nativeFetch(String(input).replace('http://public.test', origin()), init),
          { lookup: async () => ['1.1.1.1'] },
        ),
    ],
  ] as const;

  const cases: [string, string, () => typeof fetch, (f: typeof fetch) => typeof fetch][] =
    fetches.flatMap(([name, get]) =>
      policies.map(
        ([policy, make]): [
          string,
          string,
          () => typeof fetch,
          (f: typeof fetch) => typeof fetch,
        ] => [policy, name, get, make],
      ),
    );
  it.each(cases)(
    'under %s, %s sends Content-Length, not chunked',
    async (policy, _name, get, make) => {
      const url = policy === 'deny, pinned' ? 'http://public.test/ok' : `${origin()}/ok`;
      const body = JSON.stringify({ topic: 'member.created', data: { id: 'm-1' } });
      const response = await make(get())(
        new Request(url, { method: 'POST', headers: { 'x-probe': 'len' }, body }),
      );
      await response.arrayBuffer();
      expect(seen.at(-1)).toMatchObject({
        method: 'POST',
        body,
        header: 'len',
        length: String(Buffer.byteLength(body)),
        encoding: undefined,
      });
    },
  );

  it('an init body still replaces the request body', async () => {
    const response = await egressFetch('allow', npmFetch)(
      new Request(`${origin()}/ok`, { method: 'POST', body: 'from-request' }),
      { body: 'from-init' },
    );
    await response.arrayBuffer();
    expect(seen.at(-1)).toMatchObject({ body: 'from-init', length: '9' });
  });

  it('an explicit null init signal disconnects the original Request signal', async () => {
    const request = new Request(`${origin()}/ok`, {
      method: 'POST',
      body: 'payload',
      signal: AbortSignal.abort(new Error('old request cancelled')),
    });
    const response = await egressFetch('allow', npmFetch)(request, { signal: null });
    await response.arrayBuffer();
    expect(seen.at(-1)?.body).toBe('payload');
  });

  it('a body past the bound is still delivered whole, as a stream', async () => {
    const body = 'x'.repeat(MAX_BUFFERED_REQUEST_BYTES + 10);
    const response = await egressFetch(
      'allow',
      npmFetch,
    )(new Request(`${origin()}/ok`, { method: 'POST', body }));
    await response.arrayBuffer();
    expect(seen.at(-1)?.body.length).toBe(body.length);
    expect(seen.at(-1)?.encoding).toBe('chunked');
  });
});

describe('the destination is decided before a Request body is read', () => {
  /** A body stream that records whether anything pulled on it, and never ends. */
  function recordingBody() {
    const state = { pulled: false, cancelled: false };
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          state.pulled = true;
          controller.enqueue(new TextEncoder().encode('chunk'));
          // Never closes: a body of unknown length that outlives the bound.
          return new Promise(() => undefined);
        },
        cancel() {
          state.cancelled = true;
        },
        // No eager pull: only a reader asking for the body counts as reading it.
      },
      { highWaterMark: 0 },
    );
    return { state, body };
  }
  const streamed = (url: string, body: ReadableStream<Uint8Array>, signal?: AbortSignal) =>
    new Request(url, { method: 'POST', body, duplex: 'half', signal } as RequestInit);

  it('a refused private destination costs no body read', async () => {
    const native = vi.fn<typeof fetch>();
    const { state, body } = recordingBody();
    await expect(
      egressFetch('deny', native)(streamed('http://127.0.0.1:9/ok', body)),
    ).rejects.toThrow('denied');
    expect(state.pulled).toBe(false);
    expect(native).not.toHaveBeenCalled();
  });

  it('a name resolving to a private address costs no body read either', async () => {
    const native = vi.fn<typeof fetch>();
    const { state, body } = recordingBody();
    await expect(
      egressFetch('deny', native, { lookup: async () => ['10.0.0.1'] })(
        streamed('http://public.test/ok', body),
      ),
    ).rejects.toThrow('denied');
    expect(state.pulled).toBe(false);
  });

  it("the request's signal ends a pre-read that would otherwise never finish", async () => {
    const native = vi.fn<typeof fetch>();
    const { state, body } = recordingBody();
    const controller = new AbortController();
    const pending = egressFetch('deny', native, { lookup: async () => ['1.1.1.1'] })(
      streamed('http://public.test/ok', body, controller.signal),
    );
    setTimeout(() => controller.abort(new Error('caller gave up')), 20);
    await expect(pending).rejects.toThrow('caller gave up');
    expect(state.pulled).toBe(true);
    expect(state.cancelled).toBe(true);
    expect(native).not.toHaveBeenCalled();
  });

  it('a Request whose body was already read is named as such', async () => {
    const request = new Request(`http://127.0.0.1:${port}/ok`, { method: 'POST', body: 'b' });
    await request.text();
    await expect(egressFetch('allow', npmFetch)(request)).rejects.toThrow(
      'Request body already used',
    );
  });
});
