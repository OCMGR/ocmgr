/**
 * Reading a JSON request body, with a ceiling.
 *
 * `c.req.json()` buffers whatever arrives. On the push routes — which exist
 * precisely so that a stranger's Zapier zap can POST at them all day — that is
 * an unauthenticated-shaped memory cost with an authenticated trigger: one
 * `write` key and a body the size of the container's RAM. Hono has no built-in
 * limit, so the read is done here instead, from the stream, and abandoned the
 * moment it goes over.
 *
 * `Content-Length` is checked first when the client sent one, so an oversized
 * body is refused before any of it is read. It is only an optimisation: a
 * chunked request carries no length and is caught by the running total, which
 * is why both halves are here.
 */
import { isUtf8 } from 'node:buffer';
import { currentIntakeDeadline, IntakeUnavailableError } from '@ocmgr/engine';
import { ApiError, badRequest } from './errors.js';

/**
 * 1 MiB. Their largest documented body is one user with a handful of tags and
 * custom fields — a few kilobytes — so this is three orders of magnitude of
 * headroom, and still small enough that a thousand concurrent pushes are a
 * gigabyte rather than a machine.
 */
export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

export const payloadTooLarge = (limit: number): ApiError =>
  new ApiError(
    'PAYLOAD_TOO_LARGE',
    `the request body is larger than ${limit} bytes`,
    'Reduce the request body or split it into smaller requests.',
  );

interface BodyReader {
  req: {
    header(name: string): string | undefined;
    text(): Promise<string>;
    raw: Request;
  };
}

/**
 * JSON from a complete body. A lossy decode can turn a malformed request into a
 * successful write with different data, so invalid UTF-8 is a syntax error here.
 */
export function parseJsonBytes(bytes: Buffer): unknown {
  if (!isUtf8(bytes)) throw new SyntaxError('JSON must be valid UTF-8.');
  return JSON.parse(bytes.toString('utf8'));
}

/** The body as text, refusing anything over `limit` bytes. */
export async function readBody(c: BodyReader, limit: number): Promise<string> {
  return (await readBodyBytes(c, limit)).toString('utf8');
}

/** Webhook bodies must finish before any database work begins. */
export const WEBHOOK_BODY_TIMEOUT_MS = 12_000;
/**
 * Read a webhook body under its deadline, then wait for one of the webhook
 * database slots `webhookIngress` holds, so only requests that have finished
 * arriving compete for the pool.
 */
export async function readWebhookBody(
  c: BodyReader & {
    get?(key: 'webhookDatabase'): ((retainedBytes: number) => Promise<void>) | undefined;
  },
  limit: number,
): Promise<Buffer> {
  const raw = await readBodyBytes(c, limit, WEBHOOK_BODY_TIMEOUT_MS);
  await c.get?.('webhookDatabase')?.(raw.buffer.byteLength);
  return raw;
}

export async function readBodyBytes(
  c: BodyReader,
  limit: number,
  timeoutMs?: number,
): Promise<Buffer> {
  const declared = Number(c.req.header('content-length'));
  if (Number.isFinite(declared) && declared > limit) throw payloadTooLarge(limit);

  const deadline = currentIntakeDeadline();
  if (deadline && deadline.remainingMs() < 1) throw new IntakeUnavailableError();
  const stream = c.req.raw.body;
  const reader = stream?.getReader();
  let completed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The earlier of the body timeout and the request's intake deadline. The
  // deadline answers 503 with Retry-After, the body timeout 408.
  const deadlineMs = deadline?.remainingMs();
  const intakeFirst =
    deadlineMs !== undefined && (timeoutMs === undefined || deadlineMs <= timeoutMs);
  const expiresMs = intakeFirst ? deadlineMs : timeoutMs;
  const expired =
    expiresMs === undefined
      ? undefined
      : new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () =>
              reject(
                intakeFirst
                  ? new IntakeUnavailableError()
                  : new ApiError('REQUEST_TIMEOUT', 'The request body timed out.'),
              ),
            expiresMs,
          );
        });
  const read = async () => {
    if (!reader) {
      const text = await c.req.text();
      if (Buffer.byteLength(text, 'utf8') > limit) throw payloadTooLarge(limit);
      return Buffer.from(text);
    }
    // Bound retained allocation even when the transport supplies tiny chunks.
    let bytes = Buffer.allocUnsafe(Math.min(32 * 1024, limit));
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      const previous = total;
      total += value.byteLength;
      if (total > limit) throw payloadTooLarge(limit);
      if (total > bytes.length) {
        const grown = Buffer.allocUnsafe(Math.min(limit, Math.max(total, bytes.length * 2)));
        bytes.copy(grown, 0, 0, previous);
        bytes = grown;
      }
      bytes.set(value, previous);
    }
    return bytes.subarray(0, total);
  };
  try {
    // One race for the whole body: a new race per chunk retains deadline listeners.
    const bytes = await (expired ? Promise.race([read(), expired]) : read());
    completed = true;
    return bytes;
  } finally {
    clearTimeout(timer);
    reader?.releaseLock();
    // Transport cancellation must not delay a 408, 413 or 503 response.
    if (!completed) void stream?.cancel().catch(() => undefined);
  }
}

/**
 * The body as JSON, within the limit. One message for "that was not JSON"
 * across all three surfaces, because it is one mistake.
 */
export async function readJson(
  c: BodyReader,
  limit: number,
  options: { emptyIsAbsent?: boolean } = {},
): Promise<unknown> {
  const bytes = await readBodyBytes(c, limit);
  // A lossy decode can turn a malformed request into a successful write with
  // different data. Check the complete body so multibyte characters may span chunks.
  if (!isUtf8(bytes)) throw badRequest('The JSON request body must be valid UTF-8.');
  const text = bytes.toString('utf8');
  // A write whose whole input is its path (`POST /v1/sinks/{id}/verify`) is
  // sent with no body at all by curl and most clients; that is no body, not
  // malformed JSON. A binding that needs one still refuses `undefined`.
  if (options.emptyIsAbsent === true && text.trim() === '') return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw badRequest('the request body must be JSON', 'Send `Content-Type: application/json`.');
  }
}
