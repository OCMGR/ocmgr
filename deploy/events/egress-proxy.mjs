// The delivery egress boundary for the events image (ADR 0017).
//
// The pinned Outpost binary sends webhooks with Go's standard HTTP client and,
// as OCMGR runs it, has no private-network restriction of its own: it will
// deliver to a private, loopback, link-local or metadata address. (Its opt-in
// guard covers webhook destinations only; its webhook client does not follow
// redirects, but its hookdeck client does.) This is the forward proxy it is
// pointed at under OCMGR_EGRESS_PRIVATE=deny. It
//
// - listens on loopback only, and forwards plain HTTP (absolute-form requests)
//   and CONNECT tunnels for HTTPS, nothing else;
// - resolves every destination itself and refuses it unless *every* address is
//   public, then connects to the address it checked, so a second lookup cannot
//   rebind the name between the check and the connection;
// - checks each request on its own, so every redirect hop — a new request
//   through the proxy — is checked again.
//
// Refusals are 502s carrying `x-envoy-response-flags`, the vocabulary Outpost
// v1.11.1's proxy transport classifies: a refused delivery is recorded as a
// failed attempt against the destination. A 401/403/407 would instead be read
// as a proxy fault and redelivered forever.
//
// It is not a sandbox. It governs HTTP(S) and CONNECT tunnels that are sent
// through it: Outpost's DESTINATIONS_PROXY_URL sends webhooks, and tunnels
// RabbitMQ (AMQP) and Kafka, through it. Transports that open their own sockets
// (the cloud queue SDKs) are not covered, which is why the app offers only
// webhook, hookdeck and rabbitmq destinations under deny.
//
// Run as `node egress-proxy.mjs --listen 127.0.0.1:3128 -- <command...>` it
// binds first, then starts the command, forwards signals to it and exits with
// its status; it exits 1 without starting anything if it cannot bind, and
// 128+n on a terminating signal that arrives before the command exists. No npm
// dependencies: this file is copied into a third-party image on its own.
//
// With `--health-url http://127.0.0.1:3333/healthz` it also watches the
// command's own health endpoint. Outpost reports a worker recovering within
// its opt-in budget as degraded/200; exhaustion is 503. It keeps the failed
// process running for an orchestrator to restart, which Fly's health checks
// do not do. This HTTP-status watchdog therefore leaves bounded recovery
// alone and restarts failed processes. Once the endpoint has answered
// healthy, an endpoint that then stays unhealthy for
// `--health-unhealthy-ms` stops the command and exits 1, so the platform's
// restart policy restarts it. One that has not answered healthy at all within
// `--health-startup-ms` (five minutes) is stopped the same way: a worker that
// fails in its first seconds, before the first probe, would otherwise leave a
// process that was never healthy running unwatched for good.
import { spawn } from 'node:child_process';
import http from 'node:http';
import { BlockList, isIP, connect as netConnect } from 'node:net';
import { constants } from 'node:os';
import { pathToFileURL } from 'node:url';

// ---------------------------------------------------------------------------
// Address classification.
//
// Copied from packages/egress/src/index.ts (`bareIp`, the reserved ranges,
// `isPublicIp`, `isPublicHost`) rather than imported: this file runs inside
// the Outpost image, which carries no workspace packages. Keep the two in
// step; test/egress-proxy.test.ts runs both over the same addresses.
// ---------------------------------------------------------------------------

/** URL authorities carry brackets; scoped IPv6 literals can carry a zone. */
function bareIp(address) {
  return address.replace(/^\[|\]$/g, '').split('%')[0] ?? '';
}

