/**
 * The copy that is not on this machine (ADR 0014).
 *
 * `ocmgr backup` writes a dump to a directory. On the hosted stack that
 * directory is `/data`, which is ephemeral, and on a droplet it is the same
 * disk as the database — so the dump becomes a *backup* at the moment it lands
 * somewhere else. `OCMGR_BACKUP_S3_URL` is that somewhere: R2, or anything
 * speaking the S3 API (MinIO, B2, Wasabi, S3
 * itself) works through the same two variables.
 *
 * **Why this signs its own requests rather than importing the AWS SDK.**
 * Measured: `@aws-sdk/client-s3@3.1128.0` installs 18 MB across 27 packages
 * into an image whose whole production tree this would be a visible fraction
 * of — all to make one PUT, one HEAD, one GET and one list, usually against an
 * endpoint that is not AWS. SigV4 is a documented HMAC over a canonical
 * string, it is
 * about a hundred and fifty lines below, and this file already has the two
 * things that normally make signing awkward: the payload is a file whose size
 * and SHA-256 the backup has already computed, which is exactly what
 * `x-amz-content-sha256` and `Content-Length` want. The trade is real and
 * bounded — no multipart, so a dump over 5 GiB is refused with the SDK named
 * (`MAX_SINGLE_PUT`), rather than silently truncated.
 *
 * **`node:https` rather than `fetch`.** A streamed `fetch` body cannot carry a
 * `Content-Length` — undici strips it and sends chunked — and S3 refuses a
 * chunked PUT that is not `aws-chunked`. Reading a multi-gigabyte dump into a
 * Buffer to avoid that would defeat the point of streaming it.
 *
 * **What is not enforced here: retention.** The 35-day lifecycle ADR 0014 names
 * is a *bucket rule*, set once in R2's console or with `aws s3api
 * put-bucket-lifecycle-configuration`, not a delete loop in this process. A
 * backup writer that can also delete is one compromised credential away from
 * deleting the backups, and an expiry the storage provider enforces keeps
 * working on the night nothing runs. `https://ocmgr.com/docs/self-hosting/operations` has the JSON.
 */
import { createHash, createHmac } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { CliError } from '../errors.js';
import { parseBackupLocation, validBackupEndpoint } from './backup-location.js';
import { backupNamePattern, compareBackupNames, isLegacyDump } from './backup-name.js';

/** Above this a single PUT is refused by every S3 implementation. */
export const MAX_SINGLE_PUT = 5 * 1024 * 1024 * 1024;

const SERVICE = 's3';
const ALGORITHM = 'AWS4-HMAC-SHA256';
const EMPTY_SHA256 = createHash('sha256').update('').digest('hex');

/** Where an off-machine copy goes, and what signs the request. */
export interface S3Target {
  bucket: string;
  /** Key prefix without leading or trailing slash; `''` when the URL named none. */
  prefix: string;
  /** R2/MinIO's origin, path-style. `null` means virtual-hosted AWS. */
  endpoint: string | null;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string | null;
}

/** `s3://bucket/prefix` → the two halves, with the slashes tidied. */
export function parseS3Url(url: string): { bucket: string; prefix: string } {
  const location = parseBackupLocation(url);
  if (location === null) {
    throw new CliError(
      'CONFIG',
      'The backup location is not an s3:// URL with a bucket name.',
      'It looks like `s3://my-bucket` or `s3://my-bucket/ocmgr/prod`. The bucket must already exist; Datum never creates one.',
    );
  }
  return location;
}

/**
 * The configured target, or `null` when this instance has none.
 *
 * `null` is a supported way to run — the local directory with `--keep` is still
 * a copy, and `doctor` says what it is not — so the absence is quiet. A URL
 * *with* no credentials is not: that is somebody who meant to configure this
 * and will otherwise find out in a month.
 */
