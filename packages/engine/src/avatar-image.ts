import { createHash } from 'node:crypto';
import { CLASSIFY_SIZE, DHASH_HEIGHT, DHASH_WIDTH } from '@ocmgr/core';
import {
  type BodyReadOptions,
  defaultLookup,
  isPublicHost,
  type LookupLike,
  pinnedDispatcher,
  ResponseBodyLimitError,
  readBytesBounded,
} from '@ocmgr/egress';
import { type SQL, sql } from 'drizzle-orm';
import type { RequestInit, Response as UndiciResponse } from 'undici';
import { decodedThumbnail, withDecodedImage } from './image-decode.js';
import { trimmedTextSql } from './trim-sql.js';

export { MAX_INPUT_PIXELS } from './image-decode.js';

export const DEFAULT_CONCURRENCY = 8;

export const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;

export const DEFAULT_MAX_REDIRECTS = 3;

export const DEFAULT_TIMEOUT_MS = 10_000;

export const DEFAULT_HOST_DELAY_MS = 200;

export const DEFAULT_RETRIES = 2;

export type FetchLike = (url: string, init: RequestInit) => Promise<Response | UndiciResponse>;

/** sha256 of the URL: the cache key, and all of the URL the cache ever holds. */
export function avatarUrlDigest(url: string): string {
  return createHash('sha256').update(url.trim()).digest('hex');
}

export { trimmedTextSql as trimmedAvatarUrlSql } from './trim-sql.js';
export const avatarUrlDigestSql = (value: SQL): SQL =>
  sql`encode(sha256(convert_to(${trimmedTextSql(value)}, 'UTF8')), 'hex')`;