const reservedAddresses = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
  ['255.255.255.255', 32],
]) {
  reservedAddresses.addSubnet(address, prefix, 'ipv4');
}
for (const [address, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['::', 96], // Deprecated IPv4-compatible addresses.
  // Do not block ::ffff:0:0/96: BlockList applies that rule to ALL IPv4 too.
  // Its IPv4 rules already classify mapped addresses in every IPv6 spelling.
  ['64:ff9b::', 96], // NAT64 well-known prefix.
  ['64:ff9b:1::', 48], // NAT64 local-use prefix.
  ['2002::', 16], // 6to4, including its embedded IPv4 destinations.
  ['2001::', 32], // Teredo, including its embedded IPv4 destinations.
  ['2001:db8::', 32],
  ['fc00::', 7], // ULA, which includes Fly's 6PN (fdaa::/16).
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
  ['100::', 64],
  // IPv4-translated (SIIT, RFC 2765): ::ffff:0:a.b.c.d. Distinct from the
  // mapped ::ffff:0:0/96 above, so it does not trip the BlockList caveat.
  ['::ffff:0:0:0', 96],
  ['2001:2::', 48], // Benchmarking (RFC 5180).
  ['2001:10::', 28], // ORCHID, deprecated (RFC 4843).
  ['2001:20::', 28], // ORCHIDv2 (RFC 7343).
  ['3fff::', 20], // Documentation (RFC 9637).
  ['5f00::', 16], // SRv6 SIDs (RFC 9602).
]) {
  reservedAddresses.addSubnet(address, prefix, 'ipv6');
}

/** Valid IP outside the reserved ranges, including mapped IPv4 in any spelling. */
export function isPublicIp(address) {
  const ip = bareIp(address);
  const family = isIP(ip);
  return family !== 0 && !reservedAddresses.check(ip, family === 4 ? 'ipv4' : 'ipv6');
}

/**
 * DNS through c-ares, bounded in time. Not `dns.lookup`: getaddrinfo runs on
 * libuv's four-thread pool with no timeout of its own, so one destination whose
 * name server never answers could hold every thread and stall delivery for
 * every other tenant. c-ares queries are asynchronous and carry a timeout.
 * /etc/hosts is not consulted, which only ever refuses more: `localhost` is
 * refused by name in `isPublicHost`, and a name nothing public answers for
 * does not resolve.
 */
export function createLookup(options = {}) {
  const timeoutMs = options.timeoutMs ?? 2500;
  const tries = options.tries ?? 2;
  const deadlineMs = options.deadlineMs ?? 10_000;
  return async function lookup(hostname) {
    const { Resolver } = await import('node:dns/promises');
    const resolver = new Resolver({ timeout: timeoutMs, tries });
    if (options.servers) resolver.setServers(options.servers);
    // Each family settles on its own. No record of one family is an empty
    // answer; any other error is that family's failure, not the lookup's.
    const family = (query) =>
      query.then(
        (addresses) => ({ addresses }),
        (error) =>
          error?.code === 'ENODATA' || error?.code === 'ENOTFOUND' ? { addresses: [] } : { error },
      );
    // The deadline cancels whatever is still outstanding, which rejects it
    // (ECANCELLED) and so settles it as a failure; a family that already
    // answered keeps its answer.
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      resolver.cancel();
    }, deadlineMs);
    try {
      const answers = await Promise.all([
        family(resolver.resolve4(hostname)),
        family(resolver.resolve6(hostname)),
      ]);
      return unionOfFamilies(hostname, answers, timedOut);
    } finally {
      clearTimeout(timer);
    }
  };
}

/**
 * The addresses of every family that answered, when any did, as in
 * `@ocmgr/egress`. A name server that answers A but SERVFAILs, refuses or drops
 * AAAA is common; failing the whole lookup would refuse a public destination
 * as a DNS failure. Returning only what answered is safe because
 * `isPublicHost` checks every address returned and
 * the proxy connects only to an address it checked. The lookup fails only when
 * no family produced an address and at least one failed.
 */
function unionOfFamilies(hostname, answers, timedOut) {
  const addresses = answers.flatMap((answer) => ('addresses' in answer ? answer.addresses : []));
  if (addresses.length > 0) return addresses;
  const failed = answers.find((answer) => 'error' in answer);
  if (failed === undefined) return [];
  if (timedOut) {
    throw Object.assign(new Error(`lookup of ${hostname} timed out`), { code: 'ETIMEOUT' });
  }
  throw failed.error;
}