export function s3TargetFromEnv(env: NodeJS.ProcessEnv = process.env): S3Target | null {
  const url = env.OCMGR_BACKUP_S3_URL;
  if (url === undefined || url === '') return null;
  const { bucket, prefix } = parseS3Url(url);
  const accessKeyId = env.AWS_ACCESS_KEY_ID ?? '';
  const secretAccessKey = env.AWS_SECRET_ACCESS_KEY ?? '';
  if (accessKeyId === '' || secretAccessKey === '') {
    throw new CliError(
      'CONFIG',
      'OCMGR_BACKUP_S3_URL is set but AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY are not',
      'The credentials come from the standard AWS variables, so the same values work with the `aws` CLI when you need to check something by hand. On R2 they are an API token with Object Read & Write on this bucket.',
    );
  }
  const endpoint = env.OCMGR_BACKUP_S3_ENDPOINT;
  if (endpoint !== undefined && endpoint !== '' && !validBackupEndpoint(endpoint)) {
    throw new CliError(
      'CONFIG',
      'OCMGR_BACKUP_S3_ENDPOINT is not an http(s) URL containing only a host and optional path.',
      'R2 is `https://<account-id>.r2.cloudflarestorage.com`; MinIO is wherever it listens. Leave it unset for AWS S3 itself.',
    );
  }
  return {
    bucket,
    prefix,
    endpoint: endpoint === undefined || endpoint === '' ? null : endpoint.replace(/\/+$/, ''),
    // `auto` is what R2 wants and what every S3 implementation that does not
    // care accepts; AWS itself needs its own region, which is why the variable
    // falls back to the standard ones before the default.
    region:
      env.OCMGR_BACKUP_S3_REGION ??
      env.AWS_REGION ??
      env.AWS_DEFAULT_REGION ??
      (endpoint === undefined || endpoint === '' ? 'us-east-1' : 'auto'),
    accessKeyId,
    secretAccessKey,
    sessionToken:
      env.AWS_SESSION_TOKEN === undefined || env.AWS_SESSION_TOKEN === ''
        ? null
        : env.AWS_SESSION_TOKEN,
  };
}

/** `<prefix>/<name>`, or `<name>` when there is no prefix. */
export function keyFor(target: S3Target, name: string): string {
  return target.prefix === '' ? name : `${target.prefix}/${name}`;
}

