/**
 * The delivery egress boundary in the events image.
 *
 * `deploy/events/egress-proxy.mjs` is what Outpost's webhook transport and its
 * other Go HTTP clients are pointed at under OCMGR_EGRESS_PRIVATE=deny. These
 * tests hold its classifier to `@ocmgr/egress`'s (it is a copy, on purpose),
 * and drive the real server over loopback: plain HTTP and CONNECT, refusals in
 * the vocabulary Outpost classifies as a failed attempt, an allowed public name
 * (resolved by a stub and connected to a loopback server, so nothing reaches
 * the internet), and a redirect from an allowed hop to a private one, each hop
 * sent through the proxy the way Go's client sends it.
 */
import { spawn } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import { type AddressInfo, connect, createServer as createNetServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createEgressProxy,
  createLookup,
  isPublicHost,
  isPublicIp,
  maxConnectionsFrom,
  parseArgs,
  parseAuthority,
} from '../deploy/events/egress-proxy.mjs';
import { isPublicIp as appIsPublicIp } from '../packages/egress/src/index.js';
import { ROOT } from './workspace.js';

const PRIVATE = [
  // RFC 1918
  '10.0.0.1',
  '10.255.255.255',
  '172.16.0.1',
  '172.31.255.254',
  '192.168.1.1',
  // CGNAT (and the Alibaba metadata address inside it)
  '100.64.0.1',
  '100.100.100.200',
  // loopback
  '127.0.0.1',
  '127.1.2.3',
  '::1',
  // link-local, and the cloud metadata address
  '169.254.0.1',
  '169.254.169.254',
  'fe80::1',
  // ULA, Fly 6PN, and the AWS IPv6 metadata address
  'fc00::1',
  'fd00:ec2::254',
  'fdaa::3',
  'fdaa:0:1a2b:a7b:1::2',
  // unspecified, multicast, broadcast, reserved
  '0.0.0.0',
  '::',
  '224.0.0.1',
  '239.255.255.250',
  'ff02::1',
  '255.255.255.255',
  '240.0.0.1',
  // documentation and benchmarking
  '192.0.2.1',
  '198.51.100.1',
  '203.0.113.1',
  '198.18.0.1',
  '2001:db8::1',
  // IPv4-mapped and -embedding IPv6 spellings of private addresses
  '::ffff:127.0.0.1',
  '::ffff:10.0.0.1',
  '::ffff:169.254.169.254',
  '::ffff:7f00:1',
  '::ffff:a9fe:a9fe',
  '::127.0.0.1',
  '64:ff9b::a00:1',
  '2002:a00:1::',
  // SIIT-translated, benchmarking, ORCHID, documentation and SRv6
  '::ffff:0:7f00:1',
  '[::ffff:0:a00:1]',
  '2001:2::1',
  '2001:10::1',
  '2001:2f:ffff::1',
  '3fff::1',
  '5f00::1',
  // brackets and zones
  '[::1]',
  'fe80::1%eth0',
];
const PUBLIC = [
  '1.1.1.1',
  '8.8.8.8',
  '93.184.215.14',
  '172.32.0.1',
  '100.128.0.1',
  '2606:4700:4700::1111',
  '2a00:1450:4009:81f::200e',
  '::ffff:1.1.1.1',
  '::ffff:808:808',
  '2001:30::1',
  '3fff:1000::1',
  '5f01::1',
];

