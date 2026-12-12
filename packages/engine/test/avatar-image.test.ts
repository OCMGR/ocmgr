/**
 * The avatar-hashing step against a real Postgres, with a fetcher injected so
 * nothing here touches the network. The images are generated in the test with
 * the same `sharp` the step decodes with, so the assertions are about real
 * PNG/JPEG bytes rather than a stub's idea of them.
 */
import net from 'node:net';
import tls from 'node:tls';
import { DHASH_HEIGHT, DHASH_WIDTH } from '@ocmgr/core';
import { isPublicHost, isPublicIp, type LookupLike, pinnedDispatcher } from '@ocmgr/egress';

import sharp, { type Sharp } from 'sharp';

import { Agent, fetch as undiciFetch } from 'undici';

import { describe, expect, it, vi } from 'vitest';

import { decodeAvatar, type FetchLike, fetchImage, readCapped } from '../src/avatar-image.js';

import { fetcherOver, photoPng, publicLookup } from './avatar-fixtures.js';

describe('avatar response byte budget', () => {
  it('copies fragmented bytes before the source can reuse their backing storage', async () => {
    const reusable = new Uint8Array(1);
    let index = 0;
    const response = new Response(
      new ReadableStream(
        {
          pull(controller) {
            if (index === 128) return controller.close();
            reusable[0] = index++;
            controller.enqueue(reusable);
          },
        },
        { highWaterMark: 0 },
      ),
    );
    const result = await readCapped(response, 128);
    expect([...(result ?? [])]).toEqual(Array.from({ length: 128 }, (_, i) => i));
  });

  it('rejects oversized bodies even when cancellation never settles', async () => {
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const response = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(17));
        },
        cancel,
      }),
    );
    await expect(readCapped(response, 16)).resolves.toBeNull();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('honours a body deadline even when an injected transport ignores abort', async () => {
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const response = new Response(new ReadableStream({ cancel }));
    await expect(readCapped(response, 16, { timeoutMs: 20 })).rejects.toThrow('timed out');
    expect(cancel).toHaveBeenCalledOnce();
  });
});

describe('decodeAvatar', () => {
  it('reads a PNG and reports its dimensions', async () => {
    const d = await decodeAvatar(new Uint8Array(await photoPng()));
    expect(d).not.toBeNull();
    expect(d?.width).toBe(512);
    expect(d?.height).toBe(512);
    expect(d?.gray).toHaveLength(72);
    expect(d?.rgb).toHaveLength(768);
  });

  it('returns null rather than throwing for bytes that are not an image', async () => {
    expect(await decodeAvatar(new TextEncoder().encode('<html>not an image</html>'))).toBeNull();
  });

  it('flattens transparency onto white, so alpha does not change the hash', async () => {
    const opaque = await sharp({
      create: { width: 40, height: 40, channels: 3, background: { r: 255, g: 255, b: 255 } },
    })
      .composite([{ input: await photoPng(17, 32), left: 4, top: 4 }])
      .png()
      .toBuffer();
    const withAlpha = await sharp(opaque).ensureAlpha().png().toBuffer();
    const a = await decodeAvatar(new Uint8Array(opaque));
    const b = await decodeAvatar(new Uint8Array(withAlpha));
    expect([...(b?.gray ?? [])]).toEqual([...(a?.gray ?? [])]);
  });
});

// ---------------------------------------------------------------------------
// SSRF
// ---------------------------------------------------------------------------

/**
 * An `avatar_url` is caller-controlled — the Common Room compat push and the
 * CSV importer both take it verbatim — and this step fetches it from inside
 * whatever network the instance runs in. These are the requests it must refuse
 * to make.
 */
