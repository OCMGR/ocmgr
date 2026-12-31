/**
 * Where an outbound request may go.
 *
 * Everything that fetches a URL somebody else chose — avatar downloads, a
 * connector's base URL, an enrichment MCP endpoint, a piece's own calls — runs
 * through this package: the reserved-address classification, the DNS-pinned
 * dispatcher that closes the rebinding race, and the operator's allow/deny
 * policy for private destinations. The isolated pieces runner and the engine
 * share it; its only workspace dependency is the lightweight telemetry facade.
 */
import { BlockList, isIP } from 'node:net';
import { recordEgress, telemetryEnabled, withSpan } from '@ocmgr/telemetry';
import { Agent, type Dispatcher, Dispatcher1Wrapper, fetch as undiciFetch } from 'undici';

export { outpostTransport } from './outpost-transport.js';
export type LookupLike = (hostname: string, signal?: AbortSignal) => Promise<string[]>;

export interface LookupOptions {
  /** Per query attempt, in milliseconds. */
  timeoutMs?: number;
  tries?: number;
  /** The whole lookup, both families, in milliseconds. */
  deadlineMs?: number;
  /** Name servers instead of the system's; for tests. */
  servers?: string[];
}

/**
 * DNS through c-ares, bounded in time — the same lookup the events image's
 * egress proxy uses (`deploy/events/egress-proxy.mjs`, `createLookup`).
 *
 * Not `dns.lookup`: getaddrinfo runs on libuv's four-thread pool with no
 * timeout of its own, and that pool is the process's — file reads, zlib and the
 * lookup behind every new database connection queue on it too. A destination
 * whose name server never answers would hold a thread for the resolver's whole
 * retry budget, and the avatar job asks eight at a time about URLs a
 * community's members chose: one forum on a domain with broken DNS would stall
 * every tenant's work for as long as its avatars took. c-ares queries are
 * asynchronous and carry a timeout. /etc/hosts is not consulted, which only
 * ever refuses more: `localhost` is refused by name, and a name nothing public
 * answers for does not resolve.
 */
export function createLookup(options: LookupOptions = {}): LookupLike {
  const timeoutMs = options.timeoutMs ?? 2500;
  const tries = options.tries ?? 2;
  const deadlineMs = options.deadlineMs ?? 10_000;
  return async (hostname, signal) => {
    signal?.throwIfAborted();
    const { Resolver } = await import('node:dns/promises');
    signal?.throwIfAborted();
    const resolver = new Resolver({ timeout: timeoutMs, tries });
    if (options.servers) resolver.setServers(options.servers);
    // Each family settles on its own. No record of one family is an empty
    // answer; any other error is that family's failure, not the lookup's.
    const family = (query: Promise<string[]>): Promise<FamilyAnswer> =>
      query.then(
        (addresses) => ({ addresses }),
        (error: { code?: string }) =>
          error?.code === 'ENODATA' || error?.code === 'ENOTFOUND' ? { addresses: [] } : { error },
      );
    // The deadline cancels whatever is still outstanding, which rejects it
    // (ECANCELLED) and so settles it as a failure; a family that already
    // answered keeps its answer.
    const cancel = () => resolver.cancel();
    signal?.addEventListener('abort', cancel, { once: true });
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
      // Caller cancellation fails even if one family already answered.
      signal?.throwIfAborted();
      return unionOfFamilies(hostname, answers, timedOut);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    }
  };
}

type FamilyAnswer = { addresses: string[] } | { error: unknown };

/**
 * The addresses of every family that answered, when any did. A name server that
 * answers A but SERVFAILs, refuses or drops AAAA is common, and failing the
 * whole lookup on it would refuse a public host as "private or unresolved".
 * Returning only what answered is safe because
 * `isPublicHost` checks every address returned and `pinnedDispatcher` connects
 * only to those. The lookup fails only when no family produced an address and
 * at least one failed: then nothing is known, and "does not resolve" would be
 * a claim nobody made.
 */
function unionOfFamilies(
  hostname: string,
  answers: readonly FamilyAnswer[],
  timedOut: boolean,
): string[] {
  const addresses = answers.flatMap((answer) => ('addresses' in answer ? answer.addresses : []));
  if (addresses.length > 0) return addresses;
  const failed = answers.find((answer): answer is { error: unknown } => 'error' in answer);
  if (failed === undefined) return [];
  if (timedOut) {
    throw Object.assign(new Error(`lookup of ${hostname} timed out`), { code: 'ETIMEOUT' });
  }
  throw failed.error;
}

