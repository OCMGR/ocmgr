/** Metric and resource output vocabulary. Never add tenant or request data here. */
export const SINK_KINDS = ['crm', 'warehouse', 'analytics'] as const;
export const TELEMETRY_TABLES = [
  'outbound_events',
  'outbound_publications',
  'sink_deliveries',
  'inbound_events',
  'activity_events',
  'observations',
  'pgboss.job',
  'identities',
  'member_profiles',
  'audit_events',
] as const;
/** The two dumps ADR 0014 schedules: nightly `full` and hourly `decisions`. */
export const DUMP_KINDS = ['full', 'decisions'] as const;
export const ATTRIBUTE_VALUES = {
  dump_kind: DUMP_KINDS,
  sink_kind: SINK_KINDS,
  level: ['nowait', 'wait', 'exclusive'],
  reason: [
    'client_inflight',
    'global_inflight',
    'database_busy',
    'rate_limited',
    'merge_budget',
    'merge_overlap',
    'merge_changed',
    'merge_busy',
    'merge_error',
    'admission_deadline',
    'ahead_expired_lease',
    'ahead_waiting',
    'retarget',
    'owner_changed',
    'not_due',
    'other',
  ],
  table: TELEMETRY_TABLES,

  'http.route': null,
  'http.request.method': [
    'GET',
    'HEAD',
    'POST',
    'PUT',
    'PATCH',
    'DELETE',
    'OPTIONS',
    'CONNECT',
    'TRACE',
    'OTHER',
  ],
  'http.response.status_class': ['2xx', '3xx', '4xx', '5xx'],
  tool: null,
  surface: ['rest', 'mcp', 'cli'],
  outcome: [
    'ok',
    'USAGE',
    'CONFIG',
    'NOT_FOUND',
    'FORBIDDEN',
    'UNAUTHENTICATED',
    'DATABASE',
    'CONNECTOR',
    'CONFLICT',
    'INTERNAL',
    'RATE_LIMITED',
    'TWO_FACTOR_REQUIRED',
    'PAYLOAD_TOO_LARGE',
    'PAYMENT_REQUIRED',
    'NOT_IMPLEMENTED',
    'completed',
    'deferred',
    'failed',
    'retry',
    'http_4xx',
    'http_5xx',
    'timeout',
    'error',
  ],
  fence: ['vault', 'graph', 'matcher'],
  mode: ['shared', 'exclusive'],
  site: [
    'inbound.commit',
    'inbound.merge',
    'backfill.page',
    'match.batch',
    'profile.derived',
    'profile.recompute',
    'avatars.hash',
    'images.logos',
    'segment.refresh',
    'sink.deliver',
    'redact',
    'rotate',
    'act.journal',
    'activity.tag',
    'agent.privacy',
    'agent.send.member',
    'agent.send.organisation',
    'agent.send.receipt',
    'agent.send.subscription',
    'attendance.record',
    'attention.preferences',
    'attribution.rebuild',
    'attribution.resolve',
    'backfill.erased',
    'cli.review.merge',
    'cli.segment.refresh',
    'cluster.bulk.unlink',
    'cluster.cache',
    'cluster.link',
    'cluster.split',
    'cluster.unlink',
    'connection.activate',
    'connection.enrichment',
    'connection.manual',
    'connection.update',
    'credentials.update',
    'crm.assertions',
    'csv.import',
    'csv.import.exclusive',
    'custom.fields.archive',
    'custom.fields.define',
    'custom.fields.set',
    'custom.fields.update',
    'employer.domains',
    'enrichment.auth',
    'enrichment.check',
    'enrichment.commit',
    'enrichment.prepare',
    'enrichment.queue',
    'gamification.record',
    'gateway.auth.save',
    'gateway.auth.required',
    'gateway.auth.verifier',
    'gateway.call.journal',
    'gateway.call.replay',
    'gateway.call.redact',
    'gateway.call.resolve',
    'gateway.preview',
    'gateway.resolve',
    'identity.append',
    'ingest',
    'instance.grant.revoke',
    'judgment.record',
    'keys.counts',
    'keys.rebaseline',
    'keys.rebuild',
    'labels.apply',
    'labels.delete',
    'labels.ensure',
    'labels.home',
    'labels.tag',
    'labels.tags',
    'labels.untag',
    'labels.update',
    'links.archive',
    'links.click',
    'links.create',
    'links.mint.check',
    'links.mint.commit',
    'links.suspect',
    'links.takedown',
    'links.update',
    'manual.actor',
    'manual.connection',
    'mcp.once',
    'mcp.publish',
    'mcp.replay',
    'members.bulk.undo',
    'members.bulk.unmerge',
    'members.merge',
    'members.select',
    'members.split',
    'members.unmerge',
    'migration.commit',
    'migration.cutover',
    'migration.oauth.credentials',
    'migration.oauth.finish',
    'migration.oauth.save',
    'migration.stage',
    'migration.start',
    'migration.state',
    'migration.step',
    'nonperson.classify',
    'nonperson.clear',
    'notes.add',
    'notes.delete',
    'notes.notify',
    'notes.update',
    'organisation.alias',
    'organisation.dissolve',
    'organisation.enrichment',
    'organisation.exclusions.add',
    'organisation.exclusions.remove',
    'organisation.fields',
    'organisation.rebuild',
    'organisation.sets.create',
    'organisation.sets.delete',
    'organisation.sets.evaluate',
    'organisation.sets.page',
    'organisation.sets.refresh',
    'organisation.sets.stale',
    'organisation.sets.update',
    'organisation.tag',
    'organisation.tags',
    'organisation.untag',
    'outbox.reserve',
    'piece.poll',
    'piece.store',
    'presence.record',
    'presence.sync',
    'quiz.record',
    'reports.create',
    'reports.delete',
    'reports.seed',
    'reports.update',
    'review.batch',
    'review.decide',
    'review.merge',
    'review.resolve',
    'routing.card.claim',
    'routing.card.load',
    'routing.deliver.prepare',
    'routing.deliver.claim',
    'routing.deliver.record',
    'routing.evaluate',
    'routing.held.release',
    'routing.held.settle',
    'routing.held.skip',
    'routing.organisation.check',
    'routing.organisation.claim',
    'routing.recover',
    'routing.relabel',
    'routing.reply.sweep',
    'routing.rule.delete',
    'routing.rule.save',
    'routing.rule.update',
    'routing.scope',
    'routing.skip',
    'segment.add',
    'segment.close',
    'segment.csv',
    'segment.open',
    'segment.remove',
    'segment.rows',
    'segment.status',
    'sink.hubspot.recover',
    'sink.update',
    'sink.verify',
    'slack.export',
    'slack.export.exclusive',
    'tone.commit',
    'vault.key',
    'workspace.settings',
    'other',
  ],
  pool: ['api', 'worker', 'jobs', 'other'],
  state: [
    'idle',
    'used',
    'waiting',
    'ready',
    'deferred',
    'active',
    'idle in transaction',
    'idle in transaction (aborted)',
    'fastpath function call',
    'disabled',
    'other',
  ],
  queue: null,
  'connector.kind': null,
  application_name: ['ocmgr-api', 'ocmgr-worker', 'ocmgr-jobs', 'ocmgr-migrate', 'other'],
  'gc.kind': ['major', 'minor', 'incremental', 'weakcb', 'other'],
} as const;
export type Attributes = Record<string, string>;
export function filterAttributes(attributes: Readonly<Record<string, unknown>>): Attributes {
  const result: Attributes = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (!Object.hasOwn(ATTRIBUTE_VALUES, key) || typeof value !== 'string') continue;
    const values = ATTRIBUTE_VALUES[key as keyof typeof ATTRIBUTE_VALUES];
    if (values === null || (values as readonly string[]).includes(value)) result[key] = value;
  }
  return result;
}
export function applicationName(value: string): string {
  if (value.startsWith('ocmgr-jobs:')) return 'ocmgr-jobs';
  return (ATTRIBUTE_VALUES.application_name as readonly string[]).includes(value) ? value : 'other';
}
// Operator metadata only; no automatic host/process/env resource detectors.
export const RESOURCE_KEYS = [
  'service.name',
  'service.version',
  'ocmgr.cell',
  'deployment.environment',
  'deployment.environment.name',
] as const;