describe('the classifier', () => {
  it.each(PRIVATE)('refuses %s', (address) => {
    expect(isPublicIp(address)).toBe(false);
  });
  it.each(PUBLIC)('allows %s', (address) => {
    expect(isPublicIp(address)).toBe(true);
  });
  it('answers exactly as the app’s egress package does', () => {
    for (const address of [...PRIVATE, ...PUBLIC, 'not an ip', ''])
      expect(isPublicIp(address), address).toBe(appIsPublicIp(address));
  });
  it('refuses a name unless every address it resolves to is public', async () => {
    const lookup = async (host: string) =>
      ({
        'public.example': ['93.184.215.14'],
        'mixed.example': ['93.184.215.14', '10.0.0.1'],
        'sixpn.example': ['fdaa::3'],
        'empty.example': [],
      })[host] ?? Promise.reject(new Error('ENOTFOUND'));
    expect(await isPublicHost('public.example', lookup)).toEqual({
      ok: true,
      addresses: ['93.184.215.14'],
    });
    for (const host of ['mixed.example', 'sixpn.example', 'localhost', 'x.localhost', 'nas.local'])
      expect(await isPublicHost(host, lookup), host).toMatchObject({ ok: false, dns: false });
    for (const host of ['empty.example', 'missing.example'])
      expect(await isPublicHost(host, lookup), host).toMatchObject({ ok: false, dns: true });
  });
  it('canonicalises CONNECT authorities before checking them', () => {
    expect(parseAuthority('example.com:443')).toEqual({ host: 'example.com', port: 443 });
    expect(parseAuthority('[::1]:8443')).toEqual({ host: '::1', port: 8443 });
    // Numeric IPv4 spellings become the address they mean.
    expect(parseAuthority('2130706433:80')).toEqual({ host: '127.0.0.1', port: 80 });
    expect(parseAuthority('0x7f.1:80')).toEqual({ host: '127.0.0.1', port: 80 });
    for (const bad of ['example.com', 'example.com:0', 'example.com:70000', 'a@b:80', ''])
      expect(parseAuthority(bad), bad).toBeNull();
  });
  it('listens on loopback only', () => {
    expect(parseArgs(['--listen', '127.0.0.1:3128', '--', 'outpost', 'serve'])).toEqual({
      host: '127.0.0.1',
      port: 3128,
      command: ['outpost', 'serve'],
      health: null,
    });
    expect(parseArgs([]).host).toBe('127.0.0.1');
    for (const listen of ['0.0.0.0:3128', '10.0.0.1:3128', '[::]:3128', 'localhost:3128'])
      expect(() => parseArgs(['--listen', listen]), listen).toThrow();
  });
  it('watches only a loopback http:// health endpoint, every 10s, for 60s by default', () => {
    expect(parseArgs(['--health-url', 'http://127.0.0.1:3333/healthz', '--', 'x']).health).toEqual({
      url: 'http://127.0.0.1:3333/healthz',
      intervalMs: 10_000,
      unhealthyMs: 60_000,
      startupMs: 300_000,
    });
    expect(
      parseArgs([
        '--health-url',
        'http://[::1]:3333/healthz',
        '--health-interval-ms',
        '50',
        '--health-unhealthy-ms',
        '400',
        '--health-startup-ms',
        '900',
      ]).health,
    ).toEqual({
      url: 'http://[::1]:3333/healthz',
      intervalMs: 50,
      unhealthyMs: 400,
      startupMs: 900,
    });
    for (const url of [
      'https://127.0.0.1:3333/healthz',
      'http://10.0.0.1:3333/healthz',
      'http://localhost:3333/healthz',
      'http://example.com/healthz',
      'not a url',
    ])
      expect(() => parseArgs(['--health-url', url]), url).toThrow(/loopback URL/);
    for (const ms of ['0', '-1', '1.5', 'soon'])
      expect(() => parseArgs(['--health-interval-ms', ms]), ms).toThrow(/milliseconds/);
  });
});