/** Every byte S3 wants percent-encoded, which is not what encodeURIComponent does. */
function uriEncode(value: string, encodeSlash = true): string {
  let out = '';
  for (const ch of Buffer.from(value, 'utf8')) {
    const c = String.fromCharCode(ch);
    if (/[A-Za-z0-9\-._~]/.test(c)) out += c;
    else if (c === '/') out += encodeSlash ? '%2F' : '/';
    else out += `%${ch.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

interface Endpoint {
  https: boolean;
  hostname: string;
  port: number | null;
  /** What goes in front of the key in the path, e.g. `/my-bucket`. */
  basePath: string;
}

function endpointFor(target: S3Target): Endpoint {
  if (target.endpoint === null) {
    return {
      https: true,
      hostname: `${target.bucket}.s3.${target.region}.amazonaws.com`,
      port: null,
      basePath: '',
    };
  }
  const u = new URL(target.endpoint);
  return {
    https: u.protocol === 'https:',
    hostname: u.hostname,
    port: u.port === '' ? null : Number(u.port),
    // Path-style against a custom endpoint: virtual-hosted would need a
    // wildcard DNS entry per bucket, which MinIO on a docker network does not
    // have and an operator behind a proxy cannot make.
    basePath: `${u.pathname.replace(/\/+$/, '')}/${uriEncode(target.bucket)}`,
  };
}

/** The full https URL of an object, for a log line and for the manifest. */
export function objectUrl(target: S3Target, key: string): string {
  const e = endpointFor(target);
  const port = e.port === null ? '' : `:${e.port}`;
  return `${e.https ? 'https' : 'http'}://${e.hostname}${port}${e.basePath}/${uriEncode(key, false)}`;
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

export interface SignedRequest {
  method: string;
  /** The object key, unencoded, or `''` for a bucket-level request. */
  key: string;
  query?: Record<string, string>;
  payloadSha256: string;
  extraHeaders?: Record<string, string>;
}

/** The four steps of SigV4, in the order the AWS documentation numbers them. */
function sign(
  target: S3Target,
  req: SignedRequest,
  now: Date,
): { path: string; headers: Record<string, string>; endpoint: Endpoint } {
  const e = endpointFor(target);
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
  const date = stamp.slice(0, 8);
  const host = e.port === null ? e.hostname : `${e.hostname}:${e.port}`;

  const headers: Record<string, string> = {
    host,
    'x-amz-content-sha256': req.payloadSha256,
    'x-amz-date': stamp,
    ...(target.sessionToken === null ? {} : { 'x-amz-security-token': target.sessionToken }),
    ...(req.extraHeaders ?? {}),
  };
  const signed = Object.keys(headers)
    .map((h) => h.toLowerCase())
    .sort();
  const canonicalHeaders = signed.map((h) => `${h}:${String(headers[h] ?? '').trim()}\n`).join('');
  const canonicalUri =
    req.key === '' ? `${e.basePath}/` : `${e.basePath}/${uriEncode(req.key, false)}`;
  const canonicalQuery = Object.entries(req.query ?? {})
    .map(([k, v]) => [uriEncode(k), uriEncode(v)] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');

  const canonical = [
    req.method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signed.join(';'),
    req.payloadSha256,
  ].join('\n');
  const scope = `${date}/${target.region}/${SERVICE}/aws4_request`;
  const stringToSign = [
    ALGORITHM,
    stamp,
    scope,
    createHash('sha256').update(canonical).digest('hex'),
  ].join('\n');
  const key = hmac(
    hmac(hmac(hmac(`AWS4${target.secretAccessKey}`, date), target.region), SERVICE),
    'aws4_request',
  );
  const signature = createHmac('sha256', key).update(stringToSign, 'utf8').digest('hex');
  headers.authorization = `${ALGORITHM} Credential=${target.accessKeyId}/${scope}, SignedHeaders=${signed.join(';')}, Signature=${signature}`;
  const path = canonicalQuery === '' ? canonicalUri : `${canonicalUri}?${canonicalQuery}`;
  return { path, headers, endpoint: e };
}

export interface S3Response {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  /** The body, when it was small enough to hold — never for a `sink`. */
  text: string;
}

export interface SendOptions extends SignedRequest {
  /** Shared deadline across requests and retry waits. */
  signal?: AbortSignal;
  /** Reject successful buffered responses above this byte count. */
  maxResponseBytes?: number;
  /** Re-opened per attempt, so a retry does not resume a spent stream. */
  body?: () => NodeJS.ReadableStream;
  contentLength?: number;
  contentType?: string;
  /** Where a GET's bytes go. Without one the body is buffered into `text`. */
  sink?: () => NodeJS.WritableStream;
  now?: Date;
}

/** How many times a 5xx, a 429 or a dropped socket is tried again. */
export const MAX_ATTEMPTS = 4;

/**
 * Is this worth a second attempt, or is it an answer?
 *
 * The distinction is the whole of the retry policy. A 500, a 503 and a
 * `SlowDown` are the storage provider having a minute, and a nightly backup
 * that gives up on one of them has not run — which is the failure mode this
 * whole area exists to avoid. A 403 is a credential, a 404 is a bucket that is
 * not there and a 400 is a request this code got wrong: repeating any of them
 * three more times turns a clear error into a slow one.
 */
function worthRetrying(status: number): boolean {
  return status >= 500 || status === 429;
}

/** ECONNRESET at byte 400,000,000 of a dump is not a reason to stop for a day. */
function transient(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  return (
    code === 'ECONNRESET' ||
    code === 'ETIMEDOUT' ||
    code === 'EPIPE' ||
    code === 'ENOTFOUND' ||
    code === 'EAI_AGAIN' ||
    code === 'ECONNREFUSED' ||
    (err instanceof Error && err.message.includes('did not answer in 300s'))
  );
}

/**
 * One signed request, tried again when the answer was the endpoint's fault.
 *
 * Every attempt signs afresh — a SigV4 signature is over `x-amz-date` and is
 * only valid for fifteen minutes, so a retry after a long timeout that reused
 * the first signature would be refused for the wrong reason — and re-opens the
 * body, which is why `body` is a factory rather than a stream: a stream is
 * spent once it has been read, and an upload retried with an exhausted one
 * would PUT nothing and be told the length was wrong.
 *
 * It is exported because a bucket has to be *made* somewhere — not by this
 * process, which never creates a destination it was not given, but by a test
 * harness that stands up an S3 server and needs the same signer to talk to it.
 */
export async function s3Request(target: S3Target, options: SendOptions): Promise<S3Response> {
  let last: unknown;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    options.signal?.throwIfAborted();
    try {
      const res = await sendOnce(target, options);
      if (attempt === MAX_ATTEMPTS || !worthRetrying(res.status)) return res;
      last = res;
    } catch (err) {
      if (attempt === MAX_ATTEMPTS || !transient(err)) throw err;
      last = err;
    }
    // 200ms, 800ms, 3.2s, jittered so two workers that failed together do not
    // come back together. Bounded on purpose: a backup is not a page.
    await sleep(200 * 4 ** (attempt - 1) * (0.5 + Math.random()), undefined, {
      signal: options.signal,
    });
  }
  // Unreachable — the last attempt returns or throws — but a loop that can fall
  // out of the bottom deserves a definite answer rather than `undefined`.
  if (last instanceof Error) throw last;
  return last as S3Response;
}

async function sendOnce(target: S3Target, options: SendOptions): Promise<S3Response> {
  const extra: Record<string, string> = { ...(options.extraHeaders ?? {}) };
  const { path, headers, endpoint } = sign(
    target,
    { ...options, extraHeaders: extra },
    options.now ?? new Date(),
  );
  if (options.contentLength !== undefined)
    headers['content-length'] = String(options.contentLength);
  if (options.contentType !== undefined) headers['content-type'] = options.contentType;

  const requestFn = endpoint.https ? httpsRequest : httpRequest;
  return new Promise<S3Response>((resolve, reject) => {
    const req = requestFn(
      {
        method: options.method,
        // URL authorities and the signed Host retain IPv6 brackets; the
        // socket hostname must be the bare address or Node tries DNS on [::1].
        hostname: endpoint.hostname.replace(/^\[|\]$/g, ''),
        ...(endpoint.port === null ? {} : { port: endpoint.port }),
        path,
        headers,
        signal: options.signal,
        // A dump is not fast and a bucket is not local; the default socket
        // timeout of "never" is the one that turns a network partition into a
        // nightly job that is still running at noon.
        timeout: 300_000,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (options.sink !== undefined && status >= 200 && status < 300) {
          pipeline(res, options.sink())
            .then(() => resolve({ status, headers: res.headers, text: '' }))
            .catch(reject);
          return;
        }
        let text = '';
        let bytes = 0;
        res.setEncoding('utf8');
        // A listing can contain 1,000 long keys. Never return a clipped success:
        // losing its continuation token silently hides the remaining backups.
        const limit =
          status >= 200 && status < 300 ? (options.maxResponseBytes ?? 8 * 1024 * 1024) : 64_000;
        res.on('data', (chunk: string) => {
          bytes += Buffer.byteLength(chunk, 'utf8');
          if (bytes > limit && status >= 200 && status < 300) {
            res.destroy(
              new Error(
                options.maxResponseBytes === undefined
                  ? 'the storage endpoint response exceeds 8 MiB'
                  : 'the storage endpoint response exceeds its byte limit',
              ),
            );
            return;
          }
          if (text.length < limit) text += chunk;
        });
        res.on('end', () => resolve({ status, headers: res.headers, text }));
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error('the storage endpoint did not answer in 300s')));
    req.on('error', reject);
    if (options.body === undefined) {
      req.end();
      return;
    }
    pipeline(options.body(), req).catch(reject);
  });
}

/** Keep known S3 codes and our hints; provider text can echo signed-request credentials. */
function s3Error(what: string, res: S3Response, target: S3Target): CliError {
  const reportedCode = /<Code>([^<]+)<\/Code>/.exec(res.text)?.[1] ?? '';
  const hints: Record<string, string> = {
    NoSuchBucket: `The bucket \`${target.bucket}\` does not exist at this endpoint. Datum never creates one: a backup that silently invents its own destination is a backup nobody can find.`,
    AccessDenied:
      'The credential reached the endpoint and was refused. On R2 the token needs Object Read & Write on this bucket; on S3 it needs s3:PutObject, s3:GetObject and s3:ListBucket.',
    SignatureDoesNotMatch:
      'The secret key is wrong, or the region is. With a custom endpoint set OCMGR_BACKUP_S3_REGION to `auto` for R2, or to whatever the endpoint expects.',
    InvalidAccessKeyId: 'AWS_ACCESS_KEY_ID is not a key this endpoint knows.',
  };
  const code = Object.hasOwn(hints, reportedCode) ? reportedCode : `HTTP ${res.status}`;
  return new CliError(
    'CONNECTOR',
    `${what}: ${code}`,
    hints[code] ??
      'Check OCMGR_BACKUP_S3_URL, OCMGR_BACKUP_S3_ENDPOINT and the AWS_* credentials; `aws s3 ls` with the same values is the quickest second opinion.',
  );
}

export interface UploadResult {
  key: string;
  url: string;
  bytes: number;
  /** The local MD5, only when the endpoint's ETag agrees; never opaque provider metadata. */
  etag: string | null;
  /**
   * A HEAD after the PUT agreed about the length, and about the MD5 when the
   * endpoint's ETag was one. An upload nobody read back is a hope.
   */
  verified: boolean;
}

/**
 * Stream one local file to `key`, then read the object's own metadata back.
 *
 * The HEAD is not ceremony. A PUT that returns 200 has been *accepted*; the two
 * failures worth catching are a truncated body (a socket that closed mid-dump,
 * which some endpoints accept and store short) and an endpoint that quietly
 * wrote somewhere else. Comparing the length, and the MD5 when the ETag is one,
 * costs one round trip on a file that took minutes to send.
 */
export async function uploadFile(
  target: S3Target,
  key: string,
  path: string,
  input: { bytes: number; sha256: string; contentType?: string },
): Promise<UploadResult> {
  if (input.bytes > MAX_SINGLE_PUT) {
    throw new CliError(
      'CONFIG',
      `the dump is ${input.bytes} bytes and a single PUT tops out at 5 GiB`,
      'ocmgr uploads in one request and does not implement multipart. Copy it up with `aws s3 cp` (which does), or keep the local copy and mirror the directory with `rclone`.',
    );
  }
  /*
   * A hash per attempt, not one across all of them.
   *
   * `s3Request` re-opens the body on a retry, and a single `createHash` shared
   * between attempts would end up as the MD5 of the file concatenated with
   * itself — so the HEAD below would disagree, and `verified` would be false on
   * an upload that was fine. The last attempt's hash is the one the endpoint
   * actually received.
   */
  let md5 = createHash('md5');
  const body = () => {
    md5 = createHash('md5');
    // Keep the file inside the stream chain: pipe alone neither forwards its
    // read errors nor closes it when the request fails and destroys the body.
    const counter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        md5.update(chunk);
        cb(null, chunk);
      },
    });
    void pipeline(createReadStream(path), counter).catch((error) => counter.destroy(error));
    return counter;
  };
  const res = await s3Request(target, {
    method: 'PUT',
    key,
    payloadSha256: input.sha256,
    body,
    contentLength: input.bytes,
    contentType: input.contentType ?? 'application/octet-stream',
  });
  if (res.status < 200 || res.status >= 300) throw s3Error(`uploading ${key}`, res, target);

  const etagHeader = res.headers.etag;
  const etag = typeof etagHeader === 'string' ? etagHeader.replaceAll('"', '') : null;
  const head = await headObject(target, key);
  const digest = md5.digest('hex');
  const verified =
    head !== null &&
    head.bytes === input.bytes &&
    // A multipart ETag is `<hex>-<parts>` and is not an MD5 of anything; this
    // upload is never multipart, but an endpoint is free to answer with one and
    // "cannot check" must not read as "checked and wrong".
    (head.etag === null || !/^[0-9a-f]{32}$/.test(head.etag) || head.etag === digest);
  return {
    key,
    url: objectUrl(target, key),
    bytes: input.bytes,
    // This reaches plaintext manifests and shared operational history. Provider
    // headers can echo signed-request credentials; retain only a value that
    // agrees with bytes we hashed locally, constructed from that local digest.
    etag: etag === digest ? digest : null,
    verified,
  };
}