describe('the avatar fetcher refuses to be pointed inwards', () => {
  const never: FetchLike = async () => {
    throw new Error('fetch must not be reached for a blocked address');
  };
  const opts = (lookup: LookupLike) => ({
    fetch: never,
    lookup,
    maxBytes: 1024,
    maxRedirects: 3,
    timeoutMs: 1000,
  });

  /** Inspect the lookup handed to the real connector without opening a socket. */
  async function connectOptions(dispatcher: Agent, url: string) {
    const connect = url.startsWith('https:') ? vi.spyOn(tls, 'connect') : vi.spyOn(net, 'connect');
    const stopped = new Error('Stopped at socket boundary');
    connect.mockImplementation(() => {
      throw stopped;
    });
    try {
      await expect(undiciFetch(url, { dispatcher })).rejects.toMatchObject({ cause: stopped });
      expect(connect).toHaveBeenCalledOnce();
      return connect.mock.calls[0]?.[0] as unknown as net.TcpNetConnectOpts & tls.ConnectionOptions;
    } finally {
      connect.mockRestore();
    }
  }

  it('classifies the reserved ranges', () => {
    for (const bad of [
      '127.0.0.1',
      '169.254.169.254', // EC2/GCP metadata
      '10.1.2.3',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '100.64.0.1', // CGNAT
      '0.0.0.0',
      '224.0.0.1',
      '::1',
      '::',
      'fd00::1',
      'fe80::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::FFFF:7F00:1',
      '0:0:0:0:0:ffff:7f00:1',
      '0000:0000:0000:0000:0000:ffff:7f00:0001',
      '::ffff:a9fe:a9fe',
      '::7f00:1',
      '2002:7f00:1::1',
      '2001:0:4136:e378:8000:63bf:80ff:fffe', // Teredo with a loopback client.
      '64:ff9b::7f00:1',
      '64:ff9b:1::7f00:1',
      'fec0::1',
      '100::1',
      'fe80::1%eth0',
      '[fe80::1%eth0]',
      '[::ffff:7f00:1]',
      '192.0.0.1',
      '192.0.2.1',
      '198.18.0.1',
      '198.19.255.255',
      '198.51.100.1',
      '203.0.113.1',
      '240.0.0.1',
      '255.255.255.255',
      '2001:db8::1',
      'ff00::1',
    ]) {
      expect(isPublicIp(bad), bad).toBe(false);
    }
    for (const good of [
      '93.184.216.34',
      '8.8.8.8',
      '172.32.0.1',
      '2606:4700::1111',
      '::ffff:5db8:d822',
      '::ffff:93.184.216.34',
      '2a00:1450:4009:81f::200e',
      '[2606:4700::1111]',
      '192.0.3.1',
      '198.51.101.1',
      '203.0.114.1',
    ]) {
      expect(isPublicIp(good), good).toBe(true);
    }
  });

  it.each(['', 'not:an:ip', '2606:4700::1111::', '256.1.1.1', '0177.0.0.1', '127.1'])(
    'rejects an unparseable literal: %s',
    (address) => expect(isPublicIp(address)).toBe(false),
  );

  it.each(['0177.0.0.1', '127.1', '0x7f000001', '2130706433', '127.000.000.001'])(
    'blocks the URL-normalized address for %s without DNS',
    async (host) => {
      const url = `http://${host}/avatar.png`;
      expect(new URL(url).hostname).toBe('127.0.0.1');
      const lookup = vi.fn(publicLookup);
      expect(await fetchImage(url, opts(lookup))).toEqual({
        unavailable: 'blocked: private address 127.0.0.1',
      });
      expect(lookup).not.toHaveBeenCalled();
    },
  );

  it.each(['::ffff:7f00:1', '::FFFF:A9FE:A9FE', '0:0:0:0:0:ffff:7f00:1'])(
    'blocks a mapped private URL without DNS: %s',
    async (address) => {
      const lookup = vi.fn(publicLookup);
      expect(await fetchImage(`http://[${address}]/avatar.png`, opts(lookup))).toEqual({
        unavailable: expect.stringContaining('blocked: private address'),
      });
      expect(lookup).not.toHaveBeenCalled();
    },
  );

  it('returns the checked DNS answers and literal IPs for pinning', async () => {
    const addresses = ['93.184.216.34', '2606:4700::1111'];
    expect(await isPublicHost('cdn.example', async () => addresses)).toEqual({
      ok: true,
      addresses,
    });
    const lookup = vi.fn(publicLookup);
    for (const host of ['93.184.216.34', '[2606:4700::1111]', '[::ffff:5db8:d822]']) {
      expect(await isPublicHost(host, lookup)).toEqual({
        ok: true,
        addresses: [host.replace(/^\[|\]$/g, '')],
      });
    }
    expect(lookup).not.toHaveBeenCalled();
  });

  it('pins each hop separately and refuses a redirect when its hostname rebinds', async () => {
    const lookup = vi
      .fn<LookupLike>()
      .mockResolvedValueOnce(['93.184.216.34'])
      .mockResolvedValueOnce(['8.8.8.8'])
      .mockResolvedValueOnce(['127.0.0.1']);
    const dispatchers: Agent[] = [];
    const fetch = vi.fn<FetchLike>(async (url, init) => {
      expect(init.dispatcher).toBeInstanceOf(Agent);
      const dispatcher = init.dispatcher as Agent;
      dispatchers.push(dispatcher);
      const connection = await connectOptions(dispatcher, url);
      expect(connection.host).toBe(new URL(url).hostname);
      expect(connection.servername).toBe(new URL(url).hostname);
      const answer = vi.fn();
      connection.lookup?.(connection.host ?? '', { all: true }, answer);
      expect(answer).toHaveBeenCalledExactlyOnceWith(null, [
        {
          address: dispatchers.length === 1 ? '93.184.216.34' : '8.8.8.8',
          family: 4,
        },
      ]);
      return new Response(null, {
        status: 302,
        headers: {
          location: url.includes('cdn.example')
            ? 'https://rebind.example/first.png'
            : 'https://rebind.example/second.png',
        },
      });
    });
    expect(await fetchImage('https://cdn.example/a.png', { ...opts(lookup), fetch })).toEqual({
      unavailable: 'blocked: rebind.example resolves to private address 127.0.0.1',
    });
    expect(lookup.mock.calls).toEqual([['cdn.example'], ['rebind.example'], ['rebind.example']]);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(dispatchers[0]).not.toBe(dispatchers[1]);
    for (const dispatcher of dispatchers) expect(dispatcher.destroyed).toBe(true);
  });

  it.each(['success', 'network error', 'http error', 'oversized', 'body error'])(
    'destroys the pinned dispatcher after %s',
    async (outcome) => {
      let dispatcher: Agent | undefined;
      const fetch: FetchLike = async (_url, init) => {
        expect(init.dispatcher).toBeInstanceOf(Agent);
        dispatcher = init.dispatcher as Agent;
        if (outcome === 'network error') throw new Error('connection failed');
        if (outcome === 'http error') return new Response(null, { status: 404 });
        if (outcome === 'oversized') {
          return new Response('too big', { headers: { 'content-length': '2048' } });
        }
        if (outcome === 'body error') {
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new Error('body failed'));
              },
            }),
          );
        }
        return new Response('image');
      };
      const result = fetchImage('https://cdn.example/a.png', { ...opts(publicLookup), fetch });
      if (outcome === 'network error' || outcome === 'body error') {
        await expect(result).rejects.toThrow(
          outcome === 'network error' ? 'connection failed' : 'body failed',
        );
      } else {
        await expect(result).resolves.toEqual(
          outcome === 'success'
            ? { bytes: new TextEncoder().encode('image'), finalUrl: 'https://cdn.example/a.png' }
            : { unavailable: outcome === 'http error' ? 'http 404' : 'over 1024 bytes' },
        );
      }
      expect(dispatcher?.destroyed).toBe(true);
    },
  );

  it.each(['http:', 'https:'])(
    'pinnedDispatcher supplies only its IP snapshot to %s sockets',
    async (protocol) => {
      const addresses = ['93.184.216.34', '2606:4700::1111'];
      const dispatcher = pinnedDispatcher(addresses);
      addresses[0] = '127.0.0.1'; // The checked snapshot must not change.
      try {
        const connection = await connectOptions(dispatcher, `${protocol}//pinned.example/a.png`);
        expect(connection.host).toBe('pinned.example');
        if (protocol === 'https:') expect(connection.servername).toBe('pinned.example');
        const answer = vi.fn();
        connection.lookup?.('pinned.example', { all: true }, answer);
        expect(answer).toHaveBeenLastCalledWith(null, [
          { address: '93.184.216.34', family: 4 },
          { address: '2606:4700::1111', family: 6 },
        ]);
        connection.lookup?.('pinned.example', {}, answer);
        expect(answer).toHaveBeenLastCalledWith(null, '93.184.216.34', 4);
      } finally {
        await dispatcher.destroy();
      }
    },
  );

  it('pinnedDispatcher rejects missing or invalid addresses without falling back to DNS', () => {
    expect(() => pinnedDispatcher([])).toThrow('empty address list');
    expect(() => pinnedDispatcher(['cdn.example'])).toThrow('invalid IP address');
  });

  it('refuses a literal private address without asking DNS', async () => {
    const lookup: LookupLike = async () => {
      throw new Error('DNS must not be consulted for a literal address');
    };
    const r = await fetchImage('http://169.254.169.254/latest/meta-data/', opts(lookup));
    expect(r).toEqual({ unavailable: 'blocked: private address 169.254.169.254' });
  });

  it('refuses a public name that resolves to a private address', async () => {
    const lookup: LookupLike = async () => ['127.0.0.1'];
    const r = await fetchImage('https://avatars.example.com/a.png', opts(lookup));
    expect(r).toMatchObject({ unavailable: expect.stringContaining('blocked:') });
    expect(r).toMatchObject({ unavailable: expect.stringContaining('127.0.0.1') });
  });

  it('refuses a name that resolves to a public *and* a private address', async () => {
    const lookup: LookupLike = async () => ['93.184.216.34', '10.0.0.5'];
    const r = await fetchImage('https://avatars.example.com/a.png', opts(lookup));
    expect(r).toMatchObject({ unavailable: expect.stringContaining('10.0.0.5') });
  });

  it('refuses localhost by name, and a host that does not resolve', async () => {
    expect(await fetchImage('http://localhost:3000/healthz', opts(publicLookup))).toEqual({
      unavailable: 'blocked: private host localhost',
    });
    const empty: LookupLike = async () => [];
    expect(await fetchImage('https://nowhere.example/a.png', opts(empty))).toEqual({
      unavailable: 'blocked: nowhere.example does not resolve',
    });
  });

  /** The standard bypass: a public URL whose 302 points at the metadata service. */
  it('checks the redirect target, not only the URL it was given', async () => {
    const hops: string[] = [];
    const redirector: FetchLike = async (url) => {
      hops.push(url);
      return new Response(null, {
        status: 302,
        headers: { location: 'http://169.254.169.254/latest/meta-data/iam/' },
      });
    };
    const r = await fetchImage('https://cdn.example.com/a.png', {
      fetch: redirector,
      lookup: publicLookup,
      maxBytes: 1024,
      maxRedirects: 3,
      timeoutMs: 1000,
    });
    expect(r).toEqual({ unavailable: 'blocked: private address 169.254.169.254' });
    expect(hops).toEqual(['https://cdn.example.com/a.png']);
  });

  it('still allows an ordinary public host', async () => {
    const png = await photoPng(7, 64);
    const r = await fetchImage('https://cdn.example.com/a.png', {
      fetch: fetcherOver({ 'https://cdn.example.com/a.png': png }),
      lookup: publicLookup,
      maxBytes: 1024 * 1024,
      maxRedirects: 3,
      timeoutMs: 1000,
    });
    expect(r).toHaveProperty('bytes');
  });

  it('isPublicHost strips brackets from an IPv6 authority', async () => {
    expect(await isPublicHost('[::1]', publicLookup)).toEqual({
      ok: false,
      why: 'private address ::1',
    });
  });
});

