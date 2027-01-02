/** Reviewed Amplitude transport. Fixed regional origins and DNS-pinned egress;
 * no SDK ever receives a credential. Provider prose never crosses this boundary. */

import { policyFetch, readJsonBounded } from '@ocmgr/egress';
import { z } from 'zod';
import { type AnalyticsAdmission, type SendPart, sendAdmitted } from './analytics-admission.js';
import { analyticsRetrySeconds } from './analytics-http.js';
import { scheduleBatchFlush } from './batch-window.js';
import type { SinkOutcome } from './sinks.js';

export const AmplitudeConnectionConfig = z.strictObject({
  connector: z.literal('amplitude').optional(),
  region: z.enum(['us', 'eu']).default('us'),
});
export type AmplitudeEvent = {
  user_id: string;
  event_type: string;
  time: number;
  insert_id: string;
  event_properties?: Record<string, unknown>;
  groups?: Record<string, string | string[]>;
};
export type AmplitudeContext = AnalyticsAdmission & {
  now?: () => Date;
  region: 'us' | 'eu';
  apiKey: string;
  secretKey?: string;
  fetch?: typeof fetch;
  signal?: AbortSignal;
};
export const AmplitudeDeletionReceipt = z.object({
  state: z.literal('requested'),
  day: z.string().optional(),
  days: z.array(z.string()).optional(),
  userIds: z.array(z.string()),
  vendorStatus: z.enum(['staging', 'submitted', 'done', 'unknown']),
});
export type AmplitudeDeletion = z.infer<typeof AmplitudeDeletionReceipt>;

export const AMPLITUDE_CREDENTIAL_ERROR =
  'Amplitude credentials were refused. Replace the project keys or fix access on the connection, then run sink verify.';
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const job = z.object({
  day,
  status: z
    .string()
    .transform((s) => s.toLowerCase())
    .pipe(z.enum(['staging', 'submitted', 'done'])),
});
function receiptStatus(
  statuses: AmplitudeDeletion['vendorStatus'][],
): AmplitudeDeletion['vendorStatus'] {
  if (!statuses.length || statuses.includes('unknown')) return 'unknown';
  if (statuses.includes('staging')) return 'staging';
  if (statuses.includes('submitted')) return 'submitted';
  return 'done';
}
const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const host = (ctx: AmplitudeContext, privacy: boolean) =>
  privacy
    ? ctx.region === 'eu'
      ? 'https://analytics.eu.amplitude.com'
      : 'https://amplitude.com'
    : ctx.region === 'eu'
      ? 'https://api.eu.amplitude.com'
      : 'https://api2.amplitude.com';

export function amplitudeUserId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 5 &&
    value.length <= 1024 &&
    !new Set([
      'anonymous',
      'null',
      'undefined',
      'none',
      'nil',
      'unknown',
      'not set',
      'na',
      'n/a',
      'true',
      'false',
      '[object object]',
    ]).has(value.toLowerCase())
  );
}