export const defaultLookup = createLookup();

/**
 * Resolve `hostname` and say whether every address it answers with is public.
 * *Every*, not *any*: a name that resolves to one public and one loopback
 * address is a name whose connection could go to either.
 */
export async function isPublicHost(hostname, lookup) {
  // A trailing dot names the same host (`localhost.` is `localhost`).
  const host = bareIp(hostname.toLowerCase()).replace(/\.+$/, '');
  if (host === '') return { ok: false, dns: false, why: 'no host' };
  if (isIP(host) !== 0) {
    return isPublicIp(host)
      ? { ok: true, addresses: [host] }
      : { ok: false, dns: false, why: `private address ${host}` };
  }
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    return { ok: false, dns: false, why: `private host ${host}` };
  }
  let addresses;
  try {
    addresses = await lookup(host);
  } catch (err) {
    return {
      ok: false,
      dns: true,
      why: `dns: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (addresses.length === 0) return { ok: false, dns: true, why: `${host} does not resolve` };
  const bad = addresses.find((a) => !isPublicIp(a));
  if (bad !== undefined)
    return { ok: false, dns: false, why: `${host} resolves to private address ${bad}` };
  return { ok: true, addresses };
}

// ---------------------------------------------------------------------------
// The proxy.
// ---------------------------------------------------------------------------

/** Outpost maps these to `network_unreachable`, `dns_error`, `connection_refused`, `timeout`. */
const FLAGS = { denied: 'NR', dns: 'DF', connect: 'UF', timeout: 'UT' };
const DETAILS = {
  denied: 'ocmgr_egress_private_destination',
  dns: 'ocmgr_egress_unresolved_destination',
  connect: 'ocmgr_egress_upstream_connect_failed',
  timeout: 'ocmgr_egress_upstream_timeout',
};
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

function defaultConnect(address, port) {
  return netConnect({ host: address, port });
}

function defaultLog(line) {
  process.stderr.write(`ocmgr-egress-proxy: ${line}\n`);
}

/**
 * `host` and `port` from a CONNECT authority, canonicalised the way a URL
 * parser would (numeric IPv4 forms become dotted quads), or `null`.
 */
export function parseAuthority(authority) {
  const match = /^(\[[0-9a-fA-F:.]+\]|[^\s:/?#@[\]]+):(\d{1,5})$/.exec(authority ?? '');
  if (!match) return null;
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  let hostname;
  try {
    hostname = new URL(`http://${match[1]}/`).hostname;
  } catch {
    return null;
  }
  return { host: bareIp(hostname), port };
}

/** Headers to send on: no hop-by-hop headers, none named in Connection, no proxy credentials. */
function forwardHeaders(headers) {
  const named = new Set(
    String(headers.connection ?? '')
      .split(',')
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
  );
  const out = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined || HOP_BY_HOP.has(key) || named.has(key)) continue;
    out[key] = value;
  }
  return out;
}

/**
 * A destination's response headers, minus hop-by-hop ones and any
 * `x-envoy-*`: Outpost reads those flags on plain HTTP as this proxy's own
 * verdict, so only a refusal written here may carry them.
 */
function upstreamHeaders(headers) {
  const out = forwardHeaders(headers);
  for (const key of Object.keys(out)) if (key.startsWith('x-envoy-')) delete out[key];
  return out;
}

/**
 * The proxy server. `lookup` and `connect` are the test seams: a test resolves
 * a public name to a public address and connects that address to a loopback
 * server, and so never reaches the internet.
 */