export const defaultLookup: LookupLike = createLookup();

/** URL authorities carry brackets; scoped IPv6 literals can carry a zone. */
function bareIp(address: string): string {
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
] as const) {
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
  ['fc00::', 7],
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
] as const) {
  reservedAddresses.addSubnet(address, prefix, 'ipv6');
}

/** Valid IP outside the reserved ranges, including mapped IPv4 in any spelling. */
export function isPublicIp(address: string): boolean {
  const ip = bareIp(address);
  const family = isIP(ip);
  return family !== 0 && !reservedAddresses.check(ip, family === 4 ? 'ipv4' : 'ipv6');
}

/**
 * Connect only to a snapshot of the supplied IPs; callers must validate policy
 * first. The original hostname remains in the URL for Host and TLS SNI.
 *
 * @see isPublicHost — using its checked answers here removes the second DNS
 * lookup, closing the rebinding race between validation and socket connection.
 * The caller must close or destroy the dispatcher after consuming the body.
 */
export function pinnedDispatcher(addresses: readonly string[]): Agent {
  const pinned = addresses.map((address) => {
    const ip = bareIp(address);
    const family = isIP(ip);
    if (family === 0) throw new Error('Cannot pin an invalid IP address');
    return { address: ip, family };
  });
  const first = pinned[0];
  if (first === undefined) throw new Error('Cannot pin an empty address list');
  return new Agent({
    connect: {
      lookup: (_hostname, options, callback) => {
        if (options.all) callback(null, pinned);
        else callback(null, first.address, first.family);
      },
    },
  });
}

/**
 * A pinned dispatcher that `nativeFetch` can actually drive.
 *
 * The Agent comes from this package's undici. Its own `fetch` takes it as is;
 * any other fetch — Node's bundled one above all, whose undici is a different
 * major with the older handler interface, and which rejects the Agent with
 * `invalid onRequestStart method` — gets it through undici's own
 * `Dispatcher1Wrapper`, which accepts both handler interfaces. Node does not
 * export the Agent class of its bundled undici, so adapting ours is the only way
 * to hand that fetch a dispatcher built from a matching interface.
 */
export function pinnedDispatcherFor(
  addresses: readonly string[],
  nativeFetch: typeof fetch,
): Dispatcher {
  const agent = pinnedDispatcher(addresses);
  return nativeFetch === (undiciFetch as unknown as typeof fetch)
    ? agent
    : new Dispatcher1Wrapper(agent);
}

/**
 * The most of a `Request` body held in memory to send it with a length. Past
 * this it is streamed, which a receiver sees as chunked.
 */
export const MAX_BUFFERED_REQUEST_BYTES = 8 * 1024 * 1024;

/**
 * A `Request` body as something a fetch sends with `Content-Length`.
 * `request.body` is always a stream, whatever the request was
 * built from, and a stream goes out chunked with no length — which a proxy or
 * API that requires `Content-Length` refuses. A string or bytes had a known
 * length when the caller built the `Request` (the Outpost SDK does exactly
 * that), so the bytes are read back up to a bound and sent as bytes. A body
 * larger than the bound is sent as a stream of what was read followed by
 * the rest.
 */
async function requestBody(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal | null | undefined,
): Promise<{ body: NonNullable<RequestInit['body']>; streamed: boolean }> {
  signal?.throwIfAborted();
  const reader = stream.getReader();
  // The pre-read is part of the request, so the request's signal ends it: a
  // stream that never finishes within the bound must not hold the caller past
  // its own abort. Cancelling settles a pending read; the check
  // after it turns that into the abort rather than an early end of the body.
  const onAbort = () => {
    void reader.cancel(signal?.reason).catch(() => undefined);
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      signal?.throwIfAborted();
      if (next.done) {
        reader.releaseLock();
        return { body: Buffer.concat(chunks, size), streamed: false };
      }
      chunks.push(next.value);
      size += next.value.byteLength;
      if (size > MAX_BUFFERED_REQUEST_BYTES) break;
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
  const rest = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks.splice(0)) controller.enqueue(chunk);
    },
    async pull(controller) {
      const next = await reader.read();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  return { body: rest, streamed: true };
}

