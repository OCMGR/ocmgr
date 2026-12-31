import { HELD_ERASURE_PREFIXES, textPrefix } from '@ocmgr/core';
import { z } from 'zod';
import type {
  AnalyticsAdapter,
  AnalyticsContext,
  AnalyticsDeletion,
  AnalyticsEvent,
  AnalyticsGroup,
  AnalyticsIdentify,
} from './analytics.js';
import {
  type AnalyticsResponse,
  analyticsFailure,
  analyticsRequest,
  basic,
  invalid,
  ok,
  record,
  sendAnalyticsItems,
  type WireItem,
} from './analytics-http.js';
import type { SinkOutcome } from './sinks.js';

export const SegmentConnectionConfig = z.strictObject({
  connector: z.literal('segment').optional(),
  region: z.enum(['us', 'eu']).default('us'),
  regulationType: z.enum(['DELETE_ONLY', 'DELETE_INTERNAL']).default('DELETE_ONLY'),
});
export const MixpanelConnectionConfig = z.strictObject({
  connector: z.literal('mixpanel').optional(),
  region: z.enum(['us', 'eu', 'in']).default('us'),
});
const origin = z
  .string()
  .url()
  .refine((v) => {
    const u = new URL(v);
    return (
      u.protocol === 'https:' &&
      u.pathname === '/' &&
      !u.search &&
      !u.hash &&
      !u.username &&
      !u.password
    );
  }, 'Use an HTTPS origin without a path, query or credentials');
export const PostHogConnectionConfig = z
  .strictObject({
    connector: z.literal('posthog-analytics').optional(),
    region: z.enum(['us', 'eu', 'custom']).default('us'),
    host: origin.optional(),
    projectId: z.string().regex(/^\d+$/),
  })
  .superRefine((c, ctx) => {
    if (c.region === 'custom' && !c.host)
      ctx.addIssue({ code: 'custom', message: 'Custom region requires host', path: ['host'] });
    if (c.region !== 'custom' && c.host)
      ctx.addIssue({ code: 'custom', message: 'Host requires custom region', path: ['host'] });
  });
const present = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const segmentHost = (ctx: AnalyticsContext, privacy = false) =>
  privacy
    ? ctx.config.region === 'eu'
      ? 'https://eu1.api.segmentapis.com'
      : 'https://api.segmentapis.com'
    : ctx.config.region === 'eu'
      ? 'https://events.eu1.segmentapis.com/v1'
      : 'https://api.segment.io/v1';
const mixpanelHost = (ctx: AnalyticsContext, privacy = false) =>
  privacy
    ? ctx.config.region === 'eu'
      ? 'https://eu.mixpanel.com/api/app'
      : ctx.config.region === 'in'
        ? 'https://in.mixpanel.com/api/app'
        : 'https://mixpanel.com/api/app'
    : ctx.config.region === 'eu'
      ? 'https://api-eu.mixpanel.com'
      : ctx.config.region === 'in'
        ? 'https://api-in.mixpanel.com'
        : 'https://api.mixpanel.com';
const posthogHost = (ctx: AnalyticsContext, privacy = false) => {
  const config = PostHogConnectionConfig.parse(ctx.config);
  return config.region === 'custom'
    ? new URL(config.host as string).origin
    : `https://${config.region === 'eu' ? 'eu' : 'us'}${privacy ? '' : '.i'}.posthog.com`;
};
const requiredRequest = (
  ctx: AnalyticsContext,
  _vendor: string,
  key: string,
  url: string,
  auth: string | undefined,
  body?: unknown,
) =>
  ctx.credentials[key]
    ? analyticsRequest(ctx, url, auth, body)
    : Promise.resolve({ status: 401, data: {}, wait: 0 } satisfies AnalyticsResponse);
const bearer = (ctx: AnalyticsContext, key: string) => `Bearer ${ctx.credentials[key] ?? ''}`;
const timestamp = (time: number) =>
  Number.isFinite(time) && Math.abs(time) <= 8.64e15 ? new Date(time).toISOString() : '';