export interface ObjectHead {
  bytes: number;
  etag: string | null;
  lastModified: string | null;
}

/** The object's metadata, or `null` when it is not there. */
export async function headObject(target: S3Target, key: string): Promise<ObjectHead | null> {
  const res = await s3Request(target, { method: 'HEAD', key, payloadSha256: EMPTY_SHA256 });
  if (res.status === 404) return null;
  if (res.status < 200 || res.status >= 300) throw s3Error(`reading ${key}`, res, target);
  const etag = res.headers.etag;
  const modified = res.headers['last-modified'];
  return {
    bytes: Number(res.headers['content-length'] ?? 0),
    etag: typeof etag === 'string' ? etag.replaceAll('"', '') : null,
    lastModified: typeof modified === 'string' ? new Date(modified).toISOString() : null,
  };
}

export interface ObjectSummary {
  key: string;
  bytes: number;
  lastModified: string | null;
}

/** Decode XML text once; an escaped ampersand must not decode a second entity. */
function xmlText(value: string): string {
  return value.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (entity, name: string) => {
    const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
    if (!name.startsWith('#')) return named[name] ?? entity;
    const code = name.startsWith('#x')
      ? Number.parseInt(name.slice(2), 16)
      : Number.parseInt(name.slice(1), 10);
    return code <= 0x10ffff ? String.fromCodePoint(code) : entity;
  });
}

