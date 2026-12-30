/** Fixed errors and bounded bodies: vendor prose and credentials never become diagnostics. */
import { policyFetch, readJsonBounded } from '@ocmgr/egress';
import type { AnalyticsContext } from './analytics.js';
import { type SendPart, sendAdmitted } from './analytics-admission.js';
import type { SinkOutcome } from './sinks.js';
export const record = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
export const basic = (key: string) => `Basic ${Buffer.from(`${key}:`).toString('base64')}`;
export type AnalyticsResponse = { status: number; data: unknown; wait: number };
export function analyticsRetrySeconds(headers: Headers, now: number): number {
  const retry = headers.get('Retry-After');
  const reset = Number(headers.get('X-RateLimit-Reset'));
  const retrySeconds =
    retry === null
      ? 0
      : Number.isFinite(Number(retry))
        ? Number(retry)
        : (Date.parse(retry) - now) / 1000;
  // Check each rounded deadline before combining them: one malformed header
  // must not hide a valid cooldown supplied by the other.
  return Math.max(
    0,
    ...[retrySeconds, reset - now / 1000]
      .map(Math.ceil)
      .filter((seconds) => Number.isFinite(new Date(now + seconds * 1000).getTime())),
  );
}
export async function analyticsRequest(
  ctx: AnalyticsContext,
  url: string,
  authorization: string | undefined,
  body?: unknown,
): Promise<AnalyticsResponse> {
  try {
    const response = await (ctx.fetch ?? policyFetch)(url, {
      method: body === undefined ? 'GET' : 'POST',
      redirect: 'error',
      signal: ctx.signal
        ? AbortSignal.any([ctx.signal, AbortSignal.timeout(30_000)])
        : AbortSignal.timeout(30_000),
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...(authorization ? { Authorization: authorization } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const now = (ctx.now?.() ?? new Date()).getTime();
    const wait = analyticsRetrySeconds(response.headers, now);
    let data: unknown;
    try {
      data = await readJsonBounded(response, { maxBytes: 2 * 1024 * 1024, timeoutMs: 30_000 });
    } catch {
      data = undefined;
    }
    return { status: response.status, data, wait };
  } catch {
    return { status: 503, data: undefined, wait: 0 };
  }
}
export function analyticsFailure(
  vendor: string,
  result: AnalyticsResponse,
  ctx?: AnalyticsContext,
): SinkOutcome {
  const { status } = result;
  if (status === 401 || status === 403)
    return {
      status: 'retry',
      paced: true,
      credentialRefused: true,
      seconds: 3600,
      reason: `${vendor} credentials were refused. Repair the connection and run sink verify.`,
    };
  if (status === 429 || status >= 500)
    return {
      status: 'retry',
      seconds: Math.max(
        result.wait,
        vendor === 'Mixpanel'
          ? Math.min(60, 2 ** Math.min(6, ctx?.attempt ?? 1)) + 1 + Math.floor(Math.random() * 5)
          : 60,
      ),
      reason: `${vendor} ${status}: retry later`,
      ...(vendor === 'Mixpanel' ? { retryAfterExact: true as const } : {}),
      ...(status === 429 ? { paced: true as const, analyticsThrottle: 'project' as const } : {}),
    };
  return { status: 'skipped', code: status, reason: `${vendor} request refused (${status})` };
}
export const invalid = (
  vendor: string,
  localIssue?: 'size' | 'validation',
  reason = `${vendor} record failed local validation`,
): SinkOutcome => ({
  // A per-record refusal can arrive in an HTTP 200 batch. Its synthetic
  // code below is not the HTTP status.
  ...(localIssue ? { localIssue } : { issue: 'unconfirmed_record' as const }),
  status: 'skipped',
  code: 400,
  reason,
});
export const ok = (id?: string): SinkOutcome => ({
  status: 'ok',
  ...(id === undefined ? {} : { farId: id }),
  response: {},
});
export type WireItem = {
  id: string;
  body: Record<string, unknown>;
  valid?: boolean;
  /** Fixed local diagnosis for an invalid item. Never included in the request. */
  validationReason?: string;
};
interface AnalyticsRequest {
  ctx: AnalyticsContext;
  vendor: string;
  items: readonly WireItem[];
  maxItems: number;
  maxBytes: number;
  itemBytes: number;
  body(items: readonly WireItem[]): unknown;
  send(body: unknown): Promise<AnalyticsResponse>;
  results?(response: AnalyticsResponse, items: readonly WireItem[]): SinkOutcome[];
}

/** Split before sending, then on 413. Preserve result positions and hold unsent
 * chunks on quota/auth errors. No successful subset is replayed by this helper. */
export function sendAnalyticsItems(input: AnalyticsRequest): Promise<SinkOutcome[]> {
  return sendAdmitted(input.ctx, input.items, (items, resend) => sendItems(input, items, resend));
}

async function sendItems(
  input: AnalyticsRequest,
  items: readonly WireItem[],
  resend: SendPart<WireItem>,
): Promise<SinkOutcome[]> {
  const { vendor } = input;
  const bad = items.map(
    (i) => i.valid === false || Buffer.byteLength(JSON.stringify(i.body)) >= input.itemBytes,
  );
  if (bad.some(Boolean)) {
    const good = await resend(items.filter((_, i) => !bad[i]));
    let next = 0;
    return items.map((item, i) =>
      bad[i]
        ? invalid(vendor, item.valid === false ? 'validation' : 'size', item.validationReason)
        : (good[next++] as SinkOutcome),
    );
  }
  const body = input.body(items);
  const split = async () => {
    if (items.length === 1) return [invalid(vendor, 'size')];
    const mid = Math.min(input.maxItems, Math.ceil(items.length / 2));
    const first = await resend(items.slice(0, mid));
    const hold = first.find(
      (o) => o.status === 'retry' && (o.analyticsThrottle || o.credentialRefused),
    );
    return [
      ...first,
      ...(hold ? items.slice(mid).map(() => hold) : await resend(items.slice(mid))),
    ];
  };
  if (items.length > input.maxItems || Buffer.byteLength(JSON.stringify(body)) >= input.maxBytes)
    return split();
  const response = await input.send(body);
  if (response.status === 413 && items.length > 1) return split();
  if (input.results) return input.results(response, items);
  return items.map((i) =>
    response.status >= 200 && response.status < 300
      ? ok(i.id)
      : analyticsFailure(vendor, response, input.ctx),
  );
}