const groupKeys = (groups: AnalyticsEvent['groups']) =>
  Object.fromEntries(
    Object.entries(groups ?? {}).map(([k, v]) => [k, Array.isArray(v) ? v[0] : v]),
  );
/** Segment's source spec asks every call to name the tool that sent it. */
const segmentIntegration = { name: 'datum', version: '1.0.0' };
const segmentItems = (ctx: AnalyticsContext, items: WireItem[]) =>
  sendAnalyticsItems({
    ctx,
    vendor: 'Segment',
    items: items.map((i) => ({
      ...i,
      body: {
        ...i.body,
        context: { ...record(i.body.context), integration: segmentIntegration },
      },
    })),
    maxItems: 2500,
    maxBytes: 500_000,
    itemBytes: 32_000,
    body: (rows) => ({ batch: rows.map((r) => r.body) }),
    send: (body) =>
      requiredRequest(
        ctx,
        'Segment',
        'writeKey',
        `${segmentHost(ctx)}/batch`,
        basic(ctx.credentials.writeKey ?? ''),
        body,
      ),
  });
const segmentTrack = (ctx: AnalyticsContext, events: readonly AnalyticsEvent[]) =>
  segmentItems(
    ctx,
    events.map((e) => ({
      id: e.userId,
      valid:
        present(e.userId) && present(e.name) && e.insertId.length < 100 && timestamp(e.time) !== '',
      body: {
        type: 'track',
        userId: e.userId,
        event: e.name,
        properties: e.properties ?? {},
        timestamp: timestamp(e.time),
        messageId: e.insertId,
        context: { ...(e.groups ? { groupId: Object.values(groupKeys(e.groups))[0] } : {}) },
      },
    })),
  );
const segmentIdentify = (ctx: AnalyticsContext, items: readonly AnalyticsIdentify[]) =>
  segmentItems(
    ctx,
    items.map((i) => ({
      id: i.userId,
      valid: present(i.userId),
      body: {
        type: 'identify',
        ...(i.insertId ? { messageId: i.insertId } : {}),
        ...(i.time !== undefined ? { timestamp: timestamp(i.time) } : {}),
        userId: i.userId,
        traits: { ...i.set, ...Object.fromEntries((i.unset ?? []).map((k) => [k, null])) },
      },
    })),
  );
const segmentGroup = (ctx: AnalyticsContext, items: readonly AnalyticsGroup[]) =>
  segmentItems(
    ctx,
    items.map((i) => ({
      id: i.key,
      valid: present(i.key),
      body: {
        type: 'group',
        ...(i.insertId ? { messageId: i.insertId } : {}),
        ...(i.time !== undefined ? { timestamp: timestamp(i.time) } : {}),
        userId: i.userId ?? 'ocmgr_group_setup',
        groupId: i.key,
        traits: { ...i.set, ...Object.fromEntries((i.unset ?? []).map((k) => [k, null])) },
      },
    })),
  );
const forbiddenMixpanel = new Set([
  'anon',
  'anonymous',
  'null',
  'none',
  'undefined',
  'unknown',
  '0',
  '-1',
  'true',
  'false',
  '[]',
  '{}',
  'n/a',
  'na',
  'nil',
  '<nil>',
  '00000000-0000-0000-0000-000000000000',
]);
const mixpanelUser = (v: unknown): v is string =>
  present(v) && !forbiddenMixpanel.has(v.toLowerCase());
const truncate = (v: unknown): unknown =>
  typeof v === 'string'
    ? textPrefix(v, 255)
    : Array.isArray(v)
      ? v.map(truncate)
      : v && typeof v === 'object'
        ? Object.fromEntries(Object.entries(v).map(([k, value]) => [k, truncate(value)]))
        : v;
