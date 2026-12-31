import { z } from 'zod';
/** Only reviewed enums may cross the error boundary; arbitrary strings can be secrets. */
export const VendorErrorCode = z.enum([
  'VALIDATION_ERROR',
  'CONFLICT',
  'RATE_LIMITS',
  'OBJECT_NOT_FOUND',
  'INVALID_AUTHENTICATION',
  'MISSING_SCOPES',
  'DUPLICATES_DETECTED',
  'INVALID_FIELD',
  'INVALID_FIELD_FOR_INSERT_UPDATE',
  'REQUIRED_FIELD_MISSING',
  'FIELD_CUSTOM_VALIDATION_EXCEPTION',
  'INVALID_TYPE_ON_FIELD_IN_RECORD',
  'DUPLICATE_VALUE',
  'STRING_TOO_LONG',
  'INSUFFICIENT_ACCESS_OR_READONLY',
  // Google's `error.errors[].reason` for a video whose comments are off: the
  // YouTube fan-out reads it as an empty page, not as a failed walk.
  'commentsDisabled',
  'commentNotFound',
  'quotaExceeded',
  'dailyLimitExceeded',
  'forbidden',
  'insufficientPermissions',
  'videoNotFound',
  'playlistNotFound',
  'invalidParameter',
  'processingFailure',
]);
export function safeVendorCodes(body: unknown): z.infer<typeof VendorErrorCode>[] {
  const codes = new Set<z.infer<typeof VendorErrorCode>>();
  const seen = new Set<object>();
  const pending: unknown[] = [body];
  while (pending.length) {
    const item = pending.pop();
    if (item === null || typeof item !== 'object' || seen.has(item)) continue;
    seen.add(item);
    if (Array.isArray(item)) {
      for (let i = item.length - 1; i >= 0; i--) pending.push(item[i]);
      continue;
    }
    const value = item as Record<string, unknown>;
    for (const code of [value.errorCode, value.code, value.category, value.reason]) {
      const parsed = VendorErrorCode.safeParse(code);
      if (parsed.success) codes.add(parsed.data);
    }
    // Only provider envelope paths, never arbitrary record fields or prose.
    for (const key of ['errors', 'results', 'body', 'error']) pending.push(value[key]);
  }
  return [...codes];
}
export const PieceInvocation = z.strictObject({
  kind: z.enum([
    'describe',
    'verify',
    'action',
    'trigger-poll',
    'trigger-enable',
    'trigger-disable',
    'trigger-run',
  ]),
  name: z.string().max(128).optional(),
  auth: z.unknown().optional(),
  authType: z.enum(['OAUTH2', 'SECRET_TEXT', 'CUSTOM_AUTH', 'BASIC_AUTH']).optional(),
  propsValue: z.record(z.string(), z.unknown()).default({}),
  store: z.record(z.string().max(512), z.unknown()).default({}),
  webhookUrl: z.string().max(4096).optional(),
  payload: z.unknown().optional(),
});
export type PieceInvocation = z.infer<typeof PieceInvocation>;
export const PieceFailure = z.enum([
  'invalid',
  'failed',
  'rate_limit',
  'capacity',
  'http',
  'timeout',
  'too_large',
  'sandbox',
  'unavailable',
]);

/** Closed Snowflake diagnostics; no response text, SQL, identifiers or credentials. */
export const SnowflakeDiagnostic = z.strictObject({
  stage: z.enum(['prepare', 'submit', 'response', 'decode', 'poll_wait', 'poll']),
  operation: z.enum(['submit', 'poll']).optional(),
  failure: PieceFailure.optional(),
  httpStatus: z.number().int().min(100).max(599).optional(),
  providerCode: z
    .string()
    .regex(/^\d{1,6}$/)
    .optional(),
  sqlState: z
    .string()
    .regex(/^[A-Z0-9]{5}$/)
    .optional(),
  handlePresent: z.boolean().optional(),
  handleValid: z.boolean().optional(),
  recoveryBlocked: z.literal('legacy_request_identity').optional(),
});
export type SnowflakeDiagnostic = z.infer<typeof SnowflakeDiagnostic>;
export function safeSnowflakeDiagnostic(value: unknown): SnowflakeDiagnostic | undefined {
  const parsed = SnowflakeDiagnostic.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

export const PieceOutcome = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    result: z.unknown(),
    store: z.record(z.string(), z.unknown()),
  }),
  z.strictObject({
    ok: z.literal(false),
    error: PieceFailure,
    snowflake: SnowflakeDiagnostic.optional(),
    vendorCodes: z.array(VendorErrorCode).max(16).optional(),
    httpStatus: z.number().int().min(400).max(599).optional(),
    retryAfterSeconds: z.number().int().positive().optional(),
    /** With `failed`: the connection to the vendor could not be made, or broke. */
    unreachable: z.literal(true).optional(),
    /**
     * The tail of the child's stderr, attached by the host on a failure so an
     * install-time check can say *why* a piece did not load — never the
     * piece's own output on success, which stays a discarded log.
     */
    detail: z.string().max(4096).optional(),
  }),
]);
export type PieceOutcome = z.infer<typeof PieceOutcome>;
export const PIECE_MAX_BYTES = 16 * 1024 * 1024;
/**
 * The outcome frame's own file descriptor.
 *
 * stdout is a shared channel: a dependency printing a progress bar or a
 * deprecation notice straight to fd 1 would corrupt a JSON frame there.
 * The frame gets a separate pipe, and the host discards stdout like stderr.
 */
export const PIECE_RESULT_FD = 3;

/** Metrics-only side channel: no provider, URL, resource, or payload fields. */
export const PIECE_METRICS_FD = 4;
export const PIECE_METRICS_MAX_BYTES = 64 * 1024;
export const PieceEgressMetric = z.strictObject({
  seconds: z.number().finite().min(0).max(86_400),
  outcome: z.enum(['ok', 'http_4xx', 'http_5xx', 'timeout', 'error']),
});