async function request(
  ctx: AmplitudeContext,
  path: string,
  body?: string,
  form = false,
  privacy = false,
) {
  if (!ctx.apiKey || (privacy && !ctx.secretKey)) return { status: 401, body: {}, wait: 0 };
  try {
    const response = await (ctx.fetch ?? policyFetch)(`${host(ctx, privacy)}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      redirect: 'error',
      signal: ctx.signal
        ? AbortSignal.any([ctx.signal, AbortSignal.timeout(30_000)])
        : AbortSignal.timeout(30_000),
      headers: {
        'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json',
        ...(privacy
          ? {
              Authorization: `Basic ${Buffer.from(`${ctx.apiKey}:${ctx.secretKey}`).toString('base64')}`,
            }
          : {}),
      },
      ...(body === undefined ? {} : { body }),
    });
    // Once HTTP 200 arrived, even an empty/malformed privacy receipt is an
    // accepted request. Do not turn response parsing into another deletion POST.
    let responseBody: unknown;
    try {
      responseBody = await readJsonBounded(response, {
        maxBytes: 2 * 1024 * 1024,
        timeoutMs: 30_000,
      });
    } catch {
      responseBody = undefined;
    }
    const wait =
      response.status === 429 || response.status >= 500
        ? analyticsRetrySeconds(response.headers, ctx.now?.().getTime() ?? Date.now())
        : 0;
    return { status: response.status, body: responseBody, wait };
  } catch {
    return { status: 503, body: {}, wait: 0 };
  }
}
function failure(
  status: number,
  seconds = 60,
  amplitudeThrottle: 'user' | 'project' = 'project',
): SinkOutcome {
  if (status === 401 || status === 403)
    return {
      status: 'retry',
      paced: true,
      credentialRefused: true,
      seconds: 3600,
      reason: AMPLITUDE_CREDENTIAL_ERROR,
    };
  return status === 429 || status >= 500
    ? {
        status: 'retry',
        reason: `Amplitude ${status}: retry later`,
        seconds,
        ...(status === 429 ? { paced: true as const, amplitudeThrottle } : {}),
      }
    : { status: 'skipped', code: status, reason: `Amplitude request refused (${status})` };
}

/** A 429 on an earlier chunk also holds unsent chunks, without spending their
 * attempt allowance or continuing to hammer the throttled project/user. */
async function splitRequest<T>(
  items: readonly T[],
  mid: number,
  send: SendPart<T>,
): Promise<SinkOutcome[]> {
  const first = await send(items.slice(0, mid));
  const held = first.find(
    (outcome) =>
      outcome.status === 'retry' && (outcome.amplitudeThrottle || outcome.credentialRefused),
  );
  const rest = held ? items.slice(mid).map(() => held) : await send(items.slice(mid));
  return [...first, ...rest];
}

/** One result per input, in input order, including recursively split requests. */
export async function amplitudeTrack(
  ctx: AmplitudeContext,
  events: readonly AmplitudeEvent[],
  batch = false,
): Promise<SinkOutcome[]> {
  return sendAdmitted(ctx, events, (part, resend) => sendEvents(ctx, part, batch, resend));
}

async function sendEvents(
  ctx: AmplitudeContext,
  events: readonly AmplitudeEvent[],
  batch: boolean,
  resend: SendPart<AmplitudeEvent>,
): Promise<SinkOutcome[]> {
  const body = JSON.stringify({ api_key: ctx.apiKey, events });
  const maxBytes = batch ? 20_000_000 : 1_000_000;
  if (events.length > 2000 || Buffer.byteLength(body) >= maxBytes) {
    if (events.length === 1) return [failure(413)];
    const mid = Math.min(2000, Math.ceil(events.length / 2));
    return splitRequest(events, mid, resend);
  }
  const result = await request(ctx, batch ? '/batch' : '/2/httpapi', body);
  if (result.status === 413 && events.length > 1) {
    const mid = Math.ceil(events.length / 2);
    return splitRequest(events, mid, resend);
  }
  if (result.status === 200)
    return events.map((event) => ({ status: 'ok', farId: event.user_id, response: {} }));
  const data = record(result.body);
  if (result.status === 400) {
    const invalid = new Set<number>();
    // Field names and provider error strings are untrusted. Only bounded event
    // indices are used; neither field values nor provider prose become reasons.
    const indices = (value: unknown) => {
      if (Array.isArray(value))
        for (const n of value)
          if (Number.isInteger(n) && n >= 0 && n < events.length) invalid.add(n);
    };
    for (const key of ['events_with_invalid_fields', 'events_with_missing_fields'])
      for (const values of Object.values(record(data[key]))) indices(values);
    indices(data.silenced_events);
    if (invalid.size) {
      const good = events.filter((_, index) => !invalid.has(index));
      // A rejected request is not an ingestion receipt. Resend only the valid
      // subset with the same insert_ids; ambiguous acceptances deduplicate.
      // One that is then held back says that nothing was sent, which is not sure.
      const remaining = (await resend(good)).map((outcome) =>
        outcome.status === 'retry' ? { ...outcome, mayHaveWritten: true as const } : outcome,
      );
      let next = 0;
      return events.map((_, index) =>
        invalid.has(index)
          ? {
              status: 'skipped',
              code: 400,
              reason: 'Amplitude 400: event fields are invalid, missing or silenced',
            }
          : (remaining[next++] as SinkOutcome),
      );
    }
  }
  const daily =
    Array.isArray(data.exceeded_daily_quota_users) && data.exceeded_daily_quota_users.length > 0;
  const perUser =
    (Array.isArray(data.throttled_users) && data.throttled_users.length > 0) ||
    Object.keys(record(data.throttled_users)).length > 0;
  const seconds = Math.max(result.wait, daily ? 86400 : batch ? 15 : perUser ? 30 : 60);
  return events.map(() => failure(result.status, seconds, daily || perUser ? 'user' : 'project'));
}

/** Identify has no documented chunk limit: use 100 and a conservative 1 MB. */
export async function amplitudeIdentify(
  ctx: AmplitudeContext,
  items: readonly Record<string, unknown>[],
  groups = false,
): Promise<SinkOutcome[]> {
  return sendAdmitted(ctx, items, (part, resend) => sendProfiles(ctx, part, groups, resend));
}

async function sendProfiles(
  ctx: AmplitudeContext,
  items: readonly Record<string, unknown>[],
  groups: boolean,
  resend: SendPart<Record<string, unknown>>,
): Promise<SinkOutcome[]> {
  const body = new URLSearchParams({
    api_key: ctx.apiKey,
    identification: JSON.stringify(items),
  }).toString();
  if (items.length > (groups ? 1024 : 100) || Buffer.byteLength(body) >= 1_000_000) {
    if (items.length === 1)
      return [
        {
          status: 'skipped',
          code: 413,
          localIssue: 'size',
          reason: 'Amplitude request refused (413)',
        },
      ];
    const mid = Math.ceil(items.length / 2);
    return splitRequest(items, mid, resend);
  }
  const result = await request(ctx, groups ? '/groupidentify' : '/identify', body, true);
  if (result.status === 413 && items.length > 1)
    return splitRequest(items, Math.ceil(items.length / 2), resend);
  return items.map((item) =>
    result.status === 200
      ? { status: 'ok', farId: String(groups ? item.group_value : item.user_id), response: {} }
      : failure(result.status, Math.max(result.wait, 30), groups ? 'project' : 'user'),
  );
}

/** One privacy POST per invocation. The engine commits a partial receipt and
 * schedules the next chunk against its persisted one-request/second budget. */
export async function amplitudeDelete(
  ctx: AmplitudeContext,
  userIds: readonly string[],
  previous?: AmplitudeDeletion,
): Promise<SinkOutcome> {
  const accepted = new Set(previous?.userIds ?? []);
  const remaining = [...new Set(userIds)].filter((id) => !accepted.has(id));
  if (!remaining.length)
    return previous
      ? { status: 'ok', response: previous }
      : {
          status: 'skipped',
          code: 400,
          nothingToErase: true,
          reason: 'No analytics IDs to erase',
        };
  const chunk = remaining.slice(0, 100);
  const result = await request(
    ctx,
    '/api/2/deletions/users',
    // The v1 privacy endpoint rejects the JSON boolean with HTTP 400.
    JSON.stringify({ user_ids: chunk, requester: 'ocmgr', ignore_invalid_id: 'true' }),
    false,
    true,
  );
  if (result.status === 400)
    return {
      status: 'skipped',
      code: 400,
      reason: 'Amplitude refused the project-scoped deletion request (400)',
    };
  if (result.status !== 200) return failure(result.status, Math.max(result.wait, 1));
  const jobs = Array.isArray(result.body) ? result.body : [result.body];
  const parsed = jobs.map((item) => job.safeParse(item));
  const days = [
    ...new Set([
      ...(previous?.days ?? (previous?.day ? [previous.day] : [])),
      ...jobs.flatMap((item) => {
        const parsedDay = day.safeParse(record(item).day);
        return parsedDay.success ? [parsedDay.data] : [];
      }),
    ]),
  ].sort();
  const deletion: AmplitudeDeletion = {
    state: 'requested',
    ...(days[0] ? { day: days[0] } : {}),
    days,
    userIds: [...accepted, ...chunk],
    vendorStatus: receiptStatus([
      ...(previous ? [previous.vendorStatus] : []),
      ...(parsed.length
        ? parsed.map((j) => (j.success ? j.data.status : ('unknown' as const)))
        : ['unknown' as const]),
    ]),
  };
  // A successful but unfamiliar receipt is still accepted, with unknown status.
  // Never invent a day, job ID, or completion claim, and never POST it again.
  return remaining.length > chunk.length
    ? {
        status: 'retry',
        paced: true,
        seconds: 1,
        reason: 'Amplitude deletion chunk accepted; remaining user IDs are pending',
        deletionReceipt: deletion,
      }
    : { status: 'ok', response: deletion };
}

export async function amplitudeDeletionStatus(
  ctx: AmplitudeContext,
  start: string,
  end: string,
): Promise<SinkOutcome> {
  if (
    !day.safeParse(start).success ||
    !day.safeParse(end).success ||
    end < start ||
    Date.parse(end) - Date.parse(start) > 183 * 86400000
  )
    return failure(400);
  const result = await request(
    ctx,
    `/api/2/deletions/users?start_day=${start}&end_day=${end}`,
    undefined,
    false,
    true,
  );
  if (result.status !== 200) return failure(result.status, Math.max(result.wait, 1));
  const parsed = z.array(job).safeParse(result.body);
  return parsed.success
    ? { status: 'ok', response: parsed.data }
    : { status: 'retry', reason: 'Amplitude deletion status was not recognised', seconds: 60 };
}

export type AmplitudeWrite =
  | { kind: 'event'; value: AmplitudeEvent; batch: boolean }
  | { kind: 'identify' | 'group'; value: Record<string, unknown> };
export type AmplitudeDispatch = (
  ctx: AmplitudeContext,
  write: AmplitudeWrite,
) => Promise<SinkOutcome>;
/** A page-local batcher. Each waiting delivery keeps its own DB lease and
 * records its own outcome. No credentials or queued values survive the page. */
export function createAmplitudeBatcher(): AmplitudeDispatch {
  let waiting: {
    ctx: AmplitudeContext;
    write: AmplitudeWrite;
    resolve: (outcome: SinkOutcome) => void;
  }[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = async () => {
    timer = undefined;
    const rows = waiting;
    waiting = [];
    const first = rows[0];
    if (!first) return;
    // This instance belongs to one backfill page, hence one connection and op.
    // Still partition on the credential snapshot: a rotation between claims
    // cannot hand another call's credential to an earlier snapshot.
    while (rows.length) {
      const head = rows.shift();
      if (!head) break;
      const group = [head];
      for (let i = 0; i < rows.length; ) {
        const row = rows[i];
        if (!row) break;
        if (
          row.ctx.apiKey === head.ctx.apiKey &&
          row.ctx.region === head.ctx.region &&
          row.ctx.admissionDeadline === head.ctx.admissionDeadline &&
          row.write.kind === head.write.kind
        ) {
          group.push(row);
          rows.splice(i, 1);
        } else i++;
      }
      try {
        const outcomes =
          head.write.kind === 'event'
            ? await amplitudeTrack(
                head.ctx,
                group.map((row) => (row.write as Extract<AmplitudeWrite, { kind: 'event' }>).value),
                true,
              )
            : await amplitudeIdentify(
                head.ctx,
                group.map((row) => row.write.value as Record<string, unknown>),
                head.write.kind === 'group',
              );
        group.forEach((row, i) => {
          row.resolve(outcomes[i] ?? failure(503));
        });
      } catch {
        group.forEach((row) => {
          row.resolve(failure(503));
        });
      }
    }
  };
  return (ctx, write) =>
    new Promise((resolve) => {
      waiting.push({ ctx, write, resolve });
      if (timer === undefined) timer = scheduleBatchFlush(flush, 'amplitude.batch');
    });
}