/** strict import 400 has already ingested its valid rows. Never resend them. */
function mixpanelResults(
  ctx: AnalyticsContext,
  r: AnalyticsResponse,
  items: readonly WireItem[],
  profiles = false,
): SinkOutcome[] {
  const data = record(r.data);
  const failures = Array.isArray(data.failed_records)
    ? data.failed_records
    : Array.isArray(data.errors)
      ? data.errors
      : [];
  const invalidIndices = new Set(
    failures.flatMap((f) => {
      const index = record(f).index;
      return Number.isInteger(index) && Number(index) >= 0 && Number(index) < items.length
        ? [Number(index)]
        : [];
    }),
  );
  if ((r.status === 400 || r.status === 200) && invalidIndices.size)
    return items.map((item, index) =>
      invalidIndices.has(index) ? invalid('Mixpanel') : ok(item.id),
    );
  if (r.status === 200) {
    if (
      profiles &&
      (r.data === 1 || data.status === 1 || data.status === 'OK' || data.status === 'ok') &&
      !data.error &&
      !failures.length
    )
      return items.map((i) => ok(i.id));
    if (
      !profiles &&
      data.code === 200 &&
      data.status === 'OK' &&
      data.num_records_imported === items.length
    )
      return items.map((i) => ok(i.id));
    return items.map(() => invalid('Mixpanel'));
  }
  return items.map(() => analyticsFailure('Mixpanel', r, ctx));
}
// Mixpanel puts transport fields, event dimensions and group keys in one object.
// It also reads these names itself: an organisation ID in $user_id would join its
// members into one user, and an event that carries $ignore is dropped silently.
const mixpanelFields = new Set([
  'ip',
  'time',
  '$time',
  'distinct_id',
  '$distinct_id',
  '$user_id',
  '$device_id',
  '$insert_id',
  'token',
  '$ignore',
  'bucket',
  '$bucket',
]);
export function mixpanelReservedField(key: string): boolean {
  return mixpanelFields.has(key);
}