/**
 * Read the URL without consuming the body. This package's undici `fetch` does not
 * recognise the global `Request` class (a different undici), stringifies it and
 * fails with `Failed to parse URL`; and a URL read from the input must be the
 * URL the policy checked.
 */
function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === 'string' || input instanceof URL) return String(input);
  return (input as Request).url;
}

function requestSignal(
  input: Parameters<typeof fetch>[0],
  init: RequestInit | undefined,
): AbortSignal | null | undefined {
  if (init?.signal !== undefined) return init.signal;
  return typeof input === 'string' || input instanceof URL ? undefined : input.signal;
}

async function requestParts(
  input: Parameters<typeof fetch>[0],
  init: RequestInit | undefined,
): Promise<[string, RequestInit | undefined]> {
  if (typeof input === 'string' || input instanceof URL) return [String(input), init];
  const request = input as Request;
  const fromRequest: RequestInit & { duplex?: 'half' } = {
    method: request.method,
    headers: [...request.headers],
    redirect: request.redirect,
    signal: request.signal,
  };
  if (request.body !== null && init?.body == null) {
    // Named, rather than the "stream is locked" TypeError a reader would throw.
    if (request.bodyUsed || request.body.locked) throw new TypeError('Request body already used');
    const { body, streamed } = await requestBody(request.body, requestSignal(input, init));
    fromRequest.body = body;
    if (streamed) fromRequest.duplex = 'half';
  }
  const merged: RequestInit = { ...fromRequest, ...init };
  // A null or absent `init.body` means "the request's own", not "no body".
  if (fromRequest.body !== undefined) merged.body = fromRequest.body;
  return [request.url, merged];
}

/**
 * Resolve `hostname` and say whether every address it answers with is public.
 * *Every*, not *any*: a name that resolves to one public and one loopback
 * address is a name whose connection could go to either.
 */
export async function isPublicHost(
  hostname: string,
  lookup: LookupLike,
): Promise<{ ok: true; addresses: string[] } | { ok: false; why: string; lookupFailed?: true }> {
  const host = bareIp(hostname.toLowerCase());
  if (host === '') return { ok: false, why: 'no host' };
  if (isIP(host) !== 0) {
    return isPublicIp(host)
      ? { ok: true, addresses: [host] }
      : { ok: false, why: `private address ${host}` };
  }
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    return { ok: false, why: `private host ${host}` };
  }
  let addresses: string[];
  try {
    addresses = await lookup(host);
  } catch (err) {
    const why = `dns: ${err instanceof Error ? err.message : String(err)}`;
    const code = (err as NodeJS.ErrnoException | null)?.code;
    // Only these say the name has no address; anything else says nothing about it.
    return code === 'ENOTFOUND' || code === 'ENODATA'
      ? { ok: false, why }
      : { ok: false, why, lookupFailed: true };
  }
  if (addresses.length === 0) return { ok: false, why: `${host} does not resolve` };
  const bad = addresses.find((a) => !isPublicIp(a));
  if (bad !== undefined) return { ok: false, why: `${host} resolves to private address ${bad}` };
  return { ok: true, addresses };
}

export type EgressPolicy = 'allow' | 'deny';

/**
 * A call site the operator may admit one private origin for.
 *
 * `events` is the delivery-service client: `OUTPOST_URL` is operator
 * configuration, never tenant input, and on every shipped topology it names a
 * private address (a compose service, a Fly `.internal` name). The admission
 * belongs to that call site and to nothing else — a tenant-supplied URL that
 * happens to equal the same origin is still refused on every tenant path,
 * because those paths never name a site.
 */
export type EgressSite = 'events';
export interface EgressOptions {
  /** One origin per site, set at boot from the operator's environment. */
  admit?: Partial<Record<EgressSite, string>>;
  /** Exact hostnames and the addresses to connect to instead of DNS's; see `parseEgressHosts`. */
  hosts?: Readonly<Record<string, readonly string[]>>;
}

let effectivePolicy: EgressPolicy = 'allow';
let admitted: Partial<Record<EgressSite, string>> = {};
let hostMap: ReadonlyMap<string, readonly string[]> = new Map();

