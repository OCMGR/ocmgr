/** Only the reviewed S3 upload and a read-only credential probe use this transport. */
import { createHash, createHmac } from 'node:crypto';
import { PieceCredentialError } from '@ocmgr/core';
import { policyFetch } from '@ocmgr/egress';
import { PIECE_MAX_BYTES, type PieceInvocation, type PieceOutcome } from '@ocmgr/pieces-runner';
import { z } from 'zod';
import type { PieceCancelled } from './invoke.js';
import { readRetryAfterSeconds } from './retry-after.js';

export const isS3Api = (name: string, version: string): boolean =>
  name === '@activepieces/piece-amazon-s3' && version === '0.7.0';

// Bucket names are unique within a partition. Keep the namespace of legacy
// regions distinct even if this transport cannot currently sign for them.
export function s3Partition(region: unknown): string {
  const name = String(region ?? 'us-east-1');
  if (name.startsWith('cn-')) return 'aws-cn';
  if (name.startsWith('us-gov-')) return 'aws-us-gov';
  if (name.startsWith('eusc-')) return 'aws-eusc';
  return name.match(/^(?:us|eu)-(iso[a-z]?)-/)?.[1] ?? 'aws';
}

const address = z.object({
  region: z
    .string()
    .max(40)
    .regex(/^(?:[a-z]{2}|us-gov)-[a-z]+-\d+$/, 'Use an AWS region such as eu-north-1.'),
  bucket: z
    .string()
    .regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/)
    .refine(
      (s) => !s.includes('..') && !/^\d+\.\d+\.\d+\.\d+$/.test(s),
      'Use a valid S3 bucket name.',
    ),
});

const credentials = z.strictObject({
  ...address.shape,
  accessKeyId: z.string().regex(/^[A-Za-z0-9]{1,128}$/),
  secretAccessKey: z.string().min(1).max(1024),
});

const prefixSchema = z
  .string()
  .max(256)
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9_-]*(?:\/[A-Za-z0-9_-]+)*$/,
    'Use a prefix without empty segments or a trailing slash.',
  )
  .default('ocmgr');

export const s3Destination = address.extend({
  region: address.shape.region.default('us-east-1'),
  prefix: prefixSchema,
});

export function s3Prefix(value: unknown): string {
  const prefix = prefixSchema.safeParse(value);
  if (!prefix.success)
    throw new PieceCredentialError(
      'Invalid S3 sink prefix. Use a path without empty segments or a trailing slash.',
    );
  return prefix.data;
}

const deliveryPath = /^\/sink=[A-Za-z0-9-]+\/dt=\d{4}-\d{2}-\d{2}\/[A-Za-z0-9-]+\.jsonl\.gz$/;

// The host constructs these props from the durable delivery, including when
// rewriting an older object. No custom endpoint, ACL, query or arbitrary path.
const upload = z.strictObject({
  fileName: z.string().max(1024),
  file: z.strictObject({ ocmgr_base64: z.base64().min(1).max(PIECE_MAX_BYTES) }),
  type: z.literal('application/gzip'),
});

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const hmac = (key: string | Buffer, data: string) =>
  createHmac('sha256', key).update(data).digest();

// SigV4 for a fixed set of headers, an already encoded path and no query.
// Hash the same bytes we send. Emit neither the secret nor the signature in results.
function signedRequest(auth: z.infer<typeof credentials>, file?: z.infer<typeof upload>) {
  const service = file ? 's3' : 'sts';
  const suffix = s3Partition(auth.region) === 'aws-cn' ? 'amazonaws.com.cn' : 'amazonaws.com';
  // Dotted bucket names do not match the regional wildcard TLS certificate.
  const pathStyle = auth.bucket.includes('.');
  const endpoint = `${service}.${auth.region}.${suffix}`;
  const host = file && !pathStyle ? `${auth.bucket}.${endpoint}` : endpoint;
  const base = pathStyle ? `/${auth.bucket}` : '';
  const path = file ? `${base}/${file.fileName.split('/').map(encodeURIComponent).join('/')}` : '/';
  const method = file ? 'PUT' : 'POST';
  const body = file
    ? Buffer.from(file.file.ocmgr_base64, 'base64')
    : 'Action=GetCallerIdentity&Version=2011-06-15';
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
  const day = stamp.slice(0, 8);
  const scope = [day, auth.region, service, 'aws4_request'].join('/');
  const digest = sha256(body);
  const headers: Record<string, string> = {
    'content-type': file?.type ?? 'application/x-www-form-urlencoded',
    host,
    'x-amz-content-sha256': digest,
    'x-amz-date': stamp,
  };
  const names = Object.keys(headers).sort();
  const signed = names.join(';');
  const canonical = [
    method,
    path,
    '',
    names.map((k) => `${k}:${headers[k]}\n`).join(''),
    signed,
    digest,
  ].join('\n');
  const key = hmac(
    hmac(hmac(hmac(`AWS4${auth.secretAccessKey}`, day), auth.region), service),
    'aws4_request',
  );
  const algorithm = 'AWS4-HMAC-SHA256';
  const signature = hmac(key, [algorithm, stamp, scope, sha256(canonical)].join('\n')).toString(
    'hex',
  );
  headers.authorization = `${algorithm} Credential=${auth.accessKeyId}/${scope}, SignedHeaders=${signed}, Signature=${signature}`;
  return { url: `https://${host}${path}`, method, headers, body };
}

export async function invokeS3Api(
  invocation: PieceInvocation,
  prefix: unknown,
  timeoutMs: number,
  fetcher: typeof fetch = policyFetch,
  cancel?: AbortSignal,
): Promise<PieceOutcome | PieceCancelled> {
  const auth = credentials.safeParse((invocation.auth as { props?: unknown } | undefined)?.props);
  if (!auth.success)
    throw new PieceCredentialError(
      'S3 requires a bucket name, AWS region, access key ID and secret access key.',
    );
  const target = s3Prefix(prefix);
  const verify = invocation.kind === 'verify';
  const file =
    invocation.kind === 'action' && invocation.name === 'upload-file'
      ? upload.safeParse(invocation.propsValue).data
      : undefined;
  if (
    !verify &&
    (!file?.fileName.startsWith(target) || !deliveryPath.test(file.fileName.slice(target.length)))
  )
    return { ok: false, error: 'invalid' };
  if (cancel?.aborted) return { ok: false, error: 'cancelled' };
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return { ok: false, error: 'timeout' };
  const deadline = AbortSignal.timeout(Math.min(timeoutMs, 30_000));
  const signal = cancel ? AbortSignal.any([deadline, cancel]) : deadline;
  const { url, ...request } = signedRequest(auth.data, file);
  try {
    const response = await fetcher(url, { ...request, redirect: 'error', signal });
    // Discard STS identity data and vendor errors, which can echo signed headers.
    void response.body?.cancel().catch(() => undefined);
    const status = response.status;
    if (status === 200)
      return {
        ok: true,
        result: verify
          ? { valid: true }
          : { status, ...(response.headers.get('etag')?.trim() ? { objectStored: true } : {}) },
        store: invocation.store,
      };
    if (status === 429 || status === 503)
      return {
        ok: false,
        error: 'rate_limit',
        retryAfterSeconds: readRetryAfterSeconds(response.headers),
      };
    if (status >= 400 && status <= 599 && status !== 408 && status !== 409)
      return { ok: false, error: 'http', httpStatus: status };
    return { ok: false, error: 'failed' };
  } catch {
    if (cancel?.aborted) return { ok: false, error: 'cancelled', dispatched: true };
    return { ok: false, error: signal.aborted ? 'timeout' : 'failed' };
  }
}