const mixpanelTrack = (ctx: AnalyticsContext, events: readonly AnalyticsEvent[]) => {
  const items = events.map((e) => {
    const groups = groupKeys(e.groups);
    // Queued events may use an older format or predate configuration checks.
    const conflict = Object.keys(groups).some(
      (key) => mixpanelReservedField(key) || Object.hasOwn(e.properties ?? {}, key),
    );
    const properties = {
      ...record(truncate(e.properties ?? {})),
      ...groups,
      // /import uses the sender's address unless every event opts out.
      ip: 0,
      time: e.time,
      distinct_id: e.userId,
      $insert_id: e.insertId,
    };
    return {
      id: e.userId,
      ...(conflict
        ? {
            validationReason:
              'Mixpanel group_type conflicts with an event property. Choose a distinct group type or turn off groups.',
          }
        : {}),
      valid:
        !conflict &&
        mixpanelUser(e.userId) &&
        present(e.name) &&
        e.name.length <= 255 &&
        /^[A-Za-z0-9-]{1,36}$/.test(e.insertId) &&
        e.time >= Date.UTC(1971, 0, 1) &&
        e.time <= (ctx.now?.() ?? new Date()).getTime() + 3600_000 &&
        Object.keys(properties).length < 255,
      body: { event: e.name, properties },
    };
  });
  return sendAnalyticsItems({
    ctx,
    vendor: 'Mixpanel',
    items,
    maxItems: 2000,
    maxBytes: 10_000_000,
    itemBytes: 1_000_000,
    body: (rows) => rows.map((r) => r.body),
    send: (body) =>
      requiredRequest(
        ctx,
        'Mixpanel',
        'projectToken',
        `${mixpanelHost(ctx)}/import?strict=1`,
        basic(ctx.credentials.projectToken ?? ''),
        body,
      ),
    results: (r, rows) => mixpanelResults(ctx, r, rows),
  });
};
async function mixpanelProfiles(
  ctx: AnalyticsContext,
  items: readonly AnalyticsIdentify[] | readonly AnalyticsGroup[],
  groups = false,
): Promise<SinkOutcome[]> {
  const writeItemIndices: number[] = [];
  const writes = items.flatMap((i, index) => {
    const identity =
      'userId' in i && !groups
        ? { $distinct_id: i.userId }
        : { $group_key: (i as AnalyticsGroup).type, $group_id: (i as AnalyticsGroup).key };
    const id = groups ? (i as AnalyticsGroup).key : (i as AnalyticsIdentify).userId;
    const base = { $token: ctx.credentials.projectToken, ...identity };
    const valid = groups ? present(id) : mixpanelUser(id);
    writeItemIndices.push(index);
    if (i.unset?.length) writeItemIndices.push(index);
    return [
      {
        id,
        valid,
        body: { ...base, $set: truncate(i.set) },
      },
      ...(i.unset?.length ? [{ id, valid, body: { ...base, $unset: i.unset } }] : []),
    ];
  });
  // A profile set and unset are separate writes under the same lease.
  const deadlines = ctx.admissionDeadlines;
  const outcomes = await sendAnalyticsItems({
    ctx: deadlines
      ? { ...ctx, admissionDeadlines: writeItemIndices.map((i) => deadlines[i] ?? 0) }
      : ctx,
    vendor: 'Mixpanel',
    items: writes,
    maxItems: 2000,
    maxBytes: 10_000_000,
    itemBytes: 1_000_000,
    body: (rows) => rows.map((r) => r.body),
    send: (body) =>
      requiredRequest(
        ctx,
        'Mixpanel',
        'projectToken',
        `${mixpanelHost(ctx)}/${groups ? 'groups' : 'engage'}?strict=1&ip=0`,
        undefined,
        body,
      ),
    results: (r, rows) => mixpanelResults(ctx, r, rows, true),
  });
  // The transport restores original wire positions after filtering and splitting.
  // Collapse those positions to logical items only here: set/unset share an owner.
  const itemOutcomes = items.map((): SinkOutcome[] => []);
  outcomes.forEach((outcome, writeIndex) => {
    itemOutcomes[writeItemIndices[writeIndex] as number]?.push(outcome);
  });
  return itemOutcomes.map((results) => {
    const retry = results.find((o) => o.status === 'retry');
    // A split can write the set and then hold the unset. The held outcome says
    // nothing was sent, which would leave an erasure with no copy to clear.
    if (retry && results.some((o) => o.status === 'ok'))
      return { ...retry, mayHaveWritten: true as const };
    return (
      retry ?? results.find((o) => o.status === 'skipped') ?? results[0] ?? invalid('Mixpanel')
    );
  });
}
const posthogUser = (v: unknown): v is string => present(v) && v.length <= 200;
// PostHog geolocates the sender by default. Apply this to each event's
// properties (outside $set/$group_set) before sizing or splitting a batch.
const posthogProperties = (properties: Record<string, unknown>) => ({
  ...properties,
  $geoip_disable: true,
});
const posthogItems = (ctx: AnalyticsContext, items: WireItem[], batch = false) =>
  sendAnalyticsItems({
    ctx,
    vendor: 'PostHog',
    items,
    maxItems: 1000,
    maxBytes: 20_000_000,
    itemBytes: 20_000_000,
    body: (rows) => ({
      api_key: ctx.credentials.projectApiKey,
      historical_migration: batch,
      batch: rows.map((r) => r.body),
    }),
    send: (body) =>
      requiredRequest(
        ctx,
        'PostHog',
        'projectApiKey',
        `${posthogHost(ctx)}/batch/`,
        undefined,
        body,
      ),
  });