describe('the proxy', () => {
  /** A stand-in for the internet: every "public" address is connected to this. */
  let upstream: Server;
  let upstreamPort: number;
  let proxy: Server;
  let proxyPort: number;
  const dialled: string[] = [];
  const logged: string[] = [];
  const upstreamHits: string[] = [];

  const PUBLIC_NAME = 'hooks.example.com';
  const PUBLIC_ADDRESS = '93.184.215.14';

  beforeAll(async () => {
    upstream = createServer((req, res) => {
      upstreamHits.push(`${req.method} ${req.headers.host} ${req.url}`);
      if (req.url === '/redirect-to-private') {
        res.writeHead(307, { location: 'http://internal.example/hook' });
        res.end();
        return;
      }
      if (req.url === '/redirect-to-metadata') {
        res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain', connection: 'keep-alive' });
      res.end('delivered');
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    upstreamPort = (upstream.address() as AddressInfo).port;
    proxy = createEgressProxy({
      lookup: async (host) =>
        ({
          [PUBLIC_NAME]: [PUBLIC_ADDRESS],
          'internal.example': ['10.0.0.5'],
          'rebind.example': [PUBLIC_ADDRESS, '127.0.0.1'],
          'fly.internal': ['fdaa:0:1::3'],
        })[host] ?? Promise.reject(new Error('getaddrinfo ENOTFOUND')),
      connect: (address, port) => {
        dialled.push(`${address}:${port}`);
        return connect({ host: '127.0.0.1', port: upstreamPort });
      },
      log: (line) => logged.push(line),
      connectTimeoutMs: 2000,
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    proxyPort = (proxy.address() as AddressInfo).port;
  });
  afterAll(async () => {
    await new Promise((r) => proxy.close(r));
    await new Promise((r) => upstream.close(r));
  });

  /** A plain-HTTP request in absolute form, as Go sends one to an HTTP proxy. */
  function viaProxy(url: string) {
    return new Promise<{ status: number; headers: Record<string, unknown>; body: string }>(
      (resolve, reject) => {
        const req = request(
          { host: '127.0.0.1', port: proxyPort, method: 'POST', path: url, agent: false },
          (res) => {
            let body = '';
            res.on('data', (c) => {
              body += c;
            });
            res.on('end', () =>
              resolve({ status: res.statusCode ?? 0, headers: res.headers, body }),
            );
          },
        );
        req.on('error', reject);
        req.end('{"event":"member.created"}');
      },
    );
  }

  /** A CONNECT, as Go sends one for an https:// URL; resolves the status line. */
  function tunnel(authority: string) {
    return new Promise<{ head: string; socket: Socket }>((resolve, reject) => {
      const socket = connect({ host: '127.0.0.1', port: proxyPort }, () =>
        socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`),
      );
      let head = '';
      socket.on('data', function onData(chunk) {
        head += chunk.toString('latin1');
        if (head.includes('\r\n\r\n')) {
          socket.off('data', onData);
          resolve({ head, socket });
        }
      });
      socket.on('error', reject);
    });
  }

  it('refuses a plain-HTTP request to a loopback destination as a failed destination', async () => {
    const before = upstreamHits.length;
    for (const url of [
      'http://127.0.0.1:3333/api/v1/tenants',
      'http://localhost:6379/',
      'http://[::1]/',
      'http://2130706433/',
      'http://169.254.169.254/latest/meta-data/',
      'http://fly.internal:8080/',
      'http://rebind.example/',
    ]) {
      const r = await viaProxy(url);
      expect(r.status, url).toBe(502);
      // Outpost maps NR to `network_unreachable` and records a failed attempt.
      expect(r.headers['x-envoy-response-flags'], url).toBe('NR');
    }
    expect(upstreamHits.length).toBe(before);
    expect(logged.some((l) => l.startsWith('refused 127.0.0.1:3333'))).toBe(true);
    // A refusal names the host, never the path.
    expect(logged.join('\n')).not.toContain('/api/v1/tenants');
  });

  it('calls an unresolvable name a DNS failure, not a proxy fault', async () => {
    const r = await viaProxy('http://nowhere.example/hook');
    expect(r.status).toBe(502);
    expect(r.headers['x-envoy-response-flags']).toBe('DF');
  });

  it('refuses a CONNECT to a loopback destination without ever answering 401, 403 or 407', async () => {
    for (const authority of [
      '127.0.0.1:443',
      '[::1]:443',
      'localhost:443',
      '10.0.0.5:443',
      '[fdaa::3]:443',
      'internal.example:443',
    ]) {
      const { head, socket } = await tunnel(authority);
      socket.destroy();
      // Outpost reads 401/403/407 on CONNECT as a proxy-infrastructure fault
      // and redelivers without recording an attempt; 502 is a destination one.
      expect(head, authority).toMatch(/^HTTP\/1\.1 502 /);
      expect(head.toLowerCase(), authority).toContain('x-envoy-response-flags: nr');
    }
    expect(dialled.filter((d) => !d.startsWith(PUBLIC_ADDRESS))).toEqual([]);
  });

  it('tunnels a CONNECT to a public name, pinned to the address it checked', async () => {
    dialled.length = 0;
    const { head, socket } = await tunnel(`${PUBLIC_NAME}:443`);
    expect(head).toMatch(/^HTTP\/1\.1 200 /);
    expect(dialled).toEqual([`${PUBLIC_ADDRESS}:443`]);
    // The tunnel is byte-transparent: speak HTTP through it to the stand-in.
    const reply = await new Promise<string>((resolve) => {
      let text = '';
      socket.on('data', (c) => {
        text += c.toString();
        if (text.includes('delivered')) resolve(text);
      });
      socket.write(`GET /through-tunnel HTTP/1.1\r\nHost: ${PUBLIC_NAME}\r\n\r\n`);
    });
    socket.destroy();
    expect(reply).toMatch(/^HTTP\/1\.1 200 /);
    expect(upstreamHits.at(-1)).toBe(`GET ${PUBLIC_NAME} /through-tunnel`);
  });

  it('forwards plain HTTP to a public name and passes the answer back', async () => {
    dialled.length = 0;
    const r = await viaProxy(`http://${PUBLIC_NAME}/hook?x=1`);
    expect(r).toMatchObject({ status: 200, body: 'delivered' });
    expect(dialled).toEqual([`${PUBLIC_ADDRESS}:80`]);
    expect(upstreamHits.at(-1)).toBe(`POST ${PUBLIC_NAME} /hook?x=1`);
  });

  it('refuses a redirect from an allowed hop to a private address, because each hop is a new request', async () => {
    for (const [path, next] of [
      ['/redirect-to-private', 'http://internal.example/hook'],
      ['/redirect-to-metadata', 'http://169.254.169.254/latest/meta-data/'],
    ] as const) {
      const first = await viaProxy(`http://${PUBLIC_NAME}${path}`);
      expect(first.status).toBeGreaterThanOrEqual(300);
      expect(first.headers.location).toBe(next);
      // A redirect-following client sends the next hop through the proxy too.
      const hits = upstreamHits.length;
      const second = await viaProxy(String(first.headers.location));
      expect(second.status).toBe(502);
      expect(second.headers['x-envoy-response-flags']).toBe('NR');
      expect(upstreamHits.length).toBe(hits);
    }
  });

  it('reports an upstream that refuses the connection as the destination’s failure', async () => {
    const refusing = createEgressProxy({
      lookup: async () => [PUBLIC_ADDRESS],
      // Port 1 on loopback: nothing listens, so the dial fails at once.
      connect: () => connect({ host: '127.0.0.1', port: 1 }),
      log: () => {},
    });
    await new Promise<void>((resolve) => refusing.listen(0, '127.0.0.1', resolve));
    const port = (refusing.address() as AddressInfo).port;
    try {
      const head = await new Promise<string>((resolve, reject) => {
        const socket = connect({ host: '127.0.0.1', port }, () =>
          socket.write(`CONNECT ${PUBLIC_NAME}:443 HTTP/1.1\r\nHost: ${PUBLIC_NAME}:443\r\n\r\n`),
        );
        let text = '';
        socket.on('data', (c) => {
          text += c.toString('latin1');
        });
        socket.on('close', () => resolve(text));
        socket.on('error', reject);
      });
      expect(head).toMatch(/^HTTP\/1\.1 502 /);
      expect(head.toLowerCase()).toContain('x-envoy-response-flags: uf');
    } finally {
      await new Promise((r) => refusing.close(r));
    }
  });

  it('is not a reverse proxy and does not upgrade', async () => {
    const origin = await viaProxy('/api/v1/tenants');
    expect(origin.status).toBe(400);
    const https = await viaProxy(`https://${PUBLIC_NAME}/hook`);
    expect(https.status).toBe(400);
  });
});

describe('a destination that misbehaves (review of PR #43)', () => {
  const PUBLIC_ADDRESS = '93.184.215.14';
  let reply = '';
  let upstream: ReturnType<typeof createNetServer>;
  let proxy: Server;
  let proxyPort: number;
  const closed: number[] = [];

  beforeAll(async () => {
    upstream = createNetServer((socket) => {
      socket.on('error', () => {});
      socket.on('close', () => closed.push(Date.now()));
      socket.once('data', () => socket.write(reply));
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const port = (upstream.address() as AddressInfo).port;
    proxy = createEgressProxy({
      lookup: async () => [PUBLIC_ADDRESS],
      connect: () => connect({ host: '127.0.0.1', port }),
      log: () => {},
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    proxyPort = (proxy.address() as AddressInfo).port;
  });
  afterAll(async () => {
    await new Promise((r) => proxy.close(r));
    await new Promise((r) => upstream.close(r));
  });

  function send() {
    return new Promise<string>((resolve, reject) => {
      const socket = connect({ host: '127.0.0.1', port: proxyPort }, () =>
        socket.write(
          'POST http://hooks.example.com/hook HTTP/1.1\r\nHost: hooks.example.com\r\n' +
            'content-length: 2\r\n\r\n{}',
        ),
      );
      let text = '';
      socket.on('data', (c) => {
        text += c.toString('latin1');
        if (text.includes('\r\n\r\n')) {
          socket.destroy();
          resolve(text);
        }
      });
      socket.on('error', reject);
    });
  }

  it('answers a status line Node cannot write back as the destination’s failure, without crashing', async () => {
    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => uncaught.push(err);
    process.on('uncaughtException', onUncaught);
    try {
      for (const r of [
        'HTTP/1.1 099 Weird\r\ncontent-length: 0\r\n\r\n',
        'HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: upgrade\r\n\r\n',
      ]) {
        reply = r;
        const head = await send();
        expect(head, JSON.stringify(r)).toMatch(/^HTTP\/1\.1 502 /);
        expect(head.toLowerCase(), JSON.stringify(r)).toContain('x-envoy-response-flags: uf');
      }
      // A reason phrase is never forwarded, so one Node would refuse to write is moot.
      reply = 'HTTP/1.1 200 \x01bad\r\ncontent-length: 0\r\n\r\n';
      expect(await send()).toMatch(/^HTTP\/1\.1 200 OK\r\n/);
      reply = 'HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n';
      expect(await send()).toMatch(/^HTTP\/1\.1 200 /);
      expect(uncaught).toEqual([]);
    } finally {
      process.off('uncaughtException', onUncaught);
    }
  });

  it('never passes a destination’s own x-envoy flags through as if they were its verdict', async () => {
    reply =
      'HTTP/1.1 200 OK\r\nx-envoy-response-flags: NR\r\nx-envoy-response-code-details: x\r\n' +
      'content-length: 0\r\n\r\n';
    const head = await send();
    expect(head).toMatch(/^HTTP\/1\.1 200 /);
    expect(head.toLowerCase()).not.toContain('x-envoy-');
  });

  it('closes the upstream when the client goes away mid-response', async () => {
    reply = 'HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n1\r\na\r\n';
    const before = closed.length;
    await send();
    await expect.poll(() => closed.length, { timeout: 2000, interval: 20 }).toBeGreaterThan(before);
  });
});

describe('the connection ceiling', () => {
  const PUBLIC_NAME = 'hooks.example.com';
  const PUBLIC_ADDRESS = '93.184.215.14';
  let upstream: ReturnType<typeof createNetServer>;
  let upstreamPort: number;
  let proxy: Server;
  let proxyPort: number;
  const dialled: string[] = [];
  const logged: string[] = [];
  /** Callbacks to answer the plain-HTTP requests the upstream is holding. */
  const held: ((body: string) => void)[] = [];
  let httpUpstream: Server;
  let httpUpstreamPort: number;

  beforeAll(async () => {
    // A TLS stand-in: accepts and holds the connection, echoing what it gets.
    upstream = createNetServer((socket) => socket.pipe(socket));
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    upstreamPort = (upstream.address() as AddressInfo).port;
    httpUpstream = createServer((req, res) => {
      req.resume();
      held.push((body) => res.end(body));
    });
    await new Promise<void>((resolve) => httpUpstream.listen(0, '127.0.0.1', resolve));
    httpUpstreamPort = (httpUpstream.address() as AddressInfo).port;
    proxy = createEgressProxy({
      lookup: async (host) =>
        host === PUBLIC_NAME ? [PUBLIC_ADDRESS] : Promise.reject(new Error('ENOTFOUND')),
      connect: (address, port) => {
        dialled.push(`${address}:${port}`);
        return connect({ host: '127.0.0.1', port: port === 80 ? httpUpstreamPort : upstreamPort });
      },
      log: (line) => logged.push(line),
      connectTimeoutMs: 2000,
      maxConnections: 1,
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    proxyPort = (proxy.address() as AddressInfo).port;
  });
  afterAll(async () => {
    await new Promise((r) => proxy.close(r));
    await new Promise((r) => upstream.close(r));
    httpUpstream.closeAllConnections();
    await new Promise((r) => httpUpstream.close(r));
  });

  /** A CONNECT; `head` resolves with the status line block once one arrives. */
  function tunnel() {
    const socket = connect({ host: '127.0.0.1', port: proxyPort });
    socket.on('error', () => {});
    socket.write(`CONNECT ${PUBLIC_NAME}:443 HTTP/1.1\r\nHost: ${PUBLIC_NAME}:443\r\n\r\n`);
    const head = new Promise<string>((resolve) => {
      let got = '';
      socket.on('data', function onData(chunk) {
        got += chunk.toString('latin1');
        if (got.includes('\r\n\r\n')) {
          socket.off('data', onData);
          resolve(got);
        }
      });
    });
    return { socket, head };
  }
  const settle = () => new Promise((r) => setTimeout(r, 150));
  const pending = Symbol('pending');
  const now = <T>(p: Promise<T>) =>
    Promise.race([p, new Promise<typeof pending>((r) => setImmediate(() => r(pending)))]);

  it('makes a tunnel past the ceiling wait for a slot instead of refusing it', async () => {
    dialled.length = 0;
    const first = tunnel();
    expect(await first.head).toMatch(/^HTTP\/1\.1 200/);
    const second = tunnel();
    await settle();
    expect(await now(second.head)).toBe(pending);
    expect(dialled).toHaveLength(1);
    expect(logged.some((l) => l.includes('at 1 upstream connections'))).toBe(true);
    first.socket.destroy();
    expect(await second.head).toMatch(/^HTTP\/1\.1 200/);
    expect(dialled).toHaveLength(2);
    second.socket.destroy();
  });

  it('forgets a waiting client that gives up, so it holds no slot', async () => {
    dialled.length = 0;
    const first = tunnel();
    expect(await first.head).toMatch(/^HTTP\/1\.1 200/);
    const quitter = tunnel();
    await settle();
    quitter.socket.destroy();
    await settle();
    first.socket.destroy();
    await settle();
    const next = tunnel();
    expect(await next.head).toMatch(/^HTTP\/1\.1 200/);
    // The quitter must not be dialled when a slot opens.
    expect(dialled).toHaveLength(2);
    next.socket.destroy();
  });

  it('queues plain HTTP the same way, and frees the slot when the response ends', async () => {
    dialled.length = 0;
    held.length = 0;
    const post = () =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = request(
          {
            host: '127.0.0.1',
            port: proxyPort,
            method: 'POST',
            path: `http://${PUBLIC_NAME}/hook`,
            agent: false,
          },
          (res) => {
            let body = '';
            res.on('data', (c) => {
              body += c;
            });
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
          },
        );
        req.on('error', reject);
        req.end('{}');
      });
    const first = post();
    const second = post();
    await settle();
    expect(held).toHaveLength(1);
    expect(dialled).toHaveLength(1);
    held[0]?.('one');
    expect(await first).toEqual({ status: 200, body: 'one' });
    await settle();
    expect(held).toHaveLength(2);
    held[1]?.('two');
    expect(await second).toEqual({ status: 200, body: 'two' });
  });

  /*
   * A CONNECT tunnel holds its slot until it closes, and Outpost v1.2.0 keeps
   * idle tunnels on purpose: its webhook client pools clamp(32 × C, 512,
   * max(4096, C)) warm connections for 90 s, its hookdeck client max(C, 2).
   * A default below that fills with idle tunnels once enough destinations
   * have been delivered to, and a delivery to any other host then waits up to
   * 90 s for Go to drop one.
   */
  it('takes its ceiling from the environment, above Outpost’s own pools by default', () => {
    const quiet = () => {};
    const pools = (c: number) =>
      Math.min(Math.max(32 * c, 512), Math.max(4096, c)) + Math.max(c, 2) + c;
    for (const c of [1, 4, 50, 200, 5000]) {
      const env = c === 1 ? {} : { DELIVERY_MAX_CONCURRENCY: String(c) };
      expect(maxConnectionsFrom(env, quiet), `C=${c}`).toBeGreaterThan(pools(c));
    }
    expect(maxConnectionsFrom({}, quiet)).toBe(579);
    // What Compose and the hosted Outpost template set.
    expect(maxConnectionsFrom({ DELIVERY_MAX_CONCURRENCY: '8' }, quiet)).toBe(592);
    const lines: string[] = [];
    expect(
      maxConnectionsFrom(
        { OCMGR_EGRESS_PROXY_MAX_CONNECTIONS: '10', DELIVERY_MAX_CONCURRENCY: '50' },
        (l) => lines.push(l),
      ),
    ).toBe(10);
    expect(lines[0]).toContain('below the');
    lines.length = 0;
    expect(
      maxConnectionsFrom({ OCMGR_EGRESS_PROXY_MAX_CONNECTIONS: '5000' }, (l) => lines.push(l)),
    ).toBe(5000);
    expect(lines).toEqual([]);
    expect(
      maxConnectionsFrom({ OCMGR_EGRESS_PROXY_MAX_CONNECTIONS: '0' }, (l) => lines.push(l)),
    ).toBe(579);
    expect(lines[0]).toContain('ignoring OCMGR_EGRESS_PROXY_MAX_CONNECTIONS');
  });
});

describe('DNS (review of PR #43)', () => {
  /** A one-answer DNS server: A queries get `address`, anything else no data; or silence. */
  async function dnsServer(address: string | null) {
    const socket = createSocket('udp4');
    socket.on('message', (msg, rinfo) => {
      if (address === null) return;
      let end = 12;
      while (msg[end] !== 0) end += (msg[end] as number) + 1;
      const question = msg.subarray(12, end + 5);
      const qtype = msg.readUInt16BE(end + 1);
      const header = Buffer.alloc(12);
      msg.copy(header, 0, 0, 2);
      header.writeUInt16BE(0x8180, 2);
      header.writeUInt16BE(1, 4);
      header.writeUInt16BE(qtype === 1 ? 1 : 0, 6);
      const answer =
        qtype === 1
          ? Buffer.concat([
              Buffer.from([0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4]),
              Buffer.from(address.split('.').map(Number)),
            ])
          : Buffer.alloc(0);
      socket.send(Buffer.concat([header, question, answer]), rinfo.port, rinfo.address);
    });
    await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve));
    return { server: `127.0.0.1:${socket.address().port}`, close: () => socket.close() };
  }

  it('resolves both families through c-ares and returns what it was told', async () => {
    const dns = await dnsServer('93.184.215.14');
    try {
      const lookup = createLookup({ servers: [dns.server], timeoutMs: 200, tries: 1 });
      expect(await lookup('hooks.example.com')).toEqual(['93.184.215.14']);
    } finally {
      dns.close();
    }
  });

  it('gives up on a name server that never answers, instead of holding a thread for it', async () => {
    const dns = await dnsServer(null);
    try {
      const lookup = createLookup({
        servers: [dns.server],
        timeoutMs: 100,
        tries: 1,
        deadlineMs: 1000,
      });
      const started = Date.now();
      const verdict = await isPublicHost('slow.example', lookup);
      expect(verdict).toMatchObject({ ok: false, dns: true });
      expect(Date.now() - started).toBeLessThan(1500);
    } finally {
      dns.close();
    }
  });

  it('refuses localhost with a trailing dot by name', async () => {
    const verdict = await isPublicHost('localhost.', async () => ['93.184.215.14']);
    expect(verdict).toMatchObject({ ok: false, dns: false });
  });
});

describe('the supervisor', () => {
  const script = join(ROOT, 'deploy/events/egress-proxy.mjs');

  function run(args: string[]) {
    return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, [script, ...args], { stdio: 'pipe' });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (c) => {
        stdout += c;
      });
      child.stderr.on('data', (c) => {
        stderr += c;
      });
      child.on('exit', (code) => resolve({ code, stdout, stderr }));
    });
  }

  it('binds, then runs the command and exits with its status', async () => {
    const r = await run([
      '--listen',
      '127.0.0.1:0',
      '--',
      process.execPath,
      '-e',
      'console.log("child ran"); process.exit(3)',
    ]);
    expect(r.stderr).toMatch(/listening on 127\.0\.0\.1:\d+; refusing private/);
    expect(r.stdout).toBe('child ran\n');
    expect(r.code).toBe(3);
  });

  it('exits non-zero without starting the command when it cannot bind', async () => {
    const taken = createServer();
    await new Promise<void>((resolve) => taken.listen(0, '127.0.0.1', resolve));
    const port = (taken.address() as AddressInfo).port;
    try {
      const r = await run([
        '--listen',
        `127.0.0.1:${port}`,
        '--',
        process.execPath,
        '-e',
        'console.log("child ran")',
      ]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain(`cannot listen on 127.0.0.1:${port}: EADDRINUSE`);
      expect(r.stdout).toBe('');
    } finally {
      await new Promise((r) => taken.close(r));
    }
  });

  it('refuses a non-loopback listen address', async () => {
    const r = await run(['--listen', '0.0.0.0:3128']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('loopback');
  });

  /**
   * As PID 1 a signal with no handler is ignored, so the handler
   * has to exist before the bind rather than inside its callback. Here the
   * bind is held forever by a preload, and the process is not PID 1, so an
   * unhandled SIGTERM would kill it by signal; a handled one exits with a code.
   */
  it('exits on SIGTERM that arrives before it has bound, without starting the command', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ocmgr-egress-proxy-'));
    const preload = join(dir, 'hold-listen.cjs');
    writeFileSync(
      preload,
      // A bind that never completes, and keeps the process alive as a pending
      // one would.
      "require('node:net').Server.prototype.listen = function () { setInterval(() => {}, 60000); process.stderr.write('ocmgr-test: listen held\\n'); return this; };\n",
    );
    try {
      const child = spawn(
        process.execPath,
        [
          '--require',
          preload,
          script,
          '--listen',
          '127.0.0.1:0',
          '--',
          process.execPath,
          '-e',
          'console.log("child ran")',
        ],
        { stdio: 'pipe' },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (c) => {
        stdout += c;
      });
      const held = new Promise<void>((resolve) =>
        child.stderr.on('data', (c) => {
          stderr += c;
          if (stderr.includes('listen held')) resolve();
        }),
      );
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolve) => child.on('exit', (code, signal) => resolve({ code, signal })),
      );
      await held;
      child.kill('SIGTERM');
      const r = await exited;
      expect(r).toEqual({ code: 143, signal: null });
      expect(stderr).toContain('SIGTERM with no command running; exiting');
      expect(stdout).toBe('');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /**
   * Outpost v1.2.0 marks a RabbitMQ consumer failed for good after
   * a broker restart and stays up answering 503 on /healthz; Fly's health
   * checks report that and restart nothing. The supervisor restarts it by
   * exiting. The fake command is an HTTP server whose answers follow a script
   * (`200,200,503*`: two healthy answers, then 503 for ever); it reports the
   * SIGTERM it gets and exits 0, as a graceful Outpost shutdown would.
   */
  describe('the health watch', () => {
    const fake = `
      const http = require('node:http');
      const plan = process.env.PLAN.split(',');
      let n = 0;
      const server = http.createServer((req, res) => {
        const step = plan[Math.min(n++, plan.length - 1)];
        if (step === 'close') { server.close(); req.socket.destroy(); return; }
        const status = Number(step.replace('*', ''));
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: status === 200 ? 'healthy' : 'failed',
          workers: { 'deliverymq-consumer': { status: status === 200 ? 'healthy' : 'failed' } } }));
      });
      server.listen(Number(process.env.PORT), '127.0.0.1');
      process.on('SIGTERM', () => { console.log('child got SIGTERM'); process.exit(0); });
      setInterval(() => {}, 60_000);
      if (process.env.LIFETIME_MS) setTimeout(() => process.exit(Number(process.env.EXIT ?? 0)), Number(process.env.LIFETIME_MS));
    `;
    async function freePort() {
      const s = createServer();
      await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
      const { port } = s.address() as AddressInfo;
      await new Promise((resolve) => s.close(resolve));
      return port;
    }
    async function watched(
      env: Record<string, string>,
      onArmed?: (child: ReturnType<typeof spawn>) => void,
    ) {
      const port = await freePort();
      const child = spawn(
        process.execPath,
        [
          script,
          '--listen',
          '127.0.0.1:0',
          '--health-url',
          `http://127.0.0.1:${port}/healthz`,
          '--health-interval-ms',
          '50',
          '--health-unhealthy-ms',
          env.UNHEALTHY_MS ?? '400',
          ...(env.STARTUP_MS ? ['--health-startup-ms', env.STARTUP_MS] : []),
          '--',
          process.execPath,
          '-e',
          fake,
        ],
        { stdio: 'pipe', env: { ...process.env, ...env, PORT: String(port) } },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (c) => {
        stdout += c;
      });
      child.stderr.on('data', (c) => {
        stderr += c;
        if (onArmed && stderr.includes('answered healthy')) {
          const armed = onArmed;
          onArmed = undefined;
          armed(child);
        }
      });
      const started = Date.now();
      const code = await new Promise<number | null>((resolve) => child.on('exit', resolve));
      return { code, stdout, stderr, ms: Date.now() - started };
    }

    it('stops the command and exits 1 when its health endpoint turns unhealthy and stays so', async () => {
      const r = await watched({ PLAN: '200,200,503' });
      expect(r.stderr).toContain(
        `answered healthy; asking every 50ms, and stopping the command if it stays unhealthy for 400ms`,
      );
      expect(r.stderr).toMatch(
        /health: http:\/\/127\.0\.0\.1:\d+\/healthz answered 503 \{"status":"failed","workers":\{"deliverymq-consumer"/,
      );
      expect(r.stderr).toMatch(
        /unhealthy for (?:\d+ms|[\d.]+s) \(last answer: 503 .*\); stopping the command so it is restarted/,
      );
      // A clean shutdown after an unhealthy probe must not count as success.
      expect(r.stdout).toBe('child got SIGTERM\n');
      expect(r.code).toBe(1);
    });

    it('treats an endpoint that stops answering as unhealthy', async () => {
      const r = await watched({ PLAN: '200,close' });
      expect(r.stderr).toMatch(/answered ECONNREFUSED|answered ECONNRESET/);
      expect(r.stderr).toContain('stopping the command so it is restarted');
      expect(r.code).toBe(1);
    });

    it('starts the count again when the endpoint recovers inside the window', async () => {
      const r = await watched({
        PLAN: '200,503,503,200',
        LIFETIME_MS: '1500',
        EXIT: '0',
        // Generous, so a loaded machine's slow probes cannot cross it.
        UNHEALTHY_MS: '5000',
      });
      expect(r.stderr).toMatch(/healthy again after (?:\d+ms|[\d.]+s)/);
      expect(r.stderr).not.toContain('stopping the command so it is restarted');
      expect(r.stdout).toBe('');
      expect(r.code).toBe(0);
    });

    it('does nothing until the endpoint has answered healthy once', async () => {
      // A command still starting, or one with no health endpoint at all, is
      // not unhealthy: it exits with its own status, unhurried.
      const r = await watched({ PLAN: '503', LIFETIME_MS: '1000', EXIT: '5' });
      expect(r.stderr).not.toContain('health:');
      expect(r.stdout).toBe('');
      expect(r.code).toBe(5);
    });

    it('stops a command that never answers healthy once its startup grace is over', async () => {
      // A worker that fails before the first probe leaves Outpost answering 503
      // from its first second; without a grace it would never be watched at
      // all. Both a 503 and an endpoint that never comes up count.
      for (const plan of ['503', 'close']) {
        const r = await watched({ PLAN: plan, STARTUP_MS: '400', LIFETIME_MS: '20000' });
        expect(r.stderr, plan).toMatch(
          /health: http:\/\/127\.0\.0\.1:\d+\/healthz has not answered healthy in (?:\d+ms|[\d.]+s) since the command started \(last answer: (?:503 \{"status":"failed"|ECONNREFUSED|ECONNRESET).*\); stopping the command so it is restarted/,
        );
        expect(r.stderr, plan).not.toContain('answered healthy;');
        expect(r.stdout, plan).toBe('child got SIGTERM\n');
        expect(r.code, plan).toBe(1);
        expect(r.ms, plan).toBeLessThan(15_000);
      }
    });

    it('leaves a platform stop to the command, with the command’s own status', async () => {
      const r = await watched({ PLAN: '200,503' }, (child) => child.kill('SIGTERM'));
      expect(r.stdout).toBe('child got SIGTERM\n');
      expect(r.stderr).not.toContain('stopping the command so it is restarted');
      expect(r.code).toBe(0);
    });
  });
});