/** Fixed operation names only: arbitrary caller names can contain personal data. */
export const OPERATION_SPAN_NAMES = [
  'sink.gate.wait',
  'sink.claim',
  'sink.action',
  'outpost.publish',
  'outpost.publish.batch',
  'outpost.request',
  'outpost.sdk_init',
  'outpost.dns',
  'outpost.connect',
  'events.gate.wait',
  'pacing.wait',
] as const;
const SPAN_ENUMS = {
  'gate.kind': ['individual', 'transaction', 'publication'],
  'sink.kind': ['crm', 'warehouse', 'analytics'],
  'pacing.reason': [
    'slack.channel',
    'slack.tier',
    'slack.retry',
    'slack.rate_limit',
    'snowflake.poll',
    'bigquery.poll',
    'analytics.batch',
    'amplitude.batch',
  ],
} as const;
const SPAN_COUNTS = ['gate.size', 'gate.queue_position', 'event.count', 'sink.batch.size'] as const;

/** Numeric matcher aggregates only; no identity values or per-row spans. */
export const MATCH_NUMBER_KEYS = [
  'match.scoped',
  'match.identities',
  'match.links',
  'match.matcher_lock_wait.ms',
  'match.scoped_load.ms',
  'match.candidate_scoring.ms',
  'match.member_locking.ms',
  'match.auto_link.ms',
  'match.review_items.ms',
  'match.judgment_pairs.ms',
  'match.outbound_events.ms',
] as const;