const posthogTrack = (
  ctx: AnalyticsContext,
  events: readonly AnalyticsEvent[],
  { batch }: { batch: boolean },
) =>
  posthogItems(
    ctx,
    events.map((e) => ({
      id: e.userId,
      valid:
        posthogUser(e.userId) &&
        present(e.name) &&
        timestamp(e.time) !== '' &&
        Object.keys(e.groups ?? {}).length <= 5 &&
        Object.entries(groupKeys(e.groups)).every(
          ([type, key]) =>
            type.length > 0 &&
            type.length <= 400 &&
            typeof key === 'string' &&
            key.length > 0 &&
            key.length <= 400,
        ),
      body: {
        event: e.name,
        distinct_id: e.userId,
        properties: posthogProperties({
          ...e.properties,
          ...(e.groups ? { $groups: groupKeys(e.groups) } : {}),
        }),
        timestamp: timestamp(e.time),
        uuid: e.insertId,
      },
    })),
    batch,
  );
const posthogIdentify = (ctx: AnalyticsContext, items: readonly AnalyticsIdentify[]) =>
  posthogItems(
    ctx,
    items.map((i) => ({
      id: i.userId,
      valid: posthogUser(i.userId),
      body: {
        event: '$identify',
        ...(i.insertId ? { uuid: i.insertId } : {}),
        ...(i.time !== undefined ? { timestamp: timestamp(i.time) } : {}),
        distinct_id: i.userId,
        properties: posthogProperties({
          $set: i.set,
          ...(i.unset?.length ? { $unset: i.unset } : {}),
        }),
      },
    })),
    ctx.backfill === true,
  );
const posthogGroup = (ctx: AnalyticsContext, items: readonly AnalyticsGroup[]) =>
  posthogItems(
    ctx,
    items.map((i) => ({
      id: i.key,
      valid: present(i.key) && i.key.length <= 400 && present(i.type) && i.type.length <= 400,
      body: {
        event: '$groupidentify',
        ...(i.insertId ? { uuid: i.insertId } : {}),
        ...(i.time !== undefined ? { timestamp: timestamp(i.time) } : {}),
        distinct_id: 'ocmgr_group_setup',
        properties: posthogProperties({
          $group_type: i.type,
          $group_key: i.key,
          $group_set: {
            ...i.set,
            ...Object.fromEntries((i.unset ?? []).map((k) => [k, null])),
            name: typeof i.set.name === 'string' && i.set.name.trim() ? i.set.name : i.key,
          },
        }),
      },
    })),
    ctx.backfill === true,
  );

function reference(v: unknown): string | undefined {
  return (typeof v === 'string' || typeof v === 'number') &&
    /^[A-Za-z0-9_-]{1,200}$/.test(String(v))
    ? String(v)
    : undefined;
}
const mixpanelDeletionPath = (ctx: AnalyticsContext, id = '') =>
  `${mixpanelHost(ctx, true)}/data-deletions/v3.0/${id ? encodeURIComponent(id) : ''}?token=${encodeURIComponent(ctx.credentials.projectToken ?? '')}`;
const posthogPersons = (ctx: AnalyticsContext) =>
  `${posthogHost(ctx, true)}/api/projects/${PostHogConnectionConfig.parse(ctx.config).projectId}/persons/`;
// Persisted verbatim so adding the token can release just these erasures.
export const SEGMENT_NO_DELETION_TOKEN = `${HELD_ERASURE_PREFIXES.token}. Add publicApiToken to the connection. This erasure is retried hourly.`;
const SEGMENT_WRITE_ONLY_NOTICE =
  'Write key saved, not checked. Datum cannot delete a person from Segment until you add a Public API token.';
