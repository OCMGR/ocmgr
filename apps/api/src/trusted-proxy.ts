/**
 * Who is the client, when something else is holding the socket? (ADR 0024)
 *
 * Reverse proxies — Caddy under the compose `tls` profile, a hosted load
 * balancer, somebody's nginx on a droplet — replace the peer address with
 * their own and record the real one in `X-Forwarded-For`. So the
 * process has two possible answers to "who is calling" and exactly one of them
 * is true at a time:
 *
 * - the **peer address**, which is unforgeable and, behind a proxy, is the
 *   proxy;
 * - the **forwarded chain**, which is the truth and which any client can write
 *   whatever it likes into when nothing trustworthy prepends to it.
 *
 * Guessing between them is the bug. Trusting `X-Forwarded-For` unconditionally
 * turns every per-client limit into one an attacker leaves by sending a header,
 * which is worse than no per-client limit at all — it *looks* enforced. Never
 * trusting it means every client behind the proxy shares one bucket.
 *
 * `OCMGR_TRUST_PROXY` is the operator saying which is true, and nothing is
 * inferred without it. Two forms, because the two deployments need different
 * ones:
 *
 * | Value | Means |
 * |---|---|
 * | unset, `0`, `off`, `false` | nothing in front; the peer is the client and no header is read |
 * | a whole number `N` | exactly `N` proxies in front, whatever their addresses |
 * | a comma-separated list of IPs/CIDRs | those, and only those, are proxies |
 *
 * The list form is stricter and is right when the proxy has a fixed address
 * (`127.0.0.1` for a sidecar Caddy, a known egress range). The hop count is
 * right on a managed platform, where the load balancer's address is neither
 * published nor stable, and where "one proxy, always" is nevertheless a fact
 * about the deployment.
 *
 * Both forms answer with the *right-most address the trusted set did not put
 * there*, which is the only position in the chain a client cannot choose: a
 * caller may prepend as many fictitious hops as it likes, and every one of them
 * lands to the left of the address the real proxy appended.
 *
 * **`Forwarded:` (RFC 7239) is not read, deliberately.** It is the standardised
 * spelling of the same idea and almost nothing sends it: Caddy, nginx, Render's
 * load balancer and every cloud LB this project has met send `X-Forwarded-For`.
 * A parser for a header no proxy in front of us writes is a second, untested
 * path to the same answer — and the interesting version of that bug is a
 * deployment where the proxy sets `X-Forwarded-For` and a *caller* sets
 * `Forwarded`, where honouring both would mean the caller had a say. It is
 * ignored, and `resolveClientIp` reads exactly two headers.
 */
import type { Context, MiddlewareHandler } from 'hono';
import type { ApiEnv } from './principal.js';

/** The variable an operator sets. Named once; `doctor` and the docs use it. */
export const TRUST_PROXY_ENV = 'OCMGR_TRUST_PROXY';

export type TrustPolicy =
  /** Nothing in front. The peer is the client; no forwarded header is read. */
  | { kind: 'none' }
  /** Exactly this many proxies in front, whatever addresses they have. */
  | { kind: 'hops'; hops: number }
  /** These addresses and ranges are proxies; nothing else is. */
  | { kind: 'peers'; nets: readonly Net[]; entries: readonly string[] };

/** Nothing in front — the default, and what a checkout with no `.env` is. */
export const TRUST_NOTHING: TrustPolicy = { kind: 'none' };

/** A bad `OCMGR_TRUST_PROXY`. Fatal at startup rather than at 3am. */
export class TrustProxyError extends Error {
  constructor(
    readonly value: string,
    reason: string,
  ) {
    super(`${TRUST_PROXY_ENV}=${value} is not usable: ${reason}`);
    this.name = 'TrustProxyError';
  }
}

/**
 * A hop count nobody could mean.
 *
 * There is no deployment with sixteen reverse proxies in front of it, and a
 * large number here would make the resolver walk off the end of every chain and
 * answer `null` for ever — a limiter that silently stops limiting. The number
 * that is actually typed by mistake is a *port* or a *year*, so refusing
 * anything above a small ceiling catches those at startup.
 */
