import { describe, expect, it } from 'vitest';
import { EnrichmentKey, linkedin, mappedResult, providerRequest } from '../src/index.js';

describe('bounded enrichment transport', () => {
  it('decodes a JSON response with a UTF-8 byte-order mark', async () => {
    const request = providerRequest(
      'https://provider.test',
      '/person',
      'secret',
      { method: 'GET' },
      {
        fetch: async () => new Response('\uFEFF{"name":"Ada"}'),
      },
    );
    await expect(request).resolves.toMatchObject({ status: 200, body: { name: 'Ada' } });
  });
  it.each([401, 404, 429, 500])(
    'does not wait for stalled cleanup of an HTTP %i response',
    async (status) => {
      const request = providerRequest(
        'https://provider.test',
        '/person',
        'secret',
        { method: 'GET' },
        {
          timeoutMs: 5,
          fetch: async () =>
            new Response(new ReadableStream({ cancel: () => new Promise(() => {}) }), {
              status,
              headers: { 'retry-after': '120' },
            }),
        },
      ).then(
        (value) => value,
        (error: unknown) => error,
      );
      const outcome = await Promise.race([
        request,
        new Promise((resolve) => setTimeout(() => resolve('cleanup still pending'), 100)),
      ]);
      expect(outcome).toMatchObject(
        status === 404
          ? { status: 404, body: null }
          : status === 429
            ? { kind: 'rate_limit', status, retryAfterSeconds: 120 }
            : { kind: 'http', status },
      );
    },
  );
  it('accepts strong lookup keys only and drops unknown fields', () => {
    expect(
      EnrichmentKey.safeParse({ kind: 'linkedin', value: 'https://evil.test/in/person' }).success,
    ).toBe(false);
    expect(mappedResult({ title: 'Engineer', employees: 100 })).toEqual({
      fragments: [{ field: 'title', value: 'Engineer' }],
    });
    expect(mappedResult({ title: 'bad\0value' })).toBeNull();
  });
  it('canonicalises an absolute DNS name in LinkedIn lookup keys and provider results', () => {
    const url = 'https://WWW.LinkedIn.com./in/ada';
    const canonical = 'https://www.linkedin.com/in/ada';
    expect(linkedin(url)).toBe(canonical);
    expect(linkedin('linkedin.com./in/ada?ref=https://example.com')).toBe(canonical);
    expect(mappedResult({ url, employees: 70 }, 'acme.test.')).toEqual({
      organisationDomain: 'acme.test',
      fragments: [
        { field: 'url', value: canonical },
        { field: 'employees', value: '70' },
      ],
    });
  });
  it.each([
    'https://www.linkedin.com../in/ada',
    'https://linkedin.com.example./in/ada',
    'https://user@linkedin.com./in/ada',
    'httpx://linkedin.com./in/ada',
  ])('rejects an invalid LinkedIn profile URL %s', (url) => {
    expect(linkedin(url)).toBeUndefined();
  });
  it('bounds the encoded LinkedIn URL without losing other profile fields', () => {
    const prefix = 'https://www.linkedin.com/in/';
    const slug = '河'.repeat(224);
    const limit = slug + 'a'.repeat(2048 - prefix.length - encodeURIComponent(slug).length);
    expect(linkedin(prefix + limit)).toHaveLength(2048);
    const url = `${prefix}${limit}a`;
    expect(mappedResult({ url, title: 'Engineer' })).toEqual({
      fragments: [{ field: 'title', value: 'Engineer' }],
    });
    expect(mappedResult({ url })).toBeNull();
  });
  it('uses the same DNS key and provider evidence for Unicode and punycode company names', () => {
    const ascii = 'xn--r8jz45g.xn--zckzah';
    for (const name of [ascii, '例え.テスト', '例え.xn--zckzah']) {
      expect(EnrichmentKey.parse({ kind: 'domain', value: name }).value).toBe(ascii);
      expect(mappedResult({ employees: 70 }, `https://www.${name}./`)).toEqual({
        organisationDomain: ascii,
        fragments: [{ field: 'employees', value: '70' }],
      });
    }
  });
  it('matches an employer lookup and headcount across ignored marks and a DNS root', () => {
    const raw = 'ac\u00adme.test。';
    expect(EnrichmentKey.parse({ kind: 'domain', value: raw }).value).toBe('acme.test');
    expect(mappedResult({ employees: 70 }, raw)?.organisationDomain).toBe('acme.test');
    const longest = [...Array(3).fill('a'.repeat(63)), 'b'.repeat(61)].join('.');
    expect(EnrichmentKey.parse({ kind: 'domain', value: `${longest}.` }).value).toBe(longest);
    expect(EnrichmentKey.parse({ kind: 'domain', value: `\u00ad${longest}。` }).value).toBe(
      longest,
    );
  });
  it.each([
    ['l·l.cat', 'xn--ll-0ea.cat'],
    ['شرکت\u200cها.ir', 'xn--mgbful1ht1aw53l.ir'],
    ['उत्\u200dतर.in', 'xn--p1b8ca2cxiy96l.in'],
  ])('uses the same IDNA key for %s in a lookup and provider answer', (name, ascii) => {
    expect(EnrichmentKey.parse({ kind: 'domain', value: name }).value).toBe(ascii);
    expect(mappedResult({ employees: 70 }, name)?.organisationDomain).toBe(ascii);
  });
  it.each(['acme.test/path', 'acme.test?query', 'acme.test#part', '%61cme.test', 'acme.test:80'])(
    'rejects URL syntax in the bare employer lookup key %s',
    (value) => expect(EnrichmentKey.safeParse({ kind: 'domain', value }).success).toBe(false),
  );
  it.each([
    'acme.test..',
    'a\u200db.cat',
    'https://user@acme.test./',
    'acme.xn--a',
    'xn--a.example',
    '127.0.0.1',
    '[::1]',
    'gmail.com',
    'ｇｍａｉｌ.com',
    `${'a'.repeat(64)}.test.`,
    Array(5).fill('a'.repeat(63)).join('.'),
  ])('drops a headcount with an invalid company domain %s', (domain) => {
    expect(EnrichmentKey.safeParse({ kind: 'domain', value: domain }).success).toBe(false);
    expect(mappedResult({ employees: 70 }, domain)).toBeNull();
  });
  it('classifies network, 4xx and rate limits without reflecting provider secrets', async () => {
    const request = (fetcher: typeof fetch) =>
      providerRequest(
        'https://provider.test',
        '/person',
        'secret',
        { method: 'GET' },
        { fetch: fetcher },
      );
    await expect(
      request(async () => {
        throw new Error('secret');
      }),
    ).rejects.toMatchObject({ kind: 'network' });
    await expect(
      request(async () => new Response('secret', { status: 401 })),
    ).rejects.toMatchObject({ kind: 'http', status: 401 });
    await expect(
      request(
        async () => new Response('secret', { status: 429, headers: { 'retry-after': '120' } }),
      ),
    ).rejects.toMatchObject({ kind: 'rate_limit', retryAfterSeconds: 120 });
  });
  it('never follows a redirect or reads an unbounded response', async () => {
    await expect(
      providerRequest(
        'https://provider.test',
        '/person',
        'secret',
        { method: 'GET' },
        {
          fetch: async (_u, init) => {
            expect(init?.redirect).toBe('manual');
            return new Response(null, { status: 302, headers: { location: 'https://evil.test' } });
          },
        },
      ),
    ).rejects.toMatchObject({ kind: 'http', status: 302 });
    await expect(
      providerRequest(
        'https://provider.test',
        '/person',
        'secret',
        { method: 'GET' },
        { fetch: async () => new Response('x'.repeat(1024 * 1024 + 1)) },
      ),
    ).rejects.toMatchObject({ kind: 'invalid_response' });
  });
  it.each(['interrupted', 'timeout', 'malformed'] as const)(
    'classifies a successful response with a %s body as invalid, not refundable network failure',
    async (failure) => {
      await expect(
        providerRequest(
          'https://provider.test',
          '/person',
          'secret',
          { method: 'GET' },
          {
            timeoutMs: 5,
            fetch: async (_url, init) => {
              if (failure === 'malformed') return new Response('{"private":');
              return new Response(
                new ReadableStream<Uint8Array>({
                  start(controller) {
                    controller.enqueue(new TextEncoder().encode('{"private":'));
                    if (failure === 'timeout') {
                      init?.signal?.addEventListener('abort', () =>
                        controller.error(new Error('secret timeout')),
                      );
                    }
                  },
                  pull(controller) {
                    if (failure === 'interrupted')
                      controller.error(new Error('secret socket error'));
                  },
                }),
                { status: 200 },
              );
            },
          },
        ),
      ).rejects.toMatchObject({
        kind: 'invalid_response',
        message: 'Enrichment provider returned an invalid response',
      });
    },
  );
  it.each([401, 429, 500])(
    'retains HTTP %i classification even when body cancellation fails',
    async (status) => {
      await expect(
        providerRequest(
          'https://provider.test',
          '/person',
          'secret',
          { method: 'GET' },
          {
            fetch: async () =>
              new Response(
                new ReadableStream({
                  cancel() {
                    throw new Error('secret cleanup error');
                  },
                }),
                { status, headers: { 'retry-after': '120' } },
              ),
          },
        ),
      ).rejects.toMatchObject(
        status === 429
          ? { kind: 'rate_limit', status, retryAfterSeconds: 120 }
          : { kind: 'http', status },
      );
    },
  );
  it.each([
    { method: 'GET', status: 404 },
    { method: 'HEAD', status: 200 },
  ] as const)('preserves $method $status with an errored body', async ({ method, status }) => {
    const headers = new Headers({ 'x-request-id': 'known-outcome' });
    await expect(
      providerRequest(
        'https://provider.test',
        '/person',
        'secret',
        { method },
        {
          fetch: async () =>
            new Response(
              new ReadableStream({
                start(controller) {
                  controller.error(new Error('secret body error'));
                },
              }),
              { status, headers },
            ),
        },
      ),
    ).resolves.toEqual({ status, body: null, headers });
  });
  it('returns 404 misses without parsing the body', async () => {
    await expect(
      providerRequest(
        'https://provider.test',
        '/person',
        'secret',
        { method: 'GET' },
        {
          fetch: async () => new Response('not JSON', { status: 404 }),
        },
      ),
    ).resolves.toMatchObject({ status: 404, body: null });
  });
  it('aborts a stalled provider', async () => {
    await expect(
      providerRequest(
        'https://provider.test',
        '/person',
        'secret',
        { method: 'GET' },
        {
          timeoutMs: 5,
          fetch: async (_u, init) =>
            new Promise((_resolve, reject) =>
              init?.signal?.addEventListener('abort', () => reject(new Error('timeout'))),
            ),
        },
      ),
    ).rejects.toMatchObject({ kind: 'network' });
  });
});