/** The longest piece of a bad entry an error repeats, so a pasted blob is not echoed whole. */
const MAX_ECHOED_ENTRY = 200;

/**
 * One DNS label of a hostname a URL could carry: letters, digits and inner
 * hyphens. An all-numeric final label is refused separately, because the URL
 * parser reads `1.2.3` (and `0x7f.1`) as an IPv4 address, not as a name.
 */
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function hostProblem(host: string): string | undefined {
  if (host === '') return 'has no hostname';
  if (host.includes('*')) return 'uses a wildcard; name each host exactly';
  if (isIP(bareIp(host)) !== 0 || host.startsWith('['))
    return 'maps an IP address; the key must be a hostname';
  if (host.includes(':')) return 'carries a port; the map applies to every port of a host';
  if (host.length > 253) return 'has a hostname longer than 253 characters';
  const labels = host.split('.');
  if (!labels.every((label) => HOST_LABEL.test(label))) return 'has an invalid hostname';
  if (/^(?:\d+|0x[0-9a-f]*)$/.test(labels[labels.length - 1] ?? ''))
    return 'has a hostname that URLs read as an IP address';
  return undefined;
}

/**
 * Parse `OCMGR_EGRESS_HOSTS`: `host=ip[|ip...][,host=ip...]`, for example
 * `slack.com=fdaa:0:1::2,api.typeform.com=203.0.113.9|fdaa::3`.
 *
 * Keys are exact DNS names, compared lower-cased, with no wildcard, port or IP
 * literal; values are IP literals only (an IPv6 one may be bracketed), never
 * names, because a name would put DNS back between the operator and the socket.
 * Unset or blank is the empty map. Anything else malformed throws an error
 * that names the one bad entry, so a typo stops startup rather than quietly
 * sending a load test to the real vendor; no other entry is repeated.
 */
export function parseEgressHosts(value: string | undefined): Record<string, string[]> {
  const hosts: Record<string, string[]> = Object.create(null);
  if (value === undefined || value.trim() === '') return hosts;
  for (const raw of value.split(',')) {
    const entry = raw.trim();
    const shown = entry.length > MAX_ECHOED_ENTRY ? `${entry.slice(0, MAX_ECHOED_ENTRY)}…` : entry;
    const refuse = (why: string): never => {
      throw new Error(
        entry === ''
          ? 'OCMGR_EGRESS_HOSTS has an empty entry; separate host=ip entries with single commas'
          : `OCMGR_EGRESS_HOSTS entry "${shown}" ${why}`,
      );
    };
    if (entry === '') refuse('');
    const equals = entry.indexOf('=');
    if (equals < 0 || entry.indexOf('=', equals + 1) >= 0)
      refuse('must be exactly one host=ip[|ip...] pair');
    const host = entry.slice(0, equals).trim().toLowerCase();
    const problem = hostProblem(host);
    if (problem !== undefined) refuse(problem);
    if (Object.hasOwn(hosts, host)) refuse(`names ${host} a second time`);
    const addresses: string[] = [];
    for (const part of entry.slice(equals + 1).split('|')) {
      const address = part.trim().toLowerCase();
      const ip = address.replace(/^\[(.*)\]$/, '$1');
      if (ip === '') refuse('has an empty address');
      if (ip.includes('%') || isIP(ip) === 0)
        refuse('has an address that is not an IP literal; DNS names are not accepted');
      if (addresses.includes(ip)) refuse(`lists ${ip} twice`);
      addresses.push(ip);
    }
    hosts[host] = addresses;
  }
  return hosts;
}

/** The inverse of `parseEgressHosts`, for handing the map to a child process. */
export function formatEgressHosts(hosts: Readonly<Record<string, readonly string[]>>): string {
  return Object.entries(hosts)
    .map(([host, addresses]) => `${host}=${addresses.join('|')}`)
    .join(',');
}

/** `scheme://host[:port]`, as `URL` normalises it; throws on anything but HTTP(S). */
export function egressOrigin(url: string | URL): string {
  const parsed = new URL(url);
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Egress requires HTTP(S)');
  return parsed.origin;
}

/**
 * Set once by the operator's runtime, never from tenant config. Each call
 * replaces the whole configuration, admissions and host map included, so a
 * later `configureEgress('deny')` withdraws an earlier admission or mapping
 * rather than inheriting it. A bad value throws and leaves the previous
 * configuration in place.
 */
