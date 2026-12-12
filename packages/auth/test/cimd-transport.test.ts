import { EventEmitter } from 'node:events';
import type { RequestOptions } from 'node:https';
import { Readable } from 'node:stream';
import { configureEgress, egressPolicy } from '@ocmgr/egress';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchClientMetadataResource } from '../src/cimd-transport.js';

const transport = vi.hoisted(() => ({ request: vi.fn(), a: vi.fn(), aaaa: vi.fn() }));
vi.mock('node:https', () => ({ request: transport.request }));
vi.mock('node:dns/promises', () => ({
  Resolver: class {
    resolve4 = transport.a;
    resolve6 = transport.aaaa;
    cancel() {}
  },
}));
afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

describe('CIMD pinned HTTPS transport', () => {
  it.each([
    [200, 'application/json'],
    [200, 'text/html'],
    [302, 'text/html'],
  ])(
    'bounds an unconsumed response lifetime after headers: %s %s',
    async (statusCode, contentType) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      transport.a.mockResolvedValue(['93.184.215.14']);
      transport.aaaa.mockResolvedValue([]);
      const response = Object.assign(new Readable({ read() {} }), {
        statusCode,
        statusMessage: 'Test',
        headers: { 'content-type': contentType },
      });
      let signal!: AbortSignal;
      transport.request.mockImplementation((_url, options, receive) => {
        signal = options.signal;
        // Model node:https's signal contract without opening a socket.
        signal.addEventListener('abort', () => response.destroy(new Error('aborted')), {
          once: true,
        });
        const req = new EventEmitter();
        response.once('close', () => req.emit('close'));
        Object.assign(req, { end: () => receive(response) });
        return req;
      });
      try {
        const result = await fetchClientMetadataResource('https://metadata.example/client.json');
        expect(result.status).toBe(statusCode);
        // The caller can reject headers and discard its own timeout. Transport
        // ownership must still close the pending incoming response by five seconds.
        await vi.advanceTimersByTimeAsync(5000);
        expect(response.destroyed).toBe(true);
        if (statusCode === 200) expect(signal.aborted).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        response.destroy();
      }
    },
  );

  it('keeps caller cancellation linked after headers and releases the deadline on close', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    transport.a.mockResolvedValue(['93.184.215.14']);
    transport.aaaa.mockResolvedValue([]);
    const response = Object.assign(new Readable({ read() {} }), { statusCode: 200, headers: {} });
    transport.request.mockImplementation((_url, options, receive) => {
      const req = new EventEmitter();
      response.once('close', () => req.emit('close'));
      options.signal.addEventListener(
        'abort',
        () => response.destroy(new Error('caller aborted')),
        { once: true },
      );
      Object.assign(req, { end: () => receive(response) });
      return req;
    });
    const caller = new AbortController();
    const result = await fetchClientMetadataResource('https://metadata.example/client.json', {
      signal: caller.signal,
    });
    const body = result.text();
    const rejected = expect(body).rejects.toThrow('caller aborted');
    caller.abort();
    await rejected;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(response.destroyed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('preserves a successful body and releases the deadline only when the request closes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    transport.a.mockResolvedValue(['93.184.215.14']);
    transport.aaaa.mockResolvedValue([]);
    const response = Object.assign(new Readable({ read() {} }), {
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
    });
    const req = new EventEmitter();
    transport.request.mockImplementation((_url, _options, receive) =>
      Object.assign(req, { end: () => receive(response) }),
    );
    const result = await fetchClientMetadataResource('https://metadata.example/client.json');
    response.push(Buffer.from('{"valid":true}'));
    response.push(null);
    expect(await result.json()).toEqual({ valid: true });
    expect(vi.getTimerCount()).toBe(1);
    req.emit('close');
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    [304, 'GET'],
    [200, 'HEAD'],
  ] as const)(
    'immediately releases bodyless %s/%s while preserving cache headers',
    async (statusCode, method) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      transport.a.mockResolvedValue(['93.184.215.14']);
      transport.aaaa.mockResolvedValue([]);
      const response = Object.assign(new Readable({ read() {} }), {
        statusCode,
        headers: { etag: 'revision' },
      });
      transport.request.mockImplementation((_url, _options, receive) => {
        const req = new EventEmitter();
        response.once('close', () => req.emit('close'));
        Object.assign(req, { end: () => receive(response) });
        return req;
      });
      const result = await fetchClientMetadataResource('https://metadata.example/client.json', {
        method,
      });
      expect(result.status).toBe(statusCode);
      expect(result.headers.get('etag')).toBe('revision');
      expect(result.body).toBeNull();
      expect(response.destroyed).toBe(true);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('rejects and destroys an invalid response delivered outside the Promise executor', async () => {
    transport.a.mockResolvedValue(['93.184.215.14']);
    transport.aaaa.mockResolvedValue([]);
    const response = Object.assign(Readable.from([Buffer.from('invalid')]), {
      statusCode: 600,
      statusMessage: 'Custom',
      headers: {},
    });
    let escaped: unknown;
    let received!: () => void;
    const delivery = new Promise<void>((resolve) => {
      received = resolve;
    });
    transport.request.mockImplementation((_url, _options, receive) => {
      const req = new EventEmitter();
      response.once('close', () => req.emit('close'));
      Object.assign(req, {
        end: () =>
          setImmediate(() => {
            // Catch only in the test harness: an actual asynchronous HTTP callback
            // has no surrounding Promise executor and this exception would escape.
            try {
              receive(response);
            } catch (error) {
              escaped = error;
            } finally {
              received();
            }
          }),
      });
      return req;
    });
    const result = Promise.resolve(
      fetchClientMetadataResource('https://metadata.example/client.json'),
    );
    // Handle rejection immediately, before the mocked response event.
    const outcome = result.then(
      () => ({ rejected: false }),
      (error: unknown) => ({ rejected: true, error }),
    );
    await delivery;
    expect(escaped).toBeUndefined();
    expect(await outcome).toMatchObject({ rejected: true, error: expect.any(RangeError) });
    expect(response.destroyed).toBe(true);
  });

  it.each([
    ['http://metadata.example/client.json', 'GET'],
    ['https://metadata.example/client.json', 'POST'],
  ])('refuses unsupported URL or method: %s %s', async (url, method) => {
    await expect(fetchClientMetadataResource(url, { method })).rejects.toThrow();
    expect(transport.a).not.toHaveBeenCalled();
    expect(transport.request).not.toHaveBeenCalled();
  });

  it.each([
    [[], []],
    [['127.0.0.1'], []],
    [['93.184.215.14', '10.1.2.3'], []],
    [['93.184.215.14'], ['::1']],
    [['93.184.215.14'], ['::ffff:0:7f00:1']],
    [['93.184.215.14'], ['2001:10::1']],
  ])('refuses empty or mixed private DNS answers despite operator allowance', async (a, aaaa) => {
    const policy = egressPolicy();
    configureEgress('allow');
    try {
      transport.a.mockResolvedValue(a);
      transport.aaaa.mockResolvedValue(aaaa);
      await expect(
        fetchClientMetadataResource('https://metadata.example/client.json'),
      ).rejects.toThrow('public-routable');
      expect(transport.request).not.toHaveBeenCalled();
    } finally {
      configureEgress(policy);
    }
  });

  it('pins every checked address so another family can be tried', async () => {
    transport.a.mockResolvedValue(['93.184.215.14']);
    transport.aaaa.mockResolvedValue(['2606:2800:21f:cb07:6820:80da:af6b:8b2c']);
    let options!: RequestOptions;
    transport.request.mockImplementation((_url, requested) => {
      options = requested;
      const req = new EventEmitter();
      Object.assign(req, {
        end: () => {
          req.emit('error', new Error('connection refused'));
          req.emit('close');
        },
      });
      return req;
    });
    await expect(
      fetchClientMetadataResource('https://metadata.example/client.json'),
    ).rejects.toThrow('connection refused');
    const all = vi.fn();
    (options.lookup as (...args: unknown[]) => void)('metadata.example', { all: true }, all);
    expect(all).toHaveBeenCalledWith(null, [
      { address: '93.184.215.14', family: 4 },
      { address: '2606:2800:21f:cb07:6820:80da:af6b:8b2c', family: 6 },
    ]);
  });

  it('refuses private IP literals without resolving them', async () => {
    await expect(fetchClientMetadataResource('https://127.0.0.1/client.json')).rejects.toThrow(
      'public-routable',
    );
    expect(transport.a).not.toHaveBeenCalled();
    expect(transport.request).not.toHaveBeenCalled();
  });

  it.each(['GET', 'HEAD'])(
    'pins the checked address and preserves Host/SNI while returning redirects (%s)',
    async (method) => {
      transport.a.mockResolvedValue(['93.184.215.14']);
      transport.aaaa.mockResolvedValue(['2606:4700:4700::1111']);
      let options!: RequestOptions;
      transport.request.mockImplementation((_url, opts, receive) => {
        options = opts;
        const req = new EventEmitter();
        Object.assign(req, {
          end: () =>
            receive(
              Object.assign(
                Readable.from([Buffer.from('redirect')]).once('close', () => req.emit('close')),
                {
                  statusCode: 302,
                  statusMessage: 'Found',
                  headers: { location: 'https://127.0.0.1/private' },
                },
              ),
            ),
        });
        return req;
      });
      const result = await fetchClientMetadataResource(
        'https://metadata.example:8443/client.json',
        { method, headers: { host: 'wrong.example' } },
      );
      expect(result.status).toBe(302);
      expect(result.headers.get('location')).toBe('https://127.0.0.1/private');
      expect(await result.text()).toBe('');
      expect(transport.request).toHaveBeenCalledOnce();
      expect(options.agent).toBe(false);
      expect(options.servername).toBe('metadata.example');
      expect(options.headers).toMatchObject({ host: 'metadata.example:8443' });
      expect(options).not.toHaveProperty('rejectUnauthorized');
      // Both Node lookup callback forms use only the checked snapshot.
      const lookup = options.lookup as (...args: unknown[]) => void;
      const single = vi.fn();
      lookup('metadata.example', {}, single);
      expect(single).toHaveBeenCalledWith(null, '93.184.215.14', 4);
      const all = vi.fn();
      lookup('metadata.example', { all: true }, all);
      expect(all).toHaveBeenCalledWith(null, [
        { address: '93.184.215.14', family: 4 },
        { address: '2606:4700:4700::1111', family: 6 },
      ]);
    },
  );
});