/** Keys below are span-only: metric processors never admit them. */
export const SPAN_ONLY_KEYS = [
  ...Object.keys(SPAN_ENUMS),
  ...SPAN_COUNTS,
  'pacing.planned_ms',
  ...MATCH_NUMBER_KEYS,
  'match.operation',
  'outpost.phase',
  'http.response.status_code',
  'ws_id',
  'db.system.name',
  'db.operation.name',
  'db.collection.name',
  'db.query.text',
  'exception.type',
] as const;
export const MAX_QUERY_TEXT_LENGTH = 4096;
export type SpanAttributes = Record<string, string | number>;
const ERROR_CLASSES = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'AggregateError',
  'AbortError',
  'TimeoutError',
  'ZodError',
  'UnprocessablePayloadError',
  ...ATTRIBUTE_VALUES.outcome,
]);
export function errorClass(value: string): string {
  return ERROR_CLASSES.has(value) ? value : 'Error';
}
export const DB_OPERATIONS = [
  'SELECT',
  'INSERT',
  'UPDATE',
  'DELETE',
  'WITH',
  'BEGIN',
  'COMMIT',
  'ROLLBACK',
  'SET',
  'OTHER',
] as const;
export function filterSpanAttributes(
  attributes: Readonly<Record<string, unknown>>,
  sql = false,
): SpanAttributes {
  const result: SpanAttributes = filterAttributes(attributes);
  for (const [key, value] of Object.entries(attributes)) {
    if (
      Object.hasOwn(SPAN_ENUMS, key) &&
      typeof value === 'string' &&
      (SPAN_ENUMS[key as keyof typeof SPAN_ENUMS] as readonly string[]).includes(value)
    )
      result[key] = value;
    if (
      (SPAN_COUNTS as readonly string[]).includes(key) &&
      typeof value === 'number' &&
      Number.isSafeInteger(value) &&
      value >= 0
    )
      result[key] = value;
    if (
      key === 'pacing.planned_ms' &&
      typeof value === 'number' &&
      Number.isFinite(value) &&
      value >= 0
    )
      result[key] = value;
    if (
      key === 'http.response.status_code' &&
      typeof value === 'number' &&
      Number.isInteger(value) &&
      value >= 100 &&
      value <= 599
    )
      result[key] = value;
    if (
      (MATCH_NUMBER_KEYS as readonly string[]).includes(key) &&
      typeof value === 'number' &&
      Number.isFinite(value) &&
      value >= 0
    )
      result[key] = value;
    if (key === 'match.operation' && (value === 'pass' || value === 'post_match'))
      result[key] = value;
    if (
      key === 'outpost.phase' &&
      typeof value === 'string' &&
      ['sdk_init', 'dns', 'connect', 'request'].includes(value)
    )
      result[key] = value;
    if (typeof value !== 'string') continue;
    if (
      key === 'ws_id' &&
      /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value)
    )
      result[key] = value;
    if (key === 'db.system.name' && value === 'postgresql') result[key] = value;
    if (key === 'db.operation.name' && (DB_OPERATIONS as readonly string[]).includes(value))
      result[key] = value;
    if (key === 'db.collection.name' && /^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)?$/.test(value))
      result[key] = value;
    if (key === 'db.query.text' && sql) result[key] = value.slice(0, MAX_QUERY_TEXT_LENGTH);
    if (key === 'exception.type') result[key] = errorClass(value);
  }
  return result;
}