export function configureEgress(policy: EgressPolicy, options: EgressOptions = {}): void {
  const next: Partial<Record<EgressSite, string>> = {};
  for (const [site, url] of Object.entries(options.admit ?? {}) as [EgressSite, string][]) {
    if (url !== undefined) next[site] = egressOrigin(url);
  }
  // Through the parser, so a map built in code meets the same rules as one
  // read from the environment.
  const hosts = parseEgressHosts(formatEgressHosts(options.hosts ?? {}));
  effectivePolicy = policy;
  admitted = next;
  hostMap = new Map(Object.entries(hosts));
}
export function egressPolicy(): EgressPolicy {
  return effectivePolicy;
}
/** A copy of the operator's host map, empty unless one is configured. */
export function egressHosts(): Record<string, string[]> {
  return Object.fromEntries([...hostMap].map(([host, addresses]) => [host, [...addresses]]));
}
/** The addresses the operator mapped `url`'s exact hostname to, if any. */
function mappedAddresses(url: string): readonly string[] | undefined {
  if (hostMap.size === 0) return undefined;
  const target = URL.parse(url);
  if (!target) return undefined;
  // A final dot denotes the same absolute DNS name. Keep the original URL for TLS.
  const addresses = hostMap.get(target.hostname.replace(/\.$/, ''));
  if (addresses !== undefined && target.protocol !== 'https:')
    throw new Error('Mapped egress destinations require HTTPS');
  return addresses;
}
export function admittedOrigin(site: EgressSite): string | undefined {
  return admitted[site];
}
/** Whether `url` is exactly the origin admitted for `site` (scheme, host and port). */
export function isAdmitted(url: string | URL, site: EgressSite | undefined): boolean {
  if (site === undefined) return false;
  const origin = admitted[site];
  if (origin === undefined) return false;
  try {
    return egressOrigin(url) === origin;
  } catch {
    return false;
  }
}

export class EgressDestinationError extends Error {
  /** `lookupFailed`: DNS did not answer, so the host itself may be fine. */
  constructor(readonly lookupFailed = false) {
    super('Private or unresolved egress destination denied');
    this.name = 'EgressDestinationError';
  }
}

/**
 * For a client that hides the transport's own error, which can echo a
 * credential: `new Error(message, refusedDestination(error))` keeps the one
 * cause that is safe to show and that decides whether a retry can help.
 */
export function refusedDestination(error: unknown): { cause?: EgressDestinationError } {
  for (let e = error, depth = 0; e instanceof Error && depth < 6; e = e.cause, depth++)
    if (e instanceof EgressDestinationError) return { cause: e };
  return {};
}

export async function assertPublicDestination(
  url: string | URL,
  policy = egressPolicy(),
  lookup = defaultLookup,
): Promise<string[]> {
  const target = new URL(url);
  if (!['http:', 'https:'].includes(target.protocol)) throw new Error('Egress requires HTTP(S)');
  if (policy === 'allow') return [];
  const result = await isPublicHost(target.hostname, lookup);
  if (!result.ok) throw new EgressDestinationError(result.lookupFailed);
  return result.addresses;
}
export interface EgressFetchOptions {
  /** Code-owned connector kind; never a URL or a source name. */
  kind?: string;
  /** The call site, for an operator admission (see `EgressSite`). */
  site?: EgressSite;
  /** Credential-bearing SDK calls must stay at their destination even under allow. */
  redirect?: 'error';
  /**
   * The resolver whose answers are checked and pinned. Its answers go through
   * the same classification as DNS's, so a lookup cannot admit a private
   * address; it exists so a deny-mode request can run without real DNS.
   */
  lookup?: LookupLike;
}