export const MAX_TRUSTED_HOPS = 16;

// ---------------------------------------------------------------------------
// addresses
// ---------------------------------------------------------------------------

/** A parsed IP: 4 or 16 bytes. The family is the length. */
type Bytes = Uint8Array;

/** A parsed CIDR: the network address and how many leading bits are fixed. */
export interface Net {
  bytes: Bytes;
  prefix: number;
}

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function parseIpv4(value: string): Bytes | null {
  const m = IPV4.exec(value);
  if (m === null) return null;
  const out = new Uint8Array(4);
  for (let i = 0; i < 4; i += 1) {
    const part = m[i + 1] as string;
    // `01` and `1` are the same number to `Number` and different addresses to
    // half the internet's parsers; refuse the ambiguous spelling outright.
    if (part.length > 1 && part.startsWith('0')) return null;
    const n = Number(part);
    if (n > 255) return null;
    out[i] = n;
  }
  return out;
}

/**
 * `2001:db8::1`, `::1`, `::ffff:10.0.0.1`. Zone ids (`%eth0`) are dropped —
 * a link-local address arriving over HTTP has no use for the interface that
 * saw it, and leaving it on would make two spellings of one address two
 * different rate-limit buckets.
 */
function parseIpv6(value: string): Bytes | null {
  const withoutZone = value.split('%')[0] as string;
  if (!withoutZone.includes(':')) return null;
  const halves = withoutZone.split('::');
  if (halves.length > 2) return null;
  const [leftText, rightText] = [halves[0] ?? '', halves[1]];
  const groups: number[] = [];
  const trailing: number[] = [];

  const push = (into: number[], text: string, allowV4: boolean): boolean => {
    if (text === '') return true;
    const parts = text.split(':');
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i] as string;
      // A dotted quad is only legal as the final group pair.
      if (part.includes('.')) {
        if (!allowV4 || i !== parts.length - 1) return false;
        const v4 = parseIpv4(part);
        if (v4 === null) return false;
        into.push(((v4[0] as number) << 8) | (v4[1] as number));
        into.push(((v4[2] as number) << 8) | (v4[3] as number));
        continue;
      }
      if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return false;
      into.push(Number.parseInt(part, 16));
    }
    return true;
  };

  if (!push(groups, leftText, rightText === undefined)) return null;
  if (rightText !== undefined && !push(trailing, rightText, true)) return null;

  if (rightText === undefined) {
    if (groups.length !== 8) return null;
  } else {
    const missing = 8 - groups.length - trailing.length;
    if (missing < 1) return null;
    for (let i = 0; i < missing; i += 1) groups.push(0);
    groups.push(...trailing);
  }
  const out = new Uint8Array(16);
  for (let i = 0; i < 8; i += 1) {
    const g = groups[i] as number;
    out[i * 2] = (g >> 8) & 0xff;
    out[i * 2 + 1] = g & 0xff;
  }
  return out;
}

function parseIp(value: string): Bytes | null {
  return parseIpv4(value) ?? parseIpv6(value);
}

/** Render an address back in its canonical shorthand, for keys and logs. */
function formatIp(bytes: Bytes): string {
  if (bytes.length === 4) return Array.from(bytes).join('.');
  const groups: number[] = [];
  for (let i = 0; i < 8; i += 1) {
    groups.push((((bytes[i * 2] as number) << 8) | (bytes[i * 2 + 1] as number)) >>> 0);
  }
  // The longest run of zero groups collapses to `::` (RFC 5952), so that one
  // address has one spelling and therefore one bucket.
  let bestStart = -1;
  let bestLength = 0;
  let start = -1;
  for (let i = 0; i <= 8; i += 1) {
    if (i < 8 && groups[i] === 0) {
      if (start === -1) start = i;
    } else if (start !== -1) {
      const length = i - start;
      if (length > bestLength) {
        bestStart = start;
        bestLength = length;
      }
      start = -1;
    }
  }
  const text = groups.map((g) => g.toString(16));
  if (bestLength < 2) return text.join(':');
  return `${text.slice(0, bestStart).join(':')}::${text.slice(bestStart + bestLength).join(':')}`;
}