export function createEgressProxy(options = {}) {
  const lookup = options.lookup ?? defaultLookup;
  const connect = options.connect ?? defaultConnect;
  const log = options.log ?? defaultLog;
  const connectTimeoutMs = options.connectTimeoutMs ?? 10_000;
  const idleTimeoutMs = options.idleTimeoutMs ?? 120_000;
  const maxConnections = options.maxConnections ?? Number.POSITIVE_INFINITY;

  /*
   * At most `maxConnections` forwards at once: each is one upstream socket
   * plus its DNS, and a forward past the ceiling *waits* for a
   * slot rather than being refused. Go classifies a failure to reach its proxy
   * as the proxy's fault and redelivers without end, so turning away a
   * connection would be a redelivery loop, not backpressure; and a 502 here
   * would record a failed attempt against a destination that did nothing
   * wrong. A waiting client that gives up leaves the queue, so the wait is
   * bounded by Outpost's own delivery timeout. Queued connections hold one
   * descriptor and no upstream, and only loopback clients can reach this.
   */
  let active = 0;
  const waiting = [];
  let saturated = false;
  /** Resolves with a `release` for one slot, or `null` if `gone` closed first. */
  function acquire(gone) {
    return new Promise((resolve) => {
      const grant = () => {
        active++;
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          active--;
          drain();
        });
      };
      if (active < maxConnections && waiting.length === 0) {
        grant();
        return;
      }
      if (!saturated) {
        saturated = true;
        log(`at ${maxConnections} upstream connections; further requests wait for one to close`);
      }
      const entry = { grant, cancel: () => resolve(null), gone };
      waiting.push(entry);
      gone.once('close', () => {
        const index = waiting.indexOf(entry);
        if (index === -1) return;
        waiting.splice(index, 1);
        resolve(null);
      });
    });
  }
  function drain() {
    while (active < maxConnections && waiting.length > 0) {
      const entry = waiting.shift();
      if (entry.gone.destroyed) entry.cancel();
      else entry.grant();
    }
    if (waiting.length === 0) saturated = false;
  }

  /** Check one destination; log a refusal (host and port only, never a path). */
  async function check(host, port) {
    const result = await isPublicHost(host, lookup);
    if (result.ok) {
      const address = result.addresses[0];
      return { ok: true, address };
    }
    log(`refused ${host.includes(':') ? `[${host}]` : host}:${port}: ${result.why}`);
    return { ok: false, kind: result.dns ? 'dns' : 'denied' };
  }

  function refuseRequest(res, kind) {
    const status = kind === 'timeout' ? 504 : 502;
    res.writeHead(status, {
      'content-type': 'text/plain; charset=utf-8',
      'x-envoy-response-flags': FLAGS[kind],
      'x-envoy-response-code-details': DETAILS[kind],
    });
    res.end(`${DETAILS[kind]}\n`);
  }

  function refuseSocket(socket, kind) {
    const status = kind === 'timeout' ? '504 Gateway Timeout' : '502 Bad Gateway';
    socket.end(
      `HTTP/1.1 ${status}\r\nx-envoy-response-flags: ${FLAGS[kind]}\r\n` +
        `x-envoy-response-code-details: ${DETAILS[kind]}\r\n` +
        'content-length: 0\r\nconnection: close\r\n\r\n',
    );
  }

  /** Plain HTTP: an absolute-form request, forwarded to the checked address. */
  async function onRequest(req, res) {
    let target;
    try {
      target = new URL(req.url ?? '');
    } catch {
      target = null;
    }
    // Origin-form requests would make this a reverse proxy for whoever can
    // reach loopback; https:// in absolute form is a client that should have
    // sent CONNECT. Neither is something Outpost sends.
    if (target === null || target.protocol !== 'http:' || target.username || target.password) {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('absolute http:// request or CONNECT required\n');
      return;
    }
    const host = bareIp(target.hostname);
    const port = Number(target.port || 80);
    const release = await acquire(res);
    if (release === null) return;
    res.once('close', release);
    const verdict = await check(host, port);
    if (!verdict.ok) {
      req.resume();
      refuseRequest(res, verdict.kind);
      return;
    }
    const headers = forwardHeaders(req.headers);
    headers.host = target.host;
    const upstream = http.request({
      method: req.method,
      path: `${target.pathname}${target.search}`,
      headers,
      setHost: false,
      // No agent: with `createConnection` and no agent, Node dials exactly this
      // socket, to the address that was checked, once per request.
      createConnection: () => connect(verdict.address, port),
    });
    let answered = false;
    upstream.setTimeout(connectTimeoutMs + idleTimeoutMs, () => {
      upstream.destroy(Object.assign(new Error('upstream timeout'), { code: 'ETIMEDOUT' }));
    });
    upstream.on('response', (up) => {
      answered = true;
      const status = up.statusCode ?? 0;
      // The destination is not trusted to speak valid HTTP. A status or header
      // Node will not write back must not throw here, where it would reach
      // `uncaughtException` and stop delivery for everybody; it is the
      // destination's failure instead. The reason phrase is not forwarded.
      try {
        if (status < 200 || status > 599) throw new Error(`status ${status}`);
        res.writeHead(status, upstreamHeaders(up.headers));
      } catch {
        if (!res.headersSent) refuseRequest(res, 'connect');
        else res.destroy();
        up.destroy();
        upstream.destroy();
        return;
      }
      up.pipe(res);
      up.on('error', () => res.destroy());
    });
    // A 101 is not something a webhook gets to turn this connection into.
    upstream.on('upgrade', (_up, upSocket) => {
      answered = true;
      if (!res.headersSent) refuseRequest(res, 'connect');
      upSocket.destroy();
    });
    res.on('close', () => {
      if (!res.writableFinished) upstream.destroy();
    });
    upstream.on('error', (err) => {
      if (answered || res.headersSent) {
        res.destroy();
        return;
      }
      refuseRequest(res, err.code === 'ETIMEDOUT' ? 'timeout' : 'connect');
    });
    req.pipe(upstream);
    req.on('error', () => upstream.destroy());
  }

  /** HTTPS: a CONNECT tunnel to the checked address; TLS stays end to end. */
  async function onConnect(req, socket, head) {
    socket.on('error', () => {});
    const authority = parseAuthority(req.url);
    if (authority === null) {
      socket.end('HTTP/1.1 400 Bad Request\r\ncontent-length: 0\r\nconnection: close\r\n\r\n');
      return;
    }
    // A tunnel socket is handed over paused, and a paused socket never sees its
    // client leave. So it is read while it waits for a slot: anything a client
    // sends early is kept for the upstream, a half-close means it gave up, and
    // a client that sends more than a TLS hello's worth before its answer is
    // not one this proxy serves.
    const early = [head];
    let earlyBytes = head?.length ?? 0;
    const hold = (chunk) => {
      early.push(chunk);
      earlyBytes += chunk.length;
      if (earlyBytes > 65_536) socket.destroy();
    };
    const gaveUp = () => socket.destroy();
    socket.on('data', hold);
    socket.once('end', gaveUp);
    const release = await acquire(socket);
    socket.off('data', hold);
    socket.off('end', gaveUp);
    socket.pause();
    if (release === null) return;
    socket.once('close', release);
    if (socket.destroyed) {
      release();
      return;
    }
    head = Buffer.concat(early.filter((c) => c && c.length > 0));
    const verdict = await check(authority.host, authority.port);
    if (!verdict.ok) {
      refuseSocket(socket, verdict.kind);
      return;
    }
    const upstream = connect(verdict.address, authority.port);
    let established = false;
    const fail = (kind) => {
      upstream.destroy();
      if (established) socket.destroy();
      else refuseSocket(socket, kind);
    };
    upstream.setTimeout(connectTimeoutMs, () => fail('timeout'));
    upstream.once('connect', () => {
      established = true;
      upstream.setTimeout(idleTimeoutMs, () => {
        upstream.destroy();
        socket.destroy();
      });
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length > 0) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on('error', () => fail('connect'));
    socket.on('close', () => upstream.destroy());
    // Only a live tunnel is torn down with its upstream: before that, the
    // refusal written by `fail` must be allowed to reach the client.
    upstream.on('close', () => {
      if (established) socket.destroy();
    });
  }

  const server = http.createServer((req, res) => {
    onRequest(req, res).catch(() => {
      if (!res.headersSent) refuseRequest(res, 'connect');
      else res.destroy();
    });
  });
  server.on('connect', (req, socket, head) => {
    onConnect(req, socket, head).catch(() => socket.destroy());
  });
  server.on('upgrade', (_req, socket) => {
    socket.end('HTTP/1.1 501 Not Implemented\r\ncontent-length: 0\r\nconnection: close\r\n\r\n');
  });
  return server;
}