/** Stop waiting on DNS, pacing or an injected fetcher as well as the response body. */
export async function withinImageDeadline<T>(
  operation: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return operation;
  if (signal.aborted) {
    void operation.catch(() => undefined);
    signal.throwIfAborted();
  }
  let abort: () => void = () => {};
  const deadline = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    return await Promise.race([operation, deadline]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

// ---------------------------------------------------------------------------
// Fetching
// ---------------------------------------------------------------------------

export class NetworkError extends Error {}

/** Bound both payload bytes and retained allocation, regardless of fragmentation. */
export async function readCapped(
  response: Response | UndiciResponse,
  maxBytes: number,
  options: Omit<BodyReadOptions, 'maxBytes'> = {},
): Promise<Uint8Array | null> {
  const declared = Number(response.headers.get('content-length') ?? Number.NaN);
  if (Number.isFinite(declared) && declared > maxBytes) {
    void response.body?.cancel().catch(() => undefined);
    return null;
  }
  if (response.body === null) return new Uint8Array(0);
  try {
    const bytes = await readBytesBounded(response as Response, {
      timeoutMs: DEFAULT_TIMEOUT_MS,
      ...options,
      maxBytes,
    });
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  } catch (error) {
    if (error instanceof ResponseBodyLimitError) return null;
    throw error;
  }
}

async function readPrefix(
  response: Response | UndiciResponse,
  cap: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const parts: Buffer[] = [];
  let length = 0;
  try {
    while (length < cap) {
      signal.throwIfAborted();
      const { done, value } = await withinImageDeadline(reader.read(), signal);
      if (done) break;
      const part = Buffer.from(value.subarray(0, cap - length));
      parts.push(part);
      length += part.length;
    }
    return Buffer.concat(parts, length);
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export interface FetchedImage {
  bytes: Uint8Array;
  finalUrl: string;
}

// ---------------------------------------------------------------------------
// Where the fetcher is allowed to go
// ---------------------------------------------------------------------------

/**
 * An avatar URL is attacker-controlled. Not "attacker" in the abstract: a
 * `avatar_url` observation comes from whatever the connector read, and two of
 * the connectors take the value from the caller — the Common Room compat push
 * (`POST /community/v1/members`, any key with `write`) and a CSV import. So
 * this step will GET whatever it is handed, from inside the network the
 * instance is deployed in, which is the definition of server-side request
 * forgery.
 *
 * The interesting targets are all off the public internet: the cloud metadata
 * service on 169.254.169.254 (an EC2 role's credentials, in plain text, over
 * unauthenticated HTTP), Postgres and the API itself on localhost, and anything
 * else on the VPC. The response body never reaches the caller, but a blind
 * probe is still a probe: `avatar_hashes` records the status, the byte count
 * and the image dimensions per URL, which is an oracle for "is there something
 * on this host and port".
 *
 * So every hop is checked against the address it actually resolves to, not the
 * name it was given — a public hostname whose A record is 127.0.0.1, and a
 * public host that 302s to the metadata IP, are the two standard bypasses and
 * both are ordinary here rather than exotic. Each hop uses its own dispatcher
 * pinned to the checked addresses, so DNS cannot change the destination
 * between validation and connection. The URL stays intact for Host and TLS SNI.
 */
export interface FetchImageOptions {
  fetch: FetchLike;
  maxBytes: number;
  maxRedirects: number;
  timeoutMs: number;
  /** Injected so tests need no DNS. Defaults to a real lookup. */
  lookup?: LookupLike;
  allowUrl?: (url: URL) => boolean;
  beforeFetch?: (url: URL) => Promise<void>;
  beforeLookup?: (url: URL) => Promise<void>;
  accept?: string;
  signal?: AbortSignal;
  /** HTML discovery only: retain the prefix instead of rejecting a larger document. */
  prefix?: boolean;
}

/**
 * GET an image, following redirects by hand so the final URL is visible — it is
 * evidence: a Gravatar 302 to Slack's `ava_00NN` is how a default avatar
 * announces itself. Following them by hand is also what lets every hop be
 * checked against {@link isPublicHost} rather than only the URL we were given.
 *
 * Returns an unavailable reason for anything the source refused or that we
 * would not read; throws {@link NetworkError} for a failure worth retrying.
 */
export async function fetchImage(
  url: string,
  options: FetchImageOptions,
): Promise<FetchedImage | { unavailable: string }> {
  const lookup = options.lookup ?? defaultLookup;
  let current = url;
  for (let hop = 0; hop <= options.maxRedirects; hop += 1) {
    let parsed: URL;
    try {
      parsed = new URL(current);
    } catch {
      return { unavailable: 'bad url' };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { unavailable: `scheme ${parsed.protocol}` };
    }
    if (options.allowUrl && !options.allowUrl(parsed))
      return { unavailable: 'disallowed image source' };
    options.signal?.throwIfAborted();
    if (options.beforeLookup) {
      await withinImageDeadline(options.beforeLookup(parsed), options.signal);
      options.signal?.throwIfAborted();
    }
    const reachable = await withinImageDeadline(
      isPublicHost(parsed.hostname, lookup),
      options.signal,
    );
    options.signal?.throwIfAborted();
    if (!reachable.ok) return { unavailable: `blocked: ${reachable.why}` };
    const dispatcher = pinnedDispatcher(reachable.addresses);
    try {
      let response: Response | UndiciResponse;
      const timeout = AbortSignal.timeout(options.timeoutMs);
      const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
      try {
        await withinImageDeadline(options.beforeFetch?.(parsed) ?? Promise.resolve(), signal);
        signal.throwIfAborted();
        response = await withinImageDeadline(
          options.fetch(current, {
            dispatcher,
            method: 'GET',
            redirect: 'manual',
            signal,
            headers: { accept: options.accept ?? 'image/*' },
          }),
          signal,
        );
      } catch (err) {
        throw new NetworkError(err instanceof Error ? err.message : String(err));
      }
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        void response.body?.cancel().catch(() => undefined);
        if (location === null) return { unavailable: `${response.status} without location` };
        current = new URL(location, current).toString();
        continue;
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        // 403/404/410 on an expired signed export URL is the expected state of
        // old data. 5xx is the host's problem, not ours; either way the run goes
        // on and the URL is remembered as unavailable.
        return { unavailable: `http ${response.status}` };
      }
      const bytes = options.prefix
        ? await readPrefix(response, options.maxBytes, signal)
        : await readCapped(response, options.maxBytes, {
            timeoutMs: options.timeoutMs,
            signal,
          });
      if (bytes === null) return { unavailable: `over ${options.maxBytes} bytes` };
      return { bytes, finalUrl: current };
    } finally {
      // Destroy also stops unread/oversized bodies instead of waiting for them.
      await dispatcher.destroy();
    }
  }
  return { unavailable: `more than ${options.maxRedirects} redirects` };
}

// ---------------------------------------------------------------------------
// Decoding
// ---------------------------------------------------------------------------

export interface DecodedAvatar {
  thumbnail: Buffer | null;
  /** 9×8 luma samples for the dHash. */
  gray: Uint8Array;
  /** 16×16 RGB for the placeholder detector. */
  rgb: Uint8Array;
  width: number;
  height: number;
}

/**
 * Decode to the two small grids the pure functions want, or `null` when the
 * bytes are not an image sharp can read.
 *
 * Transparency is flattened onto white first: a PNG avatar with an alpha
 * channel would otherwise hash as though every transparent pixel were black,
 * and the same portrait exported with and without alpha would not match.
 */
export async function decodeAvatar(bytes: Uint8Array): Promise<DecodedAvatar | null> {
  return withDecodedImage(bytes, async (image, meta) => {
    const flat = () => image.clone().flatten({ background: '#ffffff' });
    const gray = await flat()
      .resize(DHASH_WIDTH, DHASH_HEIGHT, { fit: 'fill' })
      .toColourspace('b-w')
      .raw()
      .toBuffer();
    // Nearest-neighbour, deliberately, and only here. The detector counts
    // distinct colours, and a smoothing kernel invents intermediate tones at
    // every edge: the same two-colour identicon measures 2 colours resampled
    // with `nearest` and 21 with lanczos, which is enough to read as a
    // photograph. The dHash grid above keeps the smoothing, where it helps.
    const rgb = await flat()
      .resize(CLASSIFY_SIZE, CLASSIFY_SIZE, { fit: 'fill', kernel: 'nearest' })
      .toColourspace('srgb')
      .removeAlpha()
      .raw()
      .toBuffer();
    if (gray.length !== DHASH_WIDTH * DHASH_HEIGHT) return null;
    if (rgb.length !== CLASSIFY_SIZE * CLASSIFY_SIZE * 3) return null;
    return {
      gray: new Uint8Array(gray),
      rgb: new Uint8Array(rgb),
      width: meta.width ?? 0,
      height: meta.height ?? 0,
      thumbnail: bytes.length <= DEFAULT_MAX_BYTES ? await decodedThumbnail(image, meta) : null,
    };
  });
}