/**
 * `::ffff:203.0.113.7` is an IPv4 client arriving on a dual-stack socket, and
 * it is the same client as `203.0.113.7`. Node hands us the first spelling and
 * the proxy writes the second, so without this the two are two buckets.
 */
function unmap(bytes: Bytes): Bytes {
  if (bytes.length !== 16) return bytes;
  for (let i = 0; i < 10; i += 1) if (bytes[i] !== 0) return bytes;
  if (bytes[10] !== 0xff || bytes[11] !== 0xff) return bytes;
  return bytes.slice(12);
}

/** One address, canonically spelled, or `null` if it is not an address. */
export function normaliseIp(value: string): string | null {
  const parsed = parseIp(value.trim());
  return parsed === null ? null : formatIp(unmap(parsed));
}

/**
 * How many leading bits of an IPv6 address count as "one client".
 *
 * /64 is the smallest block anybody is *given*: it is the size of a single LAN
 * under RFC 4291's addressing architecture, what a residential ISP hands a
 * household, and — the reason this constant exists — what the cheapest VPS on
 * any provider comes with. A per-address bucket is therefore not a per-client
 * bucket on IPv6: one attacker with one /64 has 18 quintillion of them, which
 * is both an unlimited budget and an unbounded map.
 *
 * The cost is the honest one: two people behind one /64 — a household, an
 * office on a single prefix — share a bucket, exactly as two people behind one
 * IPv4 NAT already do.
 */
export const IPV6_CLIENT_PREFIX = 64;

/**
 * The address a rate-limit bucket is keyed on: the address itself for IPv4, the
 * /64 for IPv6.
 *
 * Spelled as a network (`2001:db8:1:2::/64`) rather than as a truncated
 * address, so a key can never be mistaken for, or collide with, a single
 * address that happens to end in zeroes.
 */
export function bucketAddress(ip: string): string {
  const bytes = parseIp(ip);
  if (bytes === null) return ip;
  const unmapped = unmap(bytes);
  if (unmapped.length === 4) return formatIp(unmapped);
  const masked = unmapped.slice();
  for (let i = IPV6_CLIENT_PREFIX / 8; i < masked.length; i += 1) masked[i] = 0;
  return `${formatIp(masked)}/${IPV6_CLIENT_PREFIX}`;
}

/** `10.0.0.0/8`, or a bare address (which is a /32 or /128). */
export function parseNet(value: string): Net | null {
  const slash = value.lastIndexOf('/');
  const address = slash === -1 ? value : value.slice(0, slash);
  const parsed = parseIp(address.trim());
  if (parsed === null) return null;
  const bytes = unmap(parsed);
  const maxBits = bytes.length * 8;
  if (slash === -1) return { bytes, prefix: maxBits };
  const suffix = value.slice(slash + 1).trim();
  if (!/^\d{1,3}$/.test(suffix)) return null;
  const prefix = Number(suffix);
  return prefix > maxBits ? null : { bytes, prefix };
}

function inNet(bytes: Bytes, net: Net): boolean {
  if (bytes.length !== net.bytes.length) return false;
  let remaining = net.prefix;
  for (let i = 0; i < bytes.length && remaining > 0; i += 1) {
    const take = remaining >= 8 ? 8 : remaining;
    const mask = take === 8 ? 0xff : (0xff << (8 - take)) & 0xff;
    if (((bytes[i] as number) & mask) !== ((net.bytes[i] as number) & mask)) return false;
    remaining -= 8;
  }
  return true;
}

// ---------------------------------------------------------------------------
// the policy
// ---------------------------------------------------------------------------

const OFF = new Set(['', '0', 'off', 'false', 'no', 'none']);