// ---------------------------------------------------------------------------
// The supervisor: bind, then run the command behind the proxy.
// ---------------------------------------------------------------------------

const LOOPBACK = new Set(['127.0.0.1', '::1']);

/** Headroom above Outpost's own pools, for its other clients and a burst. */
const CEILING_MARGIN = 64;

/**
 * The most connections Outpost v1.11.1's own delivery clients can hold open
 * through this proxy at once, for a delivery pool of `concurrency` workers.
 *
 * A CONNECT tunnel holds its slot until it closes, and Outpost keeps idle
 * tunnels deliberately: its webhook client pools
 * `clamp(32 × C, 512, max(4096, C))` idle connections across hosts for Go's
 * 90 s idle timeout (`internal/destregistry/connpool.go`, SizeFanOutPool),
 * and its hookdeck client `max(C, 2)` (SizeSingleHostPool). Each of those is a
 * tunnel here. A ceiling below that pool fills with warm tunnels once enough
 * destinations have been delivered to within a minute and a half, and every
 * delivery to another host then waits for Go to drop an idle one — up to 90 s,
 * longer than a delivery's own timeout. So the default sits above the pool
 * plus one in-flight connection per worker; the ceiling bounds what the pool
 * does not.
 */
function outpostPoolCeiling(concurrency) {
  const c = Math.max(1, concurrency);
  const webhookIdle = Math.min(Math.max(32 * c, 512), Math.max(4096, c));
  const hookdeckIdle = Math.max(c, 2);
  return webhookIdle + hookdeckIdle + c + CEILING_MARGIN;
}

