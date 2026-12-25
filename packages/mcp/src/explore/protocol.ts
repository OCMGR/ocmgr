import { z } from 'zod';

export const EXPLORE_LIMITS = Object.freeze({
  wallMs: 10_000,
  memoryBytes: 64 * 1024 * 1024,
  stackBytes: 512 * 1024,
  calls: 50,
  messages: 100,
  inputBytes: 64 * 1024,
  callResultBytes: 256 * 1024,
  returnBytes: 64 * 1024,
  resultBytes: 1024 * 1024,
  checkpointBytes: 64 * 1024,
  logBytes: 8 * 1024,
  logLines: 100,
  depth: 64,
  childMessageBytes: 256 * 1024,
  parentMessageBytes: 2 * 1024 * 1024,
});
export const ExploreInput = z.strictObject({
  continuation: z
    .string()
    .max(96 * 1024)
    .optional()
    .describe(
      'Opaque resume token; pass the identical code again. Expires one hour after the first run.',
    ),
  code: z
    .string()
    .min(1)
    .max(EXPLORE_LIMITS.inputBytes)
    .refine((s) => Buffer.byteLength(s) <= EXPLORE_LIMITS.inputBytes, 'Code exceeds 64KB'),
});
export const ExploreStats = z.object({
  calls: z.number().int().nonnegative(),
  ms: z.number().int().nonnegative(),
  bytesIn: z.number().int().nonnegative(),
  bytesOut: z.number().int().nonnegative(),
  peakCheckpointBytes: z.number().int().nonnegative(),
});
export const emptyStats = () => ({
  calls: 0,
  ms: 0,
  bytesIn: 0,
  bytesOut: 0,
  peakCheckpointBytes: 0,
});
export const ExploreOutput = z.object({
  stats: ExploreStats,
  continuation: z.string().optional(),
  value: z.unknown(),
  logs: z.array(z.string()),
  truncated: z.boolean(),
  logsTruncated: z.boolean(),
  partial: z.literal(true).optional(),
  reason: z.string().optional(),
  error: z.object({ code: z.string(), message: z.string() }).optional(),
});
export type ExploreResult = z.infer<typeof ExploreOutput>;
export const Request = z.strictObject({
  id: z.number().int().min(1).max(EXPLORE_LIMITS.messages),
  op: z.enum(['call', 'search', 'help']),
  name: z.string().max(256),
  args: z.unknown().optional(),
  pick: z.array(z.string().min(1).max(256)).max(100).optional(),
});
export const ActRequest = Request.extend({
  op: z.enum(['call', 'search', 'help', 'gateway', 'gatewaySearch', 'gatewayHelp']),
  server: z.string().min(1).max(256).optional(),
});
export type ExploreRequest = z.infer<typeof ActRequest>;
/** Internal control signal; only the parent can stop a run this way. */
export class SandboxStop extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}
export function failure(code: string, message: string): ExploreResult {
  return {
    stats: emptyStats(),
    value: null,
    logs: [],
    truncated: false,
    logsTruncated: false,
    error: { code, message },
  };
}
/** Validate checkpoints again in the parent; never trust the adapter's bounds. */
export function checkpointValue(json: string): unknown {
  if (Buffer.byteLength(json) > EXPLORE_LIMITS.checkpointBytes)
    throw new Error('Checkpoint exceeds 64KB');
  const value: unknown = JSON.parse(json);
  const visit = (node: unknown, depth: number): void => {
    if (node === null || typeof node !== 'object') return;
    if (depth >= EXPLORE_LIMITS.depth) throw new Error('Checkpoint nesting exceeds 64');
    for (const child of Object.values(node)) visit(child, depth + 1);
  };
  visit(value, 0);
  return value;
}
/** A truncated value is a JSON text preview, never silently a partial object. */
export function boundedValue(json: string, cap: number): { value: unknown; truncated: boolean } {
  if (Buffer.byteLength(json) <= cap) return { value: JSON.parse(json), truncated: false };
  let low = 0;
  let high = Math.min(json.length, cap);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    // A lone high surrogate escapes to six bytes, more than the complete
    // four-byte character. Measure only at code point boundaries.
    const end = (json.codePointAt(mid - 1) ?? 0) > 0xffff ? mid + 1 : mid;
    if (Buffer.byteLength(JSON.stringify(json.slice(0, end))) <= cap) low = end;
    else high = mid - 1;
  }
  return { value: json.slice(0, low), truncated: true };
}