async function requestDeletion(
  adapter: AnalyticsAdapter,
  ctx: AnalyticsContext,
  ids: readonly string[],
  previous?: AnalyticsDeletion,
): Promise<SinkOutcome> {
  const accepted = new Set(previous?.userIds ?? []);
  const remaining = [...new Set(ids)].filter((id) => !accepted.has(id));
  if (!remaining.length)
    return previous
      ? { status: 'ok', response: previous }
      : {
          status: 'skipped',
          code: 400,
          nothingToErase: true,
          reason: 'No analytics IDs to erase',
        };
  // The optional token can be added later. Its dedicated reason lets a
  // connection update release this hold immediately.
  if (adapter.id === 'segment' && !present(ctx.credentials.publicApiToken))
    return { status: 'skipped', code: 400, repairable: true, reason: SEGMENT_NO_DELETION_TOKEN };
  const chunk = remaining.slice(0, adapter.deletionBudget.ids);
  const vendor =
    adapter.id === 'segment' ? 'Segment' : adapter.id === 'mixpanel' ? 'Mixpanel' : 'PostHog';
  const result =
    adapter.id === 'segment'
      ? await requiredRequest(
          ctx,
          vendor,
          'publicApiToken',
          `${segmentHost(ctx, true)}/regulations`,
          bearer(ctx, 'publicApiToken'),
          {
            regulationType: SegmentConnectionConfig.parse(ctx.config).regulationType,
            subjectType: 'USER_ID',
            subjectIds: chunk,
          },
        )
      : adapter.id === 'mixpanel'
        ? await requiredRequest(
            ctx,
            vendor,
            'gdprToken',
            mixpanelDeletionPath(ctx),
            bearer(ctx, 'gdprToken'),
            { distinct_ids: chunk, compliance_type: 'GDPR' },
          )
        : await requiredRequest(
            ctx,
            vendor,
            'personalApiKey',
            `${posthogPersons(ctx)}bulk_delete/`,
            bearer(ctx, 'personalApiKey'),
            { distinct_ids: chunk, delete_events: true },
          );
  if (result.status < 200 || result.status >= 300) {
    const failure = analyticsFailure(vendor, result, ctx);
    return failure.status === 'retry' && failure.analyticsThrottle
      ? { ...failure, analyticsThrottle: 'privacy' }
      : failure;
  }
  const data = record(result.data);
  let ref: string | undefined;
  let counts: Record<string, number> | undefined;
  let vendorStatus = 'unknown';
  if (adapter.id === 'segment') ref = reference(record(data.data).regulateId);
  if (adapter.id === 'mixpanel') {
    const results = Array.isArray(data.results) ? data.results : [data.results];
    ref = results.flatMap((r) => {
      const obj = record(r);
      const id = reference(obj.task_id) ?? reference(obj.tracking_id);
      return id ? [id] : [];
    })[0];
  }
  if (adapter.id === 'posthog') {
    counts = Object.fromEntries(
      [
        'persons_found',
        'persons_deleted',
        'persons_queued_for_deletion',
        'events_queued_for_deletion',
        'recordings_queued_for_deletion',
      ].flatMap((k) => (typeof data[k] === 'number' ? [[k, data[k]]] : [])),
    );
    const hasErrors = Array.isArray(data.deletion_errors) && data.deletion_errors.length > 0;
    const notFound = data.persons_found === 0 && !hasErrors;
    const queued = Number(data.persons_queued_for_deletion);
    if (!notFound && (hasErrors || !(queued > 0) || Number(data.persons_found) > queued)) {
      // The documented response gives person counts, not per-distinct-ID successes.
      // Keep the counts visible, but cannot safely acknowledge a subset of this
      // chunk (several IDs may identify one person). Retry it whole; prior chunks
      // with accepted IDs remain excluded. Never retain vendor error prose.
      return {
        status: 'retry',
        paced: true,
        seconds: 3600,
        deletionIncomplete: true,
        reason:
          'PostHog deletion not fully queued; erasure remains owed. Per-ID successes are unavailable, so this chunk will be retried.',
        deletionReceipt: {
          state: 'requested',
          userIds: [...accepted],
          vendorStatus: queued > 0 ? 'partially_queued' : 'not_queued',
          references: previous?.references ?? [],
          counts,
        },
      };
    }
    if (notFound) vendorStatus = 'not_found';
  }
  const receipt: AnalyticsDeletion = {
    state: 'requested',
    userIds: [...accepted, ...chunk],
    vendorStatus,
    references: [...(previous?.references ?? []), ...(ref ? [ref] : [])],
    ...(counts ? { counts } : {}),
  };
  // Accepted but unfamiliar responses are retained as REQUESTED, never posted again.
  return remaining.length > chunk.length
    ? {
        status: 'retry',
        paced: true,
        seconds: Math.max(1, adapter.deletionBudget.intervalMs / 1000),
        reason: `${vendor} deletion chunk requested; remaining IDs are pending`,
        deletionReceipt: receipt,
      }
    : { status: 'ok', response: receipt };
}
async function status(
  ctx: AnalyticsContext,
  vendor: 'segment' | 'mixpanel' | 'posthog',
  id: string,
): Promise<SinkOutcome> {
  const key =
    vendor === 'segment'
      ? 'publicApiToken'
      : vendor === 'mixpanel'
        ? 'gdprToken'
        : 'personalApiKey';
  const url =
    vendor === 'segment'
      ? `${segmentHost(ctx, true)}/regulations/${encodeURIComponent(id)}`
      : vendor === 'mixpanel'
        ? mixpanelDeletionPath(ctx, id)
        : `${posthogPersons(ctx)}deletion_status/?status=all&person_uuid=${encodeURIComponent(id)}`;
  const r = await requiredRequest(ctx, vendor, key, url, bearer(ctx, key));
  if (r.status !== 200) return analyticsFailure(vendor, r, ctx);
  const data = record(r.data);
  if (vendor === 'posthog')
    return {
      status: 'ok',
      response: {
        results: (Array.isArray(data.results) ? data.results : []).map((item) => {
          const r = record(item);
          return {
            person_uuid: reference(r.person_uuid),
            status: ['pending', 'completed'].includes(String(r.status)) ? r.status : 'unknown',
            created_at:
              typeof r.created_at === 'string' && Number.isFinite(Date.parse(r.created_at))
                ? r.created_at
                : null,
            delete_verified_at:
              typeof r.delete_verified_at === 'string' &&
              Number.isFinite(Date.parse(r.delete_verified_at))
                ? r.delete_verified_at
                : null,
          };
        }),
      },
    };
  const value =
    vendor === 'segment'
      ? record(record(data.data).regulation).overallStatus
      : (record(data.results).status ?? data.status);
  const allowed =
    vendor === 'segment'
      ? [
          'INITIALIZED',
          'INVALID',
          'NOT_SUPPORTED',
          'RUNNING',
          'PARTIAL_SUCCESS',
          'FAILED',
          'FINISHED',
        ]
      : ['PENDING', 'STAGING', 'STARTED', 'SUCCESS', 'FAILURE', 'REVOKED', 'NOT_FOUND', 'UNKNOWN'];
  return {
    status: 'ok',
    response: { vendorStatus: allowed.includes(String(value)) ? value : 'UNKNOWN' },
  };
}
const mixpanelTaskStatus = z.enum([
  'PENDING',
  'STAGING',
  'STARTED',
  'SUCCESS',
  'FAILURE',
  'REVOKED',
  'NOT_FOUND',
  'UNKNOWN',
]);
/** The documented body of each verification probe. A sign-in page or another
 * service can also answer 200, and that proves nothing about the credential. */