/**
 * How many forwards may be open at once. `OCMGR_EGRESS_PROXY_MAX_CONNECTIONS`
 * when it is a positive integer; otherwise the most Outpost's own connection
 * pools can hold for its `DELIVERY_MAX_CONCURRENCY` (the same environment
 * reaches both processes; unset is Outpost's default of 1), with headroom:
 * 579 for one worker, 592 for the eight Compose and Fly set. An explicit
 * value below that is honoured with a warning because idle pooled tunnels can
 * then hold every slot. A value that is
 * not a positive integer is reported and ignored rather than refusing to
 * start: a typo must not stop delivery.
 */
export function maxConnectionsFrom(env = process.env, log = defaultLog) {
  const positive = (value) => (/^[1-9][0-9]{0,6}$/.test(value ?? '') ? Number(value) : null);
  const delivery = positive(env.DELIVERY_MAX_CONCURRENCY);
  const pooled = outpostPoolCeiling(delivery ?? 1);
  const explicit = env.OCMGR_EGRESS_PROXY_MAX_CONNECTIONS;
  if (explicit !== undefined && explicit !== '') {
    const n = positive(explicit);
    if (n !== null) {
      if (n < pooled)
        log(
          `OCMGR_EGRESS_PROXY_MAX_CONNECTIONS=${n} is below the ${pooled} connections Outpost's own pools may hold open; idle tunnels can fill it and delay deliveries to other hosts`,
        );
      return n;
    }
    log(
      `ignoring OCMGR_EGRESS_PROXY_MAX_CONNECTIONS=${JSON.stringify(explicit)}: not a positive integer`,
    );
  }
  return pooled;
}
const SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP', 'SIGQUIT', 'SIGUSR1', 'SIGUSR2'];
/** The ones whose default action ends a process; SIGUSR1/2 wait for the command. */
const TERMINATING = new Set(['SIGTERM', 'SIGINT', 'SIGHUP', 'SIGQUIT']);