describe('shared image decode bounds', () => {
  it('refuses raster inputs above sixteen million pixels on every image path', async () => {
    const { imageThumbnail, profilePhoto } = await import('../src/image-thumbnail.js');
    const input = await sharp({
      create: { width: 4001, height: 4000, channels: 3, background: '#123456' },
    })
      .png()
      .toBuffer();
    expect(input.length).toBeLessThan(2 * 1024 * 1024);
    expect(await decodeAvatar(input)).toBeNull();
    expect(await imageThumbnail(input)).toBeNull();
    expect(await profilePhoto(input)).toBeNull();
  });

  it('shares two decode slots across hashes, logos, icons and profile photos', async () => {
    const { imageThumbnail, profilePhoto } = await import('../src/image-thumbnail.js');
    const input = await photoPng();
    const original = sharp.prototype.metadata;
    const release: (() => void)[] = [];
    const metadata = vi.spyOn(sharp.prototype, 'metadata').mockImplementation(async function (
      this: Sharp,
    ) {
      await new Promise<void>((resolve) => release.push(resolve));
      return original.call(this);
    });
    const tasks = [
      decodeAvatar(input),
      imageThumbnail(input),
      imageThumbnail(input),
      profilePhoto(input),
    ];
    try {
      await vi.waitFor(() => expect(metadata).toHaveBeenCalledTimes(2));
      release[0]?.();
      await vi.waitFor(() => expect(metadata).toHaveBeenCalledTimes(3));
      release[1]?.();
      await vi.waitFor(() => expect(metadata).toHaveBeenCalledTimes(4));
      for (const done of release) done();
      for (const result of await Promise.all(tasks)) expect(result).not.toBeNull();
    } finally {
      metadata.mockRestore();
      for (const done of release) done();
      await Promise.all(tasks);
    }
    expect(sharp.cache().memory.max).toBe(0);
  });

  it('releases a decode slot when a conversion fails', async () => {
    const { withImageDecodeSlot } = await import('../src/image-decode.js');
    const work = Array.from({ length: 5 }, () =>
      withImageDecodeSlot(async () => {
        throw new Error('conversion refused');
      }),
    );
    expect((await Promise.allSettled(work)).every((r) => r.status === 'rejected')).toBe(true);
    await expect(withImageDecodeSlot(async () => 'ready')).resolves.toBe('ready');
  });

  it('keeps avatar hash grids and thumbnails exactly as the direct pipelines make them', async () => {
    // Stored hashes and thumbnails must not shift: avatar_band is a blocking key.
    const input = await photoPng();
    const decoded = await decodeAvatar(input);
    const gray = await sharp(input)
      .flatten({ background: '#ffffff' })
      .resize(DHASH_WIDTH, DHASH_HEIGHT, { fit: 'fill' })
      .toColourspace('b-w')
      .raw()
      .toBuffer();
    expect(Buffer.from(decoded?.gray ?? [])).toEqual(gray);
    const thumbnail = await sharp(input)
      .rotate()
      .resize(96, 96, { fit: 'cover' })
      .webp({ quality: 70, effort: 4 })
      .toBuffer();
    expect(decoded?.thumbnail).toEqual(thumbnail);
  });
});