/**
 * Read `OCMGR_TRUST_PROXY`.
 *
 * Throws rather than falling back, and that is the point: the two ways this can
 * be wrong are a limiter that trusts a header it should not, and a limiter that
 * puts every client in one bucket. Both are silent, and neither shows up until
 * somebody is either locked out or not limited. A process that will not start
 * is the loud version of the same news.
 */
export function parseTrustProxy(raw: string | undefined): TrustPolicy {
  const value = (raw ?? '').trim();
  if (OFF.has(value.toLowerCase())) return TRUST_NOTHING;
  if (/^\d+$/.test(value)) {
    const hops = Number(value);
    // `00`, `000` — the same number as `0`, which the set above already read as
    // "nothing in front". Without this they would parse as a zero-hop `hops`
    // policy, which answers the peer address behind a peer and `null` in front
    // of one: two behaviours for one value.
    if (hops === 0) return TRUST_NOTHING;
    if (hops > MAX_TRUSTED_HOPS) {
      throw new TrustProxyError(
        value,
        `a hop count above ${MAX_TRUSTED_HOPS} is not a deployment, it is a typo. One reverse proxy in front is \`1\`.`,
      );
    }
    return { kind: 'hops', hops };
  }
  const entries = value
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
  const nets: Net[] = [];
  const bad: string[] = [];
  for (const entry of entries) {
    const net = parseNet(entry);
    if (net === null) bad.push(entry);
    else nets.push(net);
  }
  if (bad.length > 0) {
    throw new TrustProxyError(
      value,
      `${bad.join(', ')} ${bad.length === 1 ? 'is not' : 'are not'} an IP address or CIDR range. Use \`1\` for "one proxy in front", or a list like \`127.0.0.1,10.0.0.0/8\`.`,
    );
  }
  return { kind: 'peers', nets, entries };
}

/** One line for a log or a `doctor` detail. Never more than the operator said. */
export function describeTrustPolicy(policy: TrustPolicy): string {
  switch (policy.kind) {
    case 'none':
      return 'no proxy trusted; the peer address is the client';
    case 'hops':
      return `${policy.hops} proxy hop(s) trusted`;
    case 'peers':
      return `trusted proxies: ${policy.entries.join(', ')}`;
  }
}

// ---------------------------------------------------------------------------
// resolving one request
// ---------------------------------------------------------------------------

export interface ForwardedRequest {
  /** The `X-Forwarded-For` value as sent; several headers arrive joined. */
  forwardedFor: string | null;
  /** `X-Forwarded-Proto`, read only when a proxy is trusted. */
  forwardedProto: string | null;
  /**
   * The address on the other end of the socket, when the runtime knows it.
   *
   * `null` where it does not — an app driven through `fetch` rather than a
   * port, which is how the whole api suite runs. A `peers` policy then has
   * nothing to check the nearest hop against, so it evaluates the chain alone;
   * that is a weaker guarantee than the same policy gets in production and it
   * is stated here rather than discovered.
   */
  peer: string | null;
}

/**
 * The client's address, or `null` when this request cannot honestly name one.
 *
 * `null` is a real answer and callers must have a behaviour for it — the
 * limiter falls back to its shared bucket, the log line omits the field. It
 * happens when nothing is trusted and the runtime does not expose a peer, when
 * a trusted-hop count is longer than the chain that arrived (the proxy in front
 * is not the one the operator described), and when the address at the position
 * the policy selects is not an address at all.
 */
export function resolveClientIp(req: ForwardedRequest, policy: TrustPolicy): string | null {
  return resolveForwarded(req, policy).ip;
}