export function parseArgs(argv) {
  let listen = '127.0.0.1:3128';
  let command = [];
  let healthUrl = null;
  const timing = {
    '--health-interval-ms': 10_000,
    '--health-unhealthy-ms': 60_000,
    '--health-startup-ms': 300_000,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      command = argv.slice(i + 1);
      break;
    }
    if (arg === '--listen' && argv[i + 1] !== undefined) {
      listen = argv[++i];
      continue;
    }
    if (arg === '--health-url' && argv[i + 1] !== undefined) {
      healthUrl = argv[++i];
      continue;
    }
    if (arg in timing && argv[i + 1] !== undefined) {
      const value = argv[++i];
      if (!/^[1-9][0-9]{0,8}$/.test(value))
        throw new Error(`${arg} must be a positive number of milliseconds, not ${value}`);
      timing[arg] = Number(value);
      continue;
    }
    throw new Error(`unknown argument ${arg}`);
  }
  const match = /^(\[[0-9a-fA-F:.]+\]|[0-9.]+):(\d{1,5})$/.exec(listen);
  const port = Number(match?.[2]);
  if (!match || port > 65535) throw new Error(`--listen must be host:port, not ${listen}`);
  const host = bareIp(match[1]);
  // Port 0 asks the kernel for one, which only a test wants.
  if (!LOOPBACK.has(host)) throw new Error(`--listen must be a loopback address, not ${host}`);
  let health = null;
  if (healthUrl !== null) {
    let url;
    try {
      url = new URL(healthUrl);
    } catch {
      url = null;
    }
    // The command's own endpoint, asked directly: never a remote host, and
    // never through the proxy this process is.
    if (url === null || url.protocol !== 'http:' || !LOOPBACK.has(bareIp(url.hostname)))
      throw new Error(`--health-url must be an http:// loopback URL, not ${healthUrl}`);
    health = {
      url: url.href,
      intervalMs: timing['--health-interval-ms'],
      unhealthyMs: timing['--health-unhealthy-ms'],
      startupMs: timing['--health-startup-ms'],
    };
  }
  return { host, port, command, health };
}

/** `60s`, `1.5s`, `400ms`: durations for log lines. */
function seconds(ms) {
  return ms < 1000 ? `${Math.round(ms)}ms` : `${Math.round(ms / 100) / 10}s`;
}

/**
 * Ask `url` every `intervalMs`. Until it has answered 2xx once, a command is
 * still starting and is not unhealthy, for up to `startupMs`: past that with no
 * healthy answer at all, `onUnhealthy` is called. After the first healthy
 * answer, every probe that is not a 2xx — a 503, a refused connection, no
 * answer within five seconds — counts, and `onUnhealthy` is called once when
 * they have run unbroken for `unhealthyMs`. A healthy answer in between starts
 * the count again. Returns a function that stops the watch.
 */
export function watchHealth({
  url,
  intervalMs,
  unhealthyMs,
  startupMs = 300_000,
  log = defaultLog,
  onUnhealthy,
}) {
  // The next probe is scheduled when this one ends, so they never overlap.
  const timeoutMs = 5_000;
  let armed = false;
  let since = null;
  let stopped = false;
  let timer = null;
  const begun = Date.now();
  const probe = () =>
    new Promise((resolve) => {
      // No agent: one connection per probe, closed after it.
      const req = http.get(url, { agent: false, timeout: timeoutMs }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          if (body.length < 300) body += chunk;
        });
        res.on('error', () => resolve({ ok: false, what: 'a broken response' }));
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          const detail = body.replace(/\s+/g, ' ').trim().slice(0, 300);
          resolve({
            ok: status >= 200 && status < 300,
            what: `${status}${detail ? ` ${detail}` : ''}`,
          });
        });
      });
      req.on('timeout', () =>
        req.destroy(Object.assign(new Error('no answer'), { code: 'ETIMEDOUT' })),
      );
      req.on('error', (err) => resolve({ ok: false, what: err.code ?? err.message }));
    });
  const tick = async () => {
    const result = await probe();
    if (stopped) return;
    const now = Date.now();
    if (result.ok) {
      if (!armed)
        log(
          `health: ${url} answered healthy; asking every ${seconds(intervalMs)}, and stopping the command if it stays unhealthy for ${seconds(unhealthyMs)}`,
        );
      else if (since !== null) log(`health: ${url} healthy again after ${seconds(now - since)}`);
      armed = true;
      since = null;
    } else if (!armed) {
      if (now - begun >= startupMs) {
        stopped = true;
        log(
          `health: ${url} has not answered healthy in ${seconds(now - begun)} since the command started (last answer: ${result.what}); stopping the command so it is restarted`,
        );
        onUnhealthy();
        return;
      }
    } else {
      if (since === null) {
        since = now;
        log(`health: ${url} answered ${result.what}`);
      }
      if (now - since >= unhealthyMs) {
        stopped = true;
        log(
          `health: ${url} unhealthy for ${seconds(now - since)} (last answer: ${result.what}); stopping the command so it is restarted`,
        );
        onUnhealthy();
        return;
      }
    }
    timer = setTimeout(tick, intervalMs);
  };
  timer = setTimeout(tick, intervalMs);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