/**
 * Every object under a prefix, newest last.
 *
 * The XML is read with two regular expressions rather than a parser, and that
 * is a deliberate limit rather than an accident: the three fields wanted are
 * flat text in a `<Contents>` element, and adding an XML dependency to read
 * them would be a dependency in the runtime image for one listing a night.
 */
export async function listObjects(
  target: S3Target,
  prefix = keyFor(target, ''),
): Promise<ObjectSummary[]> {
  const out: ObjectSummary[] = [];
  const seenTokens = new Set<string>();
  let token: string | undefined;
  do {
    const query: Record<string, string> = { 'list-type': '2', prefix };
    if (token !== undefined) query['continuation-token'] = token;
    const res = await s3Request(target, {
      method: 'GET',
      key: '',
      query,
      payloadSha256: EMPTY_SHA256,
    }).catch(() => {
      // This request has no local input/output streams: its failures belong
      // to storage, never Postgres or a file on disk. Keep endpoint details
      // out of the error, since a configured URL may contain credentials.
      throw new CliError(
        'CONNECTOR',
        'The storage endpoint could not return a complete backup listing.',
        'Check OCMGR_BACKUP_S3_ENDPOINT and the storage service, then retry the restore.',
      );
    });
    if (res.status < 200 || res.status >= 300) {
      throw s3Error(`listing ${target.bucket}/${prefix}`, res, target);
    }
    const page = res.text.trim();
    if (
      !/^(?:<\?xml\s[^?]*\?>\s*)?<ListBucketResult(?:\s[^>]*)?>/.test(page) ||
      !page.endsWith('</ListBucketResult>')
    ) {
      throw new CliError(
        'CONNECTOR',
        'The storage endpoint returned an incomplete or invalid backup listing.',
        'Check the S3-compatible storage service and retry the restore.',
      );
    }
    for (const [, block] of res.text.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      const key = /<Key>([^<]*)<\/Key>/.exec(block ?? '')?.[1];
      if (key === undefined) continue;
      const modified = /<LastModified>([^<]*)<\/LastModified>/.exec(block ?? '')?.[1] ?? null;
      out.push({
        key: xmlText(key),
        bytes: Number(/<Size>(\d+)<\/Size>/.exec(block ?? '')?.[1] ?? 0),
        lastModified: modified,
      });
    }
    const next = /<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(res.text)?.[1];
    token = next === undefined ? undefined : xmlText(next);
    if (/<IsTruncated>\s*true\s*<\/IsTruncated>/.test(res.text) && !token) {
      throw new CliError(
        'CONNECTOR',
        'the storage endpoint returned a truncated listing without a continuation token',
        'Check the S3-compatible storage service; no incomplete listing will be used to select a backup.',
      );
    }
    if (token !== undefined) {
      if (token === '' || seenTokens.has(token)) {
        throw new CliError(
          'CONNECTOR',
          'the storage endpoint returned an empty or repeated continuation token',
          'Check the S3-compatible storage service; no incomplete listing will be used to select a backup.',
        );
      }
      seenTokens.add(token);
    }
  } while (token !== undefined);
  out.sort((a, b) => (a.lastModified ?? '').localeCompare(b.lastModified ?? ''));
  return out;
}