const verified = {
  segment: z.object({ data: z.object({ regulations: z.array(z.unknown()) }) }),
  mixpanel: z.union([
    z.object({ results: z.object({ status: mixpanelTaskStatus }) }),
    z.object({ status: z.literal('NOT_FOUND') }),
  ]),
  posthog: z.object({ results: z.array(z.unknown()) }),
};
async function verify(
  ctx: AnalyticsContext,
  vendor: 'segment' | 'mixpanel' | 'posthog',
): Promise<SinkOutcome> {
  const key =
    vendor === 'segment'
      ? 'publicApiToken'
      : vendor === 'mixpanel'
        ? 'gdprToken'
        : 'personalApiKey';
  if (vendor === 'segment') {
    if (!present(ctx.credentials.writeKey))
      return analyticsFailure(vendor, { status: 401, data: {}, wait: 0 }, ctx);
    if (!present(ctx.credentials.publicApiToken))
      return { status: 'ok', response: { notice: SEGMENT_WRITE_ONLY_NOTICE } };
  }
  const url =
    vendor === 'segment'
      ? `${segmentHost(ctx, true)}/regulations?pagination.count=1`
      : vendor === 'mixpanel'
        ? mixpanelDeletionPath(ctx, '00000000-0000-4000-8000-000000000000')
        : `${posthogPersons(ctx)}?limit=1`;
  const r = await requiredRequest(ctx, vendor, key, url, bearer(ctx, key));
  if (r.status === 200)
    return verified[vendor].safeParse(r.data).success
      ? ok()
      : {
          status: 'skipped',
          code: 200,
          reason: `${vendor} verification returned an unexpected response`,
        };
  // The probe uses a nonexistent task. Match the task-specific response;
  // a generic proxy or route 404 cannot establish project access.
  const data = record(r.data);
  const notFound =
    vendor === 'mixpanel' &&
    r.status === 404 &&
    (data.status === 'NOT_FOUND' ||
      record(data.results).status === 'NOT_FOUND' ||
      (data.status === 'error' && data.error === 'Could not find task matching given task id'));
  return notFound ? ok() : analyticsFailure(vendor, r, ctx);
}
export const segmentAdapter: AnalyticsAdapter = {
  id: 'segment',
  connectionKind: 'segment',
  connectionConfig: SegmentConnectionConfig,
  userIdValid: present,
  limits: { events: 2500, bytes: 500_000, eventBytes: 32_000 },
  deletionBudget: { intervalMs: 100, ids: 5000 },
  track: segmentTrack,
  identify: segmentIdentify,
  group: segmentGroup,
  requestDeletion(ctx, ids, previous) {
    return requestDeletion(this, ctx, ids, previous);
  },
  deletionStatus: (ctx, id) => status(ctx, 'segment', id),
  verify: (ctx) => verify(ctx, 'segment'),
};
export const mixpanelAdapter: AnalyticsAdapter = {
  id: 'mixpanel',
  retryBackoff: true,
  connectionKind: 'mixpanel',
  connectionConfig: MixpanelConnectionConfig,
  userIdValid: mixpanelUser,
  limits: { events: 2000, bytes: 10_000_000, eventBytes: 1_000_000 },
  deletionBudget: { intervalMs: 1000, ids: 1999 },
  track: mixpanelTrack,
  identify: (ctx, items) => mixpanelProfiles(ctx, items),
  group: (ctx, items) => mixpanelProfiles(ctx, items, true),
  requestDeletion(ctx, ids, previous) {
    return requestDeletion(this, ctx, ids, previous);
  },
  deletionStatus: (ctx, id) => status(ctx, 'mixpanel', id),
  verify: (ctx) => verify(ctx, 'mixpanel'),
};
export const posthogAdapter: AnalyticsAdapter = {
  id: 'posthog',
  connectionKind: 'posthog-analytics',
  connectionConfig: PostHogConnectionConfig,
  userIdValid: posthogUser,
  limits: { events: 1000, bytes: 20_000_000, eventBytes: 20_000_000 },
  deletionBudget: { intervalMs: 1000, ids: 1000 },
  track: posthogTrack,
  identify: posthogIdentify,
  group: posthogGroup,
  requestDeletion(ctx, ids, previous) {
    return requestDeletion(this, ctx, ids, previous);
  },
  deletionStatus: (ctx, id) => status(ctx, 'posthog', id),
  verify: (ctx) => verify(ctx, 'posthog'),
};