export function main(argv = process.argv.slice(2), log = defaultLog) {
  let config;
  try {
    config = parseArgs(argv);
  } catch (err) {
    log(err instanceof Error ? err.message : String(err));
    process.exit(2);
  }
  const maxConnections = maxConnectionsFrom(process.env, log);
  const server = createEgressProxy({ log, maxConnections });
  let child = null;
  let stopWatch = () => {};
  /** Set when this process stopped the command: the status to exit with. */
  let verdict = null;
  // Register before anything can be slow. As PID 1 in a container a signal
  // with no handler is ignored, so a stop before the proxy binds would wait
  // for the bind or the kill timeout. Once the command runs, every signal is
  // its to handle; before that there is nothing to hand one to, so a
  // terminating signal exits at once with the shell's signal exit status,
  // and nothing is started afterwards.
  for (const signal of SIGNALS) {
    process.on(signal, () => {
      if (child !== null) {
        // A stop is the platform's to make; the health watch has no say in it.
        if (TERMINATING.has(signal)) stopWatch();
        child.kill(signal);
        return;
      }
      if (!TERMINATING.has(signal)) return;
      log(`${signal} with no command running; exiting`);
      server.close();
      process.exit(128 + (constants.signals[signal] ?? 0));
    });
  }
  const stop = (code) => {
    // The command's own status would hide why it was stopped: a graceful
    // shutdown on SIGTERM can exit 0, which `on-failure` would not restart.
    verdict = code;
    stopWatch();
    if (child !== null && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      child.once('exit', () => process.exit(code));
      setTimeout(() => process.exit(code), 30_000).unref();
    } else {
      process.exit(code);
    }
  };
  server.on('error', (err) => {
    if (!server.listening) {
      log(`cannot listen on ${config.host}:${config.port}: ${err.code ?? err.message}`);
      process.exit(1);
    }
    log(`stopped: ${err.code ?? err.message}`);
    stop(1);
  });
  process.on('uncaughtException', (err) => {
    log(`stopped: ${err instanceof Error ? err.message : String(err)}`);
    stop(1);
  });
  server.listen(config.port, config.host, () => {
    const address = server.address();
    const where = `${config.host.includes(':') ? `[${config.host}]` : config.host}:${address.port}`;
    log(
      `listening on ${where}; refusing private, loopback, link-local, CGNAT, ULA/6PN, metadata, multicast and unspecified destinations; at most ${maxConnections} upstream connections at once`,
    );
    if (config.command.length === 0) return;
    const [file, ...args] = config.command;
    child = spawn(file, args, { stdio: 'inherit' });
    child.on('error', (err) => {
      log(`cannot start ${file}: ${err.message}`);
      server.close();
      process.exit(127);
    });
    child.on('exit', (code, signal) => {
      stopWatch();
      server.close();
      process.exit(verdict ?? code ?? 128 + (signal ? (constants.signals[signal] ?? 0) : 0));
    });
    if (config.health !== null)
      stopWatch = watchHealth({ ...config.health, log, onUnhealthy: () => stop(1) });
  });
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