/** Read a bounded object without allowing provider or transport details into errors. */
export async function getSmallObject(
  target: S3Target,
  key: string,
  signal: AbortSignal,
  maxResponseBytes: number,
  request = s3Request,
): Promise<string> {
  try {
    const res = await request(target, {
      method: 'GET',
      key,
      payloadSha256: EMPTY_SHA256,
      signal,
      maxResponseBytes,
    });
    if (res.status !== 200 || Buffer.byteLength(res.text) > maxResponseBytes) throw new Error();
    return res.text;
  } catch {
    // Neither a transport exception nor an S3 error body is safe to report.
    throw new Error('The catalog object could not be read');
  }
}

/** Bounded ListObjectsV2 directory walk; node:http(s) never follows redirects. */
export async function listCommonPrefixes(
  target: S3Target,
  prefix: string,
  signal: AbortSignal,
  request = s3Request,
): Promise<{ prefixes: string[]; partial: boolean }> {
  try {
    const prefixes: string[] = [];
    const seen = new Set<string>();
    let token: string | undefined;
    do {
      signal.throwIfAborted();
      const res = await request(target, {
        method: 'GET',
        key: '',
        payloadSha256: EMPTY_SHA256,
        signal,
        query: {
          'list-type': '2',
          prefix,
          delimiter: '/',
          'max-keys': String(1000 - prefixes.length),
          ...(token === undefined ? {} : { 'continuation-token': token }),
        },
      });
      const page = res.text.trim();
      if (
        res.status !== 200 ||
        !/^(?:<\?xml\s[^?]*\?>\s*)?<ListBucketResult(?:\s[^>]*)?>/.test(page) ||
        !page.endsWith('</ListBucketResult>')
      )
        throw new Error();
      for (const [, block] of page.matchAll(/<CommonPrefixes>([\s\S]*?)<\/CommonPrefixes>/g)) {
        const value = /<Prefix>([^<]*)<\/Prefix>/.exec(block ?? '')?.[1];
        if (value === undefined) throw new Error();
        prefixes.push(xmlText(value));
        if (prefixes.length >= 1000) return { prefixes, partial: true };
      }
      if (!/<IsTruncated>\s*(true|false)\s*<\/IsTruncated>/.test(page)) throw new Error();
      if (/<IsTruncated>\s*false\s*<\/IsTruncated>/.test(page)) break;
      const next = /<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(page)?.[1];
      token = next === undefined ? undefined : xmlText(next);
      if (!token || seen.has(token)) throw new Error();
      seen.add(token);
    } while (token);
    return { prefixes, partial: false };
  } catch {
    throw new Error('The catalog listing could not be read');
  }
}