/**
 * Under deny, reject redirects so follow-up requests cannot bypass policy.
 *
 * `options.site` names the call site. Under `deny`, a request to exactly the
 * origin admitted for that site is sent unpinned (the operator chose the host,
 * whatever it resolves to) but still with redirects refused; everything else
 * the site asks for goes through the same public-destination check as every
 * other caller. Tenant paths pass no site and so can never use an admission.
 *
 * A `Request` input is taken apart into `(url, init)` under either policy, and
 * under `deny` the pinned dispatcher is one `nativeFetch` can drive, so the
 * global fetch and an injected one work as well as this package's own.
 *
 * A hostname in the operator's host map (`OCMGR_EGRESS_HOSTS`, which load-test
 * cells use to put a mock in front of real vendors) is connected only to its
 * mapped addresses, over HTTPS under either policy, with redirects refused and without
 * the public-destination check: the operator chose those addresses, private
 * ones included, as with an admission. The hostname stays in the URL, so the
 * Host header, TLS SNI and certificate verification are exactly production's.
 * That is what keeps the map from being an interception switch: TLS still
 * verifies against the CAs this process trusts, so only a server holding a
 * certificate for that hostname from one of them can answer (a cell trusts a
 * throwaway load-test CA through NODE_EXTRA_CA_CERTS). Unmapped hosts are
 * untouched.
 */
function rawEgressFetch(
  policy = egressPolicy(),
  nativeFetch: typeof fetch = undiciFetch as unknown as typeof fetch,
  options: EgressFetchOptions = {},
): typeof fetch {
  if (policy === 'allow') {
    return async (input, init) => {
      const mapped = mappedAddresses(requestUrl(input));
      const [url, parts] = await requestParts(input, init);
      if (mapped !== undefined) return pinnedFetch(url, parts, mapped, nativeFetch);
      return nativeFetch(url, options.redirect ? { ...parts, redirect: options.redirect } : parts);
    };
  }
  return async (input, requestInit) => {
    // The destination is decided from the URL alone, before any of a Request's
    // body is read: a refused destination costs no body read.
    const url = requestUrl(input);
    const signal = requestSignal(input, requestInit);
    signal?.throwIfAborted();
    const mapped = mappedAddresses(url);
    if (mapped !== undefined) {
      const [, init] = await requestParts(input, requestInit);
      return pinnedFetch(url, init, mapped, nativeFetch);
    }
    if (isAdmitted(url, options.site)) {
      const [, init] = await requestParts(input, requestInit);
      return nativeFetch(url, { ...init, redirect: 'error' });
    }
    const lookup = options.lookup ?? defaultLookup;
    let addresses: string[];
    try {
      addresses = await assertPublicDestination(url, policy, (hostname) =>
        signal ? lookup(hostname, signal) : lookup(hostname),
      );
    } catch (error) {
      // The policy helper deliberately hides resolver diagnostics. Cancellation
      // is the caller's own failure, not a refused destination.
      signal?.throwIfAborted();
      throw error;
    }
    signal?.throwIfAborted();
    const [, init] = await requestParts(input, requestInit);
    return pinnedFetch(url, init, addresses, nativeFetch);
  };
}

/** One request connected only to `addresses`, redirects refused. */
async function pinnedFetch(
  url: string,
  init: RequestInit | undefined,
  addresses: readonly string[],
  nativeFetch: typeof fetch,
): Promise<Response> {
  const dispatcher = pinnedDispatcherFor(addresses, nativeFetch);
  try {
    const response = await nativeFetch(url, {
      ...init,
      redirect: 'error',
      dispatcher,
    } as unknown as RequestInit);
    // close waits for body consumption without buffering it or killing SSE.
    void dispatcher.close().catch(() => dispatcher.destroy());
    return response;
  } catch (error) {
    await dispatcher.destroy();
    throw error;
  }
}

/**
 * Default transport for connectors created before runtime configuration loads.
 * Resolve the operator's policy at each request, so a singleton cannot capture
 * the initial allow policy before serve/worker applies its hosted deny setting.
 */
export const policyFetch: typeof fetch = (input, init) => egressFetch()(input, init);

export class ResponseBodyLimitError extends Error {
  constructor() {
    super('Source response exceeds the byte limit');
    this.name = 'ResponseBodyLimitError';
  }
}
/**
 * The body did not arrive whole: too slow, the connection broke in the middle,
 * or the caller aborted the read. A transport failure, never an answer.
 */
export class ResponseBodyTimeoutError extends Error {
  constructor() {
    super('Source response read aborted, broken off or timed out');
    this.name = 'ResponseBodyTimeoutError';
  }
}
export interface BodyReadOptions {
  maxBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal | undefined;
}