/**
 * What one request resolved to: the client, and how far into the forwarded
 * lists the trusted set reached.
 *
 * `fromRight` is how many forwarded entries the trusted proxies appended to the
 * *right* of the client's own — 0 for a single load balancer, which appends the
 * client's address and nothing after it. `X-Forwarded-For` and
 * `X-Forwarded-Proto` grow in step, one entry per hop, so the same offset from
 * the right of `X-Forwarded-Proto` is the scheme *that same hop* recorded. That
 * is what {@link resolveProto} uses, rather than the left-most entry, which is
 * whatever the caller wrote.
 *
 * `null` means no forwarded entry was used at all: nothing is trusted, or the
 * nearest hop was not a proxy the policy vouches for, or the chain did not
 * match the policy. Then there is no honest scheme either.
 */
interface Resolution {
  ip: string | null;
  fromRight: number | null;
}

function resolveForwarded(req: ForwardedRequest, policy: TrustPolicy): Resolution {
  const peer = req.peer === null ? null : normaliseIp(req.peer);
  if (policy.kind === 'none') return { ip: peer, fromRight: null };

  /*
   * The chain as the process sees it, nearest first: the socket, then the
   * forwarded entries right to left. Each element is the address the element
   * before it claims to have heard from, so trust decays left-ward and the
   * first element the policy does not vouch for is the last one that could not
   * have been chosen by the caller.
   */
  const forwarded = (req.forwardedFor ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
  const chain = [...(peer === null ? [] : [peer]), ...forwarded.slice().reverse()];

  if (policy.kind === 'hops') {
    /*
     * `hops` counts proxies including the one holding the socket, so `1` — a
     * sidecar Caddy, a Render load balancer — selects the right-most forwarded
     * entry, which is the address that proxy observed.
     *
     * When the peer is unknown the socket element is missing from the chain, so
     * one fewer hop has to be skipped. Without that adjustment every test and
     * every `app.request()` would resolve one address too far to the left, which
     * is the caller-controlled half.
     */
    const skip = peer === null ? policy.hops - 1 : policy.hops;
    if (skip < 0) return { ip: null, fromRight: null };
    const candidate = chain[skip];
    if (candidate === undefined) return { ip: null, fromRight: null };
    const ip = normaliseIp(candidate);
    // `hops` counts the proxy holding the socket, and that one appended nothing
    // to the header it was reading — so a single load balancer leaves the
    // client's own entry right-most, at offset 0.
    return ip === null ? { ip: null, fromRight: null } : { ip, fromRight: policy.hops - 1 };
  }

  for (let i = 0; i < chain.length; i += 1) {
    const bytes = parseIp(chain[i] as string);
    // An unparseable entry stops the walk: it is neither trusted nor usable,
    // and continuing past it would credit the request to whoever wrote it.
    if (bytes === null) return { ip: null, fromRight: null };
    if (policy.nets.some((net) => inNet(unmap(bytes), net))) continue;
    /*
     * `i` is how far into the chain the walk got. With a peer in front of the
     * forwarded entries it is one of the hops walked past but contributed no
     * entry of its own, so the client's entry has `i - 1` to its right; with no
     * peer (a `fetch`-driven runtime) every element walked past was a forwarded
     * entry and the offset is `i`. Stopping at the peer itself means no
     * forwarded entry was used at all.
     */
    const fromRight = peer === null ? i : i - 1;
    return { ip: formatIp(unmap(bytes)), fromRight: fromRight < 0 ? null : fromRight };
  }
  // Every hop was a trusted proxy and none of them named a client. Nothing to
  // say; better than naming the proxy.
  return { ip: null, fromRight: null };
}

/**
 * `http` or `https` as the *client* saw it, which is not what the socket saw.
 *
 * The one thing downstream of this is the decision to mark a cookie `Secure`,
 * and that decision is made from `OCMGR_PUBLIC_URL` rather than from a
 * header (`packages/auth`, and `doctor`'s `cookie_security`) — deliberately, so
 * that it cannot change with what a caller sent. This exists for the log line
 * and for a route that wants to know it is being reached over plain HTTP.
 *
 * Read at exactly the position the address came from, and nowhere else.
 *
 * The left-most entry is the obvious choice and is wrong for the same reason
 * the left-most `X-Forwarded-For` entry is: a caller may send its own
 * `X-Forwarded-Proto: https` and a proxy that *appends* rather than overwrites
 * leaves it sitting at the front, where it would be read as the truth. The two
 * headers grow in step, one entry per hop, so the entry the trusted proxy wrote
 * is the same number of places from the right as the address it wrote — which
 * is what `resolveForwarded` reports.
 *
 * `null` whenever no forwarded entry was trusted, whenever the header is empty,
 * and whenever the value chosen is not a scheme.
 *
 * **The two headers do not always grow in step**. Fly appends *two*
 * `X-Forwarded-For` entries, so `OCMGR_TRUST_PROXY=2` resolves the client
 * address, but only *one* `X-Forwarded-Proto`. A strictly positional read
 * would return `null` and omit `client_proto` from the log. When the header
 * is shorter than the offset asks for but every entry in it agrees, the
 * proxies agree about the scheme and the right-most entry is theirs; entries
 * that disagree still answer `null`, because then one of them is a caller's.
 *
 * What that fallback cannot distinguish is a proxy chain that writes no
 * `X-Forwarded-Proto` at all, where the caller's own single entry is unanimous
 * with itself. That residue is why the scheme still decides nothing: the
 * `Secure` cookie flag comes from `OCMGR_PUBLIC_URL` (ADR 0012) and every OAuth
 * identifier from the same place (ADR 0009). It is a log field and a hint.
 */
export function resolveProto(req: ForwardedRequest, policy: TrustPolicy): 'http' | 'https' | null {
  if (policy.kind === 'none') return null;
  const { fromRight } = resolveForwarded(req, policy);
  if (fromRight === null) return null;
  const entries = (req.forwardedProto ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s !== '');
  const unanimous = entries.length > 0 && entries.every((entry) => entry === entries[0]);
  const value = entries[entries.length - 1 - fromRight] ?? (unanimous ? entries[0] : undefined);
  return value === 'http' || value === 'https' ? value : null;
}

// ---------------------------------------------------------------------------
// Hono
// ---------------------------------------------------------------------------

/**
 * The peer address, when the adapter exposes one.
 *
 * `@hono/node-server` puts the Node request on `c.env.incoming`; a `fetch`-only
 * driver puts nothing there at all, and neither does Bun or a worker runtime.
 * Read defensively and answer `null`, because a server that threw here would be
 * a server that only ran on one adapter.
 */
export function peerAddress(c: Context<ApiEnv>): string | null {
  const env = c.env as { incoming?: { socket?: { remoteAddress?: unknown } } } | undefined;
  const address = env?.incoming?.socket?.remoteAddress;
  return typeof address === 'string' && address !== '' ? address : null;
}

/** What `resolveClientIp` needs, read off a Hono context. */
export function forwardedRequest(c: Context<ApiEnv>): ForwardedRequest {
  return {
    forwardedFor: c.req.header('x-forwarded-for') ?? null,
    forwardedProto: c.req.header('x-forwarded-proto') ?? null,
    peer: peerAddress(c),
  };
}

/**
 * The client's address for this request, as decided once by the middleware.
 *
 * Every caller reads it from here rather than resolving it again: one request
 * has one client, and two call sites disagreeing about who it was is how a
 * limiter and its log line end up describing different people.
 */
export function clientIp(c: Context<ApiEnv>): string | null {
  return c.get('clientIp') ?? null;
}

/** The scheme the client used, or `null` when no proxy is trusted. */
export function clientProto(c: Context<ApiEnv>): 'http' | 'https' | null {
  return c.get('clientProto') ?? null;
}

/**
 * Resolve the client once, at the edge, and put it on the context.
 *
 * Mounted first, before the request log, so that every line and every bucket in
 * the request is talking about the same person.
 */
export function trustedProxy(policy: TrustPolicy): MiddlewareHandler<ApiEnv> {
  return async (c, next) => {
    const req = forwardedRequest(c);
    c.set('clientIp', resolveClientIp(req, policy));
    c.set('clientProto', resolveProto(req, policy));
    await next();
  };
}