/** Stream one object to a local path. The bytes are the restore's input. */
export async function downloadObject(
  target: S3Target,
  key: string,
  destination: string,
): Promise<number> {
  const res = await s3Request(target, {
    method: 'GET',
    key,
    payloadSha256: EMPTY_SHA256,
    sink: () => createWriteStream(destination, { mode: 0o600 }),
  });
  if (res.status === 404) {
    throw new CliError(
      'NOT_FOUND',
      `${key} is not in ${target.bucket}`,
      'Check the object key against the bucket listing and the prefix in OCMGR_BACKUP_S3_URL.',
    );
  }
  if (res.status < 200 || res.status >= 300) throw s3Error(`downloading ${key}`, res, target);
  return res.status;
}

/** The newest dump under the target's prefix, ignoring the manifests beside them. */
export async function newestDump(target: S3Target): Promise<ObjectSummary | null> {
  const full = backupNamePattern();
  const prefix = keyFor(target, '');
  const objects = await listObjects(target);
  const nonempty = new Set(objects.filter((o) => o.bytes > 0).map((o) => o.key));
  const archives = objects
    .filter((o) => o.bytes > 0 && o.key.startsWith(prefix) && full.test(o.key.slice(prefix.length)))
    .sort((a, b) => compareBackupNames(b.key, a.key));
  // A failed upload can leave the archive visible before the sidecar exists.
  const complete = archives.find((o) => nonempty.has(`${o.key}.manifest.json`));
  if (complete) return complete;
  const listed = new Set(objects.map((o) => o.key));
  return archives.find((o) => isLegacyDump(o.key) && !listed.has(`${o.key}.manifest.json`)) ?? null;
}