/** Bound retained allocation as well as decoded bytes, independently of chunk count. */
export async function readBytesBounded(
  response: Response,
  options: BodyReadOptions = {},
): Promise<Buffer> {
  const maxBytes = options.maxBytes ?? 8 * 1024 * 1024;
  const timeoutMs = options.timeoutMs ?? 30_000;
  if (
    !Number.isSafeInteger(maxBytes) ||
    maxBytes <= 0 ||
    !Number.isFinite(timeoutMs) ||
    timeoutMs <= 0
  )
    throw new Error('Invalid response body budget');
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Source returned an empty response');
  let bytes = Buffer.allocUnsafe(Math.min(32 * 1024, maxBytes));
  let size = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    abort = () => reject(new ResponseBodyTimeoutError());
    timer = setTimeout(abort, timeoutMs);
    options.signal?.addEventListener('abort', abort, { once: true });
    if (options.signal?.aborted) abort();
  });
  const read = async () => {
    for (;;) {
      const chunk = await reader.read().catch(() => {
        // A stream's own error can hold bytes of the answer. Do not pass it on.
        throw new ResponseBodyTimeoutError();
      });
      if (chunk.done) break;
      const nextSize = size + chunk.value.byteLength;
      if (nextSize > maxBytes) throw new ResponseBodyLimitError();
      // Retaining each chunk lets one-byte chunks consume far more memory
      // than their payload. Copy into a bounded, geometrically grown buffer.
      if (nextSize > bytes.length) {
        const grown = Buffer.allocUnsafe(Math.min(maxBytes, Math.max(nextSize, bytes.length * 2)));
        bytes.copy(grown, 0, 0, size);
        bytes = grown;
      }
      bytes.set(chunk.value, size);
      size = nextSize;
    }
    return bytes.subarray(0, size);
  };
  try {
    // Race once for the whole read: racing each chunk against the same pending
    // deadline retains a promise reaction for every chunk until the timer fires.
    return await Promise.race([read(), deadline]);
  } catch (error) {
    // A hostile underlying stream must not keep cancellation itself pending.
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer);
    if (abort) options.signal?.removeEventListener('abort', abort);
    reader.releaseLock();
  }
}

/** Decode HTTP text like Response.text(), consuming one leading UTF-8 byte-order mark. */
export async function readTextBounded(
  response: Response,
  options: BodyReadOptions = {},
): Promise<string> {
  return new TextDecoder().decode(await readBytesBounded(response, options));
}

/** JSON-only callers share the same allocation, byte, cancellation and time bounds. */
export async function readJsonBounded(
  response: Response,
  options: BodyReadOptions = {},
): Promise<unknown> {
  if (!response.body) throw new Error('Source returned empty JSON');
  const text = await readTextBounded(response, options);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('Source returned invalid JSON');
  }
}

/** Time one HTTP exchange through response headers, including DNS/policy checks. */
export function egressFetch(
  policy = egressPolicy(),
  nativeFetch: typeof fetch = undiciFetch as unknown as typeof fetch,
  options: EgressFetchOptions = {},
): typeof fetch {
  const request = rawEgressFetch(policy, nativeFetch, options);
  return async (input, init) => {
    if (!telemetryEnabled()) return request(input, init);
    return withSpan(
      `egress ${options.kind ?? 'other'}`,
      'CLIENT',
      { 'connector.kind': options.kind ?? 'other' },
      async (span) => {
        const start = performance.now();
        let outcome = 'ok';
        try {
          const response = await request(input, init);
          span.setAttribute('http.response.status_code', response.status);
          // A vendor 4xx keeps its status code and outcome; only 5xx is an error
          // span (the job or tool that fails because of it marks its own failure).
          if (response.status >= 500) span.recordErrorClass('CONNECTOR');
          outcome =
            response.status >= 500 ? 'http_5xx' : response.status >= 400 ? 'http_4xx' : 'ok';
          return response;
        } catch (error) {
          outcome =
            error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name)
              ? 'timeout'
              : 'error';
          throw error;
        } finally {
          span.setAttribute('outcome', outcome);
          recordEgress({
            ...(options.kind ? { kind: options.kind } : {}),
            outcome,
            seconds: (performance.now() - start) / 1000,
          });
        }
      },
    );
  };
}
/** Evaluate policy at invocation time; constructing a connector must not freeze boot policy. */
export function fetchForKind(kind: string): typeof fetch {
  return (input, init) => egressFetch(undefined, undefined, { kind })(input, init);
}
export * from './app-broker.js';
