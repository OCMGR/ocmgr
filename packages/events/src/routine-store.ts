import { randomUUID } from 'node:crypto';
import type { Actor } from '@ocmgr/core';
import { checkExpected, RequestRefusedError } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { createVault, lockWorkspace } from '@ocmgr/vault';
import { and, desc, eq, getTableColumns, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  AUTOMATION_TYPES,
  type AutomationProvider,
  CLAIM_DAYS,
  isAutomation,
  MANUAL_RETRY_DAYS,
  providerSettings,
  requiresClaim,
} from './automation-providers.js';
import {
  ROUTINE_TOPICS,
  ROUTINE_TYPE,
  RoutineConfig,
  RoutineCredentials,
  RoutineSelection,
} from './claude-routine.js';
import {
  type AttemptQuery,
  type AttemptView,
  DestinationConfigError,
  type DestinationCreateInput,
  DestinationError,
  type DestinationPatch,
  type DestinationView,
  destinationPresentation,
} from './destinations.js';
import { deliveryTimestamp, eventCutoff } from './event-cutoff.js';

const destinations = schema.routineDestinations;
const deliveries = schema.routineDeliveries;
const attemptAt = sql`coalesce(${deliveries.lastAttemptAt}, ${deliveries.createdAt})`;
const awaitingRetry = sql`${deliveries.status} = 'pending' and ${deliveries.attempts} > 0 and ${deliveries.errorCode} is not null`;

/** Delivery event ids for a member sent by hand: never an outbound event id. */
export const ROUTINE_MEMBER_EVENT_PREFIX = 'member_';
/** …and for an organisation sent by hand. */
export const ROUTINE_ORGANISATION_EVENT_PREFIX = 'organisation_';
/** …and for a workflow an outcome started, followed by the entry's id. */
export const ROUTINE_OUTCOME_EVENT_PREFIX = 'outcome_';
/** What Outbox and Automations call the trigger of such a delivery. */
export const OUTCOME_STARTED_TRIGGER = 'outcome.started';
/** A delivery somebody sent by hand, whose note was never kept. */
export const isHandSentRoutineEvent = (eventId: string) =>
  eventId.startsWith(ROUTINE_MEMBER_EVENT_PREFIX) ||
  eventId.startsWith(ROUTINE_ORGANISATION_EVENT_PREFIX);
export const isRoutine = (id: string) => id.startsWith('cr_');
export const isRoutineAttempt = (id: string) => id.startsWith('rd_');
export const routineVault = () => createVault();
export async function routineRow(
  tx: TenantTx,
  id: string,
  options: { lockForDelivery?: boolean; lockForUpdate?: boolean } = {},
) {
  const query = tx.select().from(destinations).where(eq(destinations.id, id));
  const [row] = await (options.lockForUpdate
    ? query.for('no key update')
    : options.lockForDelivery
      ? query.for('share')
      : query);
  if (!row) throw new DestinationError(404, true);
  return row;
}
export async function routineDestination(tx: TenantTx, id: string): Promise<DestinationView> {
  const row = await routineRow(tx, id);
  // A retried delivery can predate the failures it recovered from. Follow
  // attempt order, excluding queued, filtered and still in-flight work.
  const recent = await tx
    .select({ status: deliveries.status, errorCode: deliveries.errorCode })
    .from(deliveries)
    .where(
      and(
        eq(deliveries.destinationId, id),
        sql`((${deliveries.attempts} > 0 and ${deliveries.status} in ('success', 'failed'))
          or (${awaitingRetry}))`,
      ),
    )
    .orderBy(desc(attemptAt), desc(deliveries.id))
    .limit(20);
  const last = recent[0];
  const firstSuccess = recent.findIndex((d) => d.status === 'success');
  const [success] = await tx
    .select({ time: deliveries.finishedAt })
    .from(deliveries)
    .where(and(eq(deliveries.destinationId, id), eq(deliveries.status, 'success')))
    .orderBy(desc(deliveries.finishedAt))
    .limit(1);
  return destinationPresentation({
    id,
    type: row.provider,
    topics: row.topics,
    filters: row.filters,
    disabledAt: row.disabledAt?.toISOString() ?? null,
    archivedAt: row.archivedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    target: row.url,
    config: isAutomation(row.provider)
      ? row.providerConfig
      : { url: row.url, instructions: row.instructions },
    recentFailures: firstSuccess === -1 ? recent.length : firstSuccess,
    lastAttemptStatus: last ? (last.status === 'success' ? 'success' : 'failed') : null,
    lastDeliveredAt: success?.time?.toISOString() ?? null,
    failureReason:
      last?.status !== 'success'
        ? routineFailureReason(last?.errorCode ?? null, row.provider)
        : null,
  });
}
export async function listRoutineDestinations(tx: TenantTx) {
  const rows = await tx
    .select({ id: destinations.id })
    .from(destinations)
    .orderBy(destinations.createdAt);
  const result: DestinationView[] = [];
  for (const row of rows) result.push(await routineDestination(tx, row.id));
  return result;
}
async function audit(tx: TenantTx, actor: Actor, action: string, subjects: Record<string, string>) {
  await tx
    .insert(schema.auditEvents)
    .values({ actorType: actor.type, actorId: actor.id ?? null, action, subjects });
}
function settings(raw: unknown) {
  const input = raw as z.infer<typeof DestinationCreateInput>;
  const config = RoutineConfig.safeParse(input.config);
  const selection = RoutineSelection.safeParse({ topics: input.topics, filters: input.filters });
  const credentials = RoutineCredentials.safeParse(input.credentials);
  if (!config.success || !credentials.success) {
    const unknown: string[] = [];
    for (const [group, result] of Object.entries({ config, credentials }))
      for (const issue of result.error?.issues ?? [])
        if (issue.code === 'unrecognized_keys')
          unknown.push(...issue.keys.map((key) => `${group}.${key}`));
    const extra = unknown.length
      ? `A Claude routine has no setting named ${unknown.join(', ')}.`
      : '';
    const url = config.error?.issues.some((issue) => issue.path[0] === 'url');
    if (config.error?.issues.some((issue) => issue.code !== 'unrecognized_keys'))
      throw new DestinationConfigError(
        [
          extra,
          url ? 'The Fire URL is not one Claude issues.' : 'Invalid Claude routine instructions.',
        ]
          .filter(Boolean)
          .join(' '),
        url
          ? 'Paste the Fire URL from the routine’s Edit → Instructions in Claude: https://api.anthropic.com/v1/claude_code/routines/trig_…/fire, with nothing after /fire.'
          : 'Keep the instructions to 4,000 characters.',
      );
    if (credentials.error?.issues.some((issue) => issue.code !== 'unrecognized_keys'))
      throw new DestinationConfigError(
        [extra, 'The routine token is missing or malformed.'].filter(Boolean).join(' '),
        'Paste the API trigger token Claude showed when you added the trigger, not a Claude API key.',
      );
    throw new DestinationConfigError(
      extra,
      'Settings are config.url and config.instructions; the token goes in credentials.token.',
    );
  }
  if (!selection.success)
    throw new DestinationConfigError(
      'Invalid Claude routine events or filters.',
      'Choose native event topics, and only the filters each topic supports.',
    );
  return { ...selection.data, ...config.data, token: credentials.data.token };
}
export async function automationSecrets(tx: TenantTx, row: typeof destinations.$inferSelect) {
  if (!isAutomation(row.provider)) throw new DestinationError(404, true);
  const vault = await routineVault().forWorkspace(tx);
  return JSON.parse(
    vault.decrypt('routine_destinations', 'token_enc', row.id, row.tokenEnc).toString(),
  ) as Record<string, string>;
}
export async function sealAutomation(tx: TenantTx, id: string, secrets: Record<string, string>) {
  const vault = await routineVault().forWorkspace(tx);
  return vault.encrypt(
    'routine_destinations',
    'token_enc',
    id,
    Buffer.from(JSON.stringify(secrets)),
  );
}
/** The page for one execution, when the address is one a saved plan may link to. */
function runLink(provider: AutomationProvider, host: string, endpoint = '', workflow = '') {
  if (!['n8n', 'discourse_workflows'].includes(provider)) return {};
  const url = new URL(endpoint);
  if (!/^[a-z0-9.-]+$/.test(host) || url.port) return {};
  if (provider === 'n8n') return { link: `https://${host}/workflow/${workflow}/executions/{id}` };
  const folder = url.pathname.slice(0, url.pathname.indexOf('/workflows/webhooks/'));
  const link = `https://${host}${folder}/admin/plugins/discourse-workflows/workflows/${workflow}/executions/{id}`;
  // A saved plan holds at most 400 characters. A run without a link still reports.
  return link.length > 400 ? {} : { link };
}
async function saveAutomation(
  tx: TenantTx,
  provider: AutomationProvider,
  input: z.infer<typeof DestinationPatch>,
  actor: Actor,
  row?: typeof destinations.$inferSelect,
) {
  if (requiresClaim(provider) && process.env.OCMGR_WORKFLOWS === 'off')
    throw new DestinationConfigError(
      'Workflow reporting is off on this instance.',
      'n8n, Zapier and Discourse destinations confirm each delivery through workflow reporting. Set OCMGR_WORKFLOWS=on.',
    );
  const id = row?.id ?? `cr_${randomUUID()}`;
  const old = row ? await automationSecrets(tx, row) : {};
  const fields = { ...row?.providerConfig, ...input.config };
  if (provider === 'chatgpt_workspace_agent' && fields.reporter_key === '')
    delete fields.reporter_key;
  const merged = { ...old, ...input.credentials };
  if (
    (provider === 'n8n' || provider === 'discourse_workflows') &&
    row &&
    merged.endpoint !== old.endpoint
  ) {
    if (!input.credentials?.token)
      throw new DestinationConfigError(
        'Enter the webhook secret again.',
        provider === 'n8n'
          ? 'Changing the URL requires a new secret. Supply a new execution key to continue checking runs.'
          : 'Changing the URL requires a new secret.',
      );
    delete merged.read_key;
    if (input.credentials.read_key) merged.read_key = input.credentials.read_key;
  }
  if (merged.read_key === '') delete merged.read_key;
  const { config, secrets, steps } = providerSettings(
    provider,
    fields,
    provider === 'zapier' ? input.credentials : merged,
  );
  const selection = RoutineSelection.safeParse({
    topics: input.topics ?? (row?.topics.includes('*') ? '*' : row?.topics),
    filters: input.filters ?? row?.filters,
  });
  // An existing workflow may drop its last event and be started by an outcome alone.
  if (!selection.success || (!row && !selection.data.topics.length))
    throw new DestinationConfigError(
      'Invalid automation events.',
      'Select at least one native topic.',
    );
  const topics = selection.data.topics === '*' ? ['*'] : selection.data.topics;
  const key = config.reporter_key;
  if (key) {
    await tx.execute(sql`select pg_advisory_xact_lock(20261220,hashtext(${key}))`);
    if (
      !(
        await tx.execute(sql`select 1 from api_keys where id=${key} and cardinality(scopes)=0 and revoked_at is null
   and not exists(select 1 from routine_destinations where id<>${id} and provider_config->>'reporter_key'=${key})`)
      ).rows.length
    )
      throw new DestinationConfigError(
        'Choose a dedicated reporter.',
        'Create an API key with no general scopes and enter its ID.',
      );
  }
  // Rotating the reporter also revokes a stale hook, even if the Zap was deleted.
  const unpair = provider === 'zapier' && row && row.providerConfig.reporter_key !== key;
  if (unpair) delete old.endpoint;
  const tokenEnc = await sealAutomation(tx, id, provider === 'zapier' ? old : secrets);
  const values = {
    provider,
    providerConfig: config,
    topics,
    filters: selection.data.filters ?? {},
    tokenEnc,
    instructions: config.instructions ?? '',
    url:
      provider === 'chatgpt_workspace_agent'
        ? 'ChatGPT workspace agent'
        : provider === 'zapier'
          ? 'Zapier'
          : new URL(secrets.endpoint ?? '').hostname,
  };
  if (row) {
    const added = topics.filter((topic) => !row.topics.includes(topic));
    await tx
      .update(destinations)
      .set({
        ...values,
        ...(unpair ? { hookId: null, disabledAt: row.disabledAt ?? new Date() } : {}),
        routeVersion: row.routeVersion + 1,
        ...(added.length
          ? {
              topicEnabledAt: sql`${destinations.topicEnabledAt} || (select jsonb_object_agg(topic,clock_timestamp()) from unnest(${sql.param(added)}::text[]) topic)`,
            }
          : {}),
      })
      .where(eq(destinations.id, id));
  } else
    await tx
      .insert(destinations)
      .values({ ...values, id, ...(provider === 'zapier' ? { disabledAt: new Date() } : {}) });
  await tx.execute(
    sql`select pg_advisory_xact_lock(20261219,hashtext(${`${tx.workspaceId}:workflow:${id}`}))`,
  );
  const prior = (
    await tx.execute<{ revision: number }>(
      sql`select revision from workflow_definitions where subscription_id=${id} order by revision desc limit 1`,
    )
  ).rows[0];
  const principal = key ? `api:${key}` : `provider:${id}`;
  await tx.insert(schema.workflowDefinitions).values({
    subscriptionId: id,
    revision: (prior?.revision ?? 0) + 1,
    principal,
    clientId: principal,
    enabled: provider !== 'chatgpt_workspace_agent' || config.track === 'true',
    plan: {
      name: config.workflow,
      ...runLink(provider, values.url, secrets.endpoint, config.workflow_id),
      agent:
        provider === 'chatgpt_workspace_agent'
          ? 'ChatGPT'
          : provider === 'zapier'
            ? 'Zapier'
            : provider === 'discourse_workflows'
              ? 'Discourse'
              : 'n8n',
      steps,
      ...(key ? { webhook_key: key } : {}),
    },
  });
  await audit(tx, actor, row ? 'destination.updated' : 'destination.created', {
    destinationId: id,
  });
  return routineDestination(tx, id);
}

export async function createRoutine(
  tx: TenantTx,
  input: z.infer<typeof DestinationCreateInput>,
  actor: Actor,
) {
  if (isAutomation(input.type))
    return { destination: await saveAutomation(tx, input.type, input, actor) };
  const value = settings(input);
  const id = `cr_${randomUUID()}`;
  // Vault fence shared (or held exclusive): only excludes erasure and rotation (ADR 0053).
  const vault = await routineVault().forWorkspace(tx);
  await tx.insert(destinations).values({
    id,
    url: value.url,
    instructions: value.instructions ?? '',
    topics: value.topics === '*' ? ['*'] : value.topics,
    filters: value.filters ?? {},
    tokenEnc: vault.encrypt('routine_destinations', 'token_enc', id, Buffer.from(value.token)),
  });
  await audit(tx, actor, 'destination.created', { destinationId: id });
  return { destination: await routineDestination(tx, id) };
}
export async function updateRoutine(
  tx: TenantTx,
  id: string,
  { expected, ...patch }: z.infer<typeof DestinationPatch>,
  actor: Actor,
) {
  // Vault fence shared: only excludes erasure and rotation; the row serializes edits (ADR 0053).
  await lockWorkspace(tx, 'shared');
  const row = await routineRow(tx, id, { lockForUpdate: true });
  if (expected?.config) {
    const type = isAutomation(row.provider)
      ? AUTOMATION_TYPES.find((t) => t.type === row.provider)
      : ROUTINE_TYPE;
    if (
      Object.keys(expected.config).some(
        (key) => !type?.configFields.some((field) => field.key === key && !field.sensitive),
      )
    )
      throw new RequestRefusedError('FORBIDDEN', 'Cannot compare sensitive configuration.');
  }
  if (expected)
    checkExpected(expected, await routineDestination(tx, id), ['topics'], (key, v) =>
      key === 'topics' && Array.isArray(v) && v.includes('*') ? '*' : v,
    );
  if (isAutomation(row.provider)) return saveAutomation(tx, row.provider, patch, actor, row);
  const value = settings({
    type: 'claude_routine',
    topics: patch.topics ?? (row.topics.includes('*') ? '*' : row.topics),
    filters: patch.filters ?? row.filters,
    config: { ...{ url: row.url, instructions: row.instructions }, ...patch.config },
    credentials: patch.credentials ?? { token: 'unchanged' },
  });
  // Vault fence shared (or held exclusive): only excludes erasure and rotation (ADR 0053).
  const vault = patch.credentials ? await routineVault().forWorkspace(tx) : undefined;
  const topics = value.topics === '*' ? ['*'] : value.topics;
  // Only newly selected topics start at the edit. Keep the database timestamp's
  // full precision and preserve windows for topics that remained selected.
  const added = row.topics.includes('*')
    ? []
    : (topics.includes('*') ? ROUTINE_TOPICS : topics).filter(
        (topic) => !row.topics.includes(topic),
      );
  await tx
    .update(destinations)
    .set({
      url: value.url,
      instructions: value.instructions ?? '',
      topics,
      ...(added.length
        ? {
            topicEnabledAt: sql`${destinations.topicEnabledAt} || (
          select jsonb_object_agg(topic, clock_timestamp())
          from unnest(${sql.param(added)}::text[]) as topic
        )`,
          }
        : {}),
      filters: value.filters ?? {},
      ...(vault
        ? {
            tokenEnc: vault.encrypt(
              'routine_destinations',
              'token_enc',
              id,
              Buffer.from(value.token),
            ),
          }
        : {}),
    })
    .where(eq(destinations.id, id));
  await audit(tx, actor, 'destination.updated', { destinationId: id });
  return routineDestination(tx, id);
}
export async function enableRoutine(
  tx: TenantTx,
  id: string,
  enabled: boolean,
  actor: Actor,
  archive = false,
) {
  await lockWorkspace(tx, 'shared');
  const current = await routineRow(tx, id, { lockForUpdate: true });
  const unpaired = current.provider === 'zapier' && !current.hookId;
  if (enabled && unpaired && !current.archivedAt)
    throw new DestinationConfigError('No Zap is paired.', 'Enable the Zap in Zapier first.');
  if (!enabled && current.archivedAt) return routineDestination(tx, id);
  // Switching on (or restoring) a destination that was off starts it from now:
  // a backlog of the events it missed would be one Claude run each.
  const switchedOn = enabled && !unpaired && current.disabledAt !== null;
  // A Zap may disconnect and reconnect while the workspace owner has delivery paused.
  // Keep this owner-only state out of the public provider settings and webhook input.
  const zapState = current.provider === 'zapier' ? await automationSecrets(tx, current) : undefined;
  if (zapState) {
    if (enabled) delete zapState.ownerPaused;
    else zapState.ownerPaused = 'true';
  }
  await tx
    .update(destinations)
    .set({
      disabledAt: enabled && !unpaired ? null : new Date(),
      ...(zapState ? { tokenEnc: await sealAutomation(tx, id, zapState) } : {}),
      archivedAt: archive ? new Date() : null,
      ...(switchedOn ? { enabledAt: sql`clock_timestamp()` } : {}),
    })
    .where(eq(destinations.id, id));
  await audit(
    tx,
    actor,
    archive ? 'destination.archived' : enabled ? 'destination.enabled' : 'destination.disabled',
    { destinationId: id },
  );
  return routineDestination(tx, id);
}
export function routineFailureReason(code: string | null, provider = 'claude_routine') {
  if (!code) return null;
  if (isAutomation(provider)) return automationFailureReason(code, provider);
  if (code === 'http_401')
    return 'Token rejected or revoked. Replace the token, then retry this failed delivery.';
  if (code === 'http_403')
    return 'Claude denied access. Check the token and the account or organization permissions before retrying.';
  if (code === 'http_404')
    return 'Routine trigger not found. Check the trigger URL and whether the routine still exists.';
  if (code === 'http_400')
    return 'Claude rejected the request. Check the routine settings before retrying.';
  if (code === 'connection_failed')
    return 'Could not connect to Claude. Check the network and routine address.';
  if (code === 'outcome_unknown')
    return 'Datum could not confirm the outcome. Check Claude for a run before retrying.';
  if (code === 'redacted') return 'Event was erased before delivery.';
  if (code === 'backlog_expired')
    return 'Still queued for 24 hours outside a paused subscription: Claude accepts 30 fires an hour per routine. Narrow the topics or filters.';
  return `Routine delivery: ${code}.`;
}
function automationFailureReason(code: string, provider: AutomationProvider) {
  const name = AUTOMATION_TYPES.find((type) => type.type === provider)?.label ?? 'the automation';
  if (code === 'route_changed')
    return 'The destination changed after an attempt. Check the previous workflow for a run before retrying.';
  if (code === 'claim_expired')
    return `The workflow can no longer claim this delivery. Claims expire after ${CLAIM_DAYS} days.`;
  if (code === 'not_started')
    return 'Discourse answered, but the workflow did not confirm that it started. Check that it is published, that its Datum steps succeed, and that Discourse is within its limits: 10 runs a minute for one workflow and 20 for the forum.';
  if (code === 'http_401' || code === 'http_403')
    return `Access denied by ${name}. Check the secret or token before retrying.`;
  if (code === 'http_404')
    return `Not found in ${name}. Check the address and whether the workflow is still published.`;
  if (code === 'http_400')
    return `Request rejected by ${name}. Check the workflow before retrying.`;
  if (code === 'http_429')
    return `${name} is limiting requests. Wait for its limit to reset before retrying.`;
  if (/^http_5\d\d$/.test(code))
    return `${name} had a problem and could not take the delivery. Check its status before retrying.`;
  if (code === 'zap_not_paired')
    return 'No Zap is connected. Turn on the Zap in Zapier before retrying.';
  if (code === 'reporter_unavailable')
    return 'The reporting key was revoked or changed, or reporting is off. Choose a report-only key on this destination.';
  if (code === 'connection_failed')
    return `Could not connect to ${name}. Check the network and the address.`;
  if (code === 'outcome_unknown')
    return `Datum could not confirm the outcome. Check ${name} for a run before retrying.`;
  if (code === 'redacted') return 'Event was erased before delivery.';
  if (code === 'backlog_expired')
    return 'Still queued after 24 hours outside a paused subscription. Narrow the topics or filters.';
  return `Delivery to ${name}: ${code}.`;
}
async function providersOf(tx: TenantTx, rows: { destinationId: string }[]) {
  const ids = [...new Set(rows.map((row) => row.destinationId))];
  if (!ids.length) return new Map<string, string>();
  const found = await tx
    .select({ id: destinations.id, provider: destinations.provider })
    .from(destinations)
    .where(inArray(destinations.id, ids));
  return new Map(found.map((row) => [row.id, row.provider]));
}
const attemptFields = {
  ...getTableColumns(deliveries),
  attemptTime: deliveryTimestamp(attemptAt),
  retryTime: deliveryTimestamp(deliveries.nextAttemptAt),
};
function attemptView(
  row: typeof deliveries.$inferSelect & { attemptTime: string; retryTime: string },
  provider?: string,
): AttemptView {
  return {
    id: row.id,
    destinationId: row.destinationId,
    eventId: row.eventId,
    topic: null,
    status: row.status === 'success' ? 'success' : 'failed',
    deliveryStatus: row.status,
    time: row.attemptTime,
    code: row.errorCode,
    attemptNumber: row.attempts,
    manual: row.manual,
    ...(row.memberId ? { memberId: row.memberId } : {}),
    ...(row.organisationId ? { organisationId: row.organisationId } : {}),
    ...(row.sessionUrl ? { sessionUrl: row.sessionUrl } : {}),
    reason: routineFailureReason(row.errorCode, provider),
    nextAttemptAt: row.status === 'pending' ? row.retryTime : null,
  };
}
const visibleAttempt = (admin: boolean) =>
  admin ? undefined : sql`not starts_with(${deliveries.eventId},${ROUTINE_OUTCOME_EVENT_PREFIX})`;

// The last attempt can move forward on retry. Freeze both sort keys at read time.
const routinePrefix = 'rd_v2:';
const routinePosition = z.tuple([z.iso.datetime(), z.string().min(1).max(512)]);
function beforeRoutine(cursor: string) {
  const key = sql`(${attemptAt}, ${deliveries.id})`;
  // Older readers sent the delivery ID alone.
  if (!cursor.startsWith(routinePrefix))
    return sql`${key} < (select coalesce(last_attempt_at, created_at), id from routine_deliveries where id = ${cursor})`;
  try {
    const [at, id] = routinePosition.parse(
      JSON.parse(Buffer.from(cursor.slice(routinePrefix.length), 'base64url').toString()),
    );
    return sql`${key} < (${at}::timestamptz, ${id})`;
  } catch {
    throw new DestinationConfigError(
      'Invalid routine delivery cursor.',
      'Restart from the first page.',
    );
  }
}

export async function routineAttempts(tx: TenantTx, query: AttemptQuery, admin = false) {
  const rows = await tx
    .select(attemptFields)
    .from(deliveries)
    .where(
      and(
        visibleAttempt(admin),
        query.destinationId ? eq(deliveries.destinationId, query.destinationId) : undefined,
        query.eventId ? eq(deliveries.eventId, query.eventId) : undefined,
        query.status === 'failed'
          ? sql`(${deliveries.status} = 'failed' or (${awaitingRetry}))`
          : query.status
            ? eq(deliveries.status, query.status)
            : undefined,
        query.since
          ? sql`${attemptAt} >= ${eventCutoff(query.since, 'ceil')}::timestamptz`
          : undefined,
        query.cursor ? beforeRoutine(query.cursor) : undefined,
      ),
    )
    .orderBy(desc(attemptAt), desc(deliveries.id))
    .limit(21);
  const last = rows[19];
  const providers = await providersOf(tx, rows);
  return {
    attempts: rows.slice(0, 20).map((row) => attemptView(row, providers.get(row.destinationId))),
    ...(rows.length > 20 && last
      ? {
          nextCursor:
            routinePrefix +
            Buffer.from(JSON.stringify([last.attemptTime, last.id])).toString('base64url'),
        }
      : {}),
  };
}
export async function routineAttempt(
  tx: TenantTx,
  id: string,
  destinationId?: string,
  admin = false,
) {
  const [row] = await tx
    .select(attemptFields)
    .from(deliveries)
    .where(
      and(
        visibleAttempt(admin),
        eq(deliveries.id, id),
        destinationId ? eq(deliveries.destinationId, destinationId) : undefined,
      ),
    );
  if (!row) throw new DestinationError(404, true);
  return attemptView(row, (await providersOf(tx, [row])).get(row.destinationId));
}
// Only the most recent send to a new route can claim or report against this receipt.
export function claimId(destination: string, delivery: string) {
  return sql`(select transport_id from workflow_dispatches where tenant='routine'
    and destination_id=${destination} and (replay_transport_id=${delivery}
      or (replay_transport_id is null and transport_id=${delivery})))`;
}

export async function retryRoutine(tx: TenantTx, id: string, eventId: string, actor: Actor) {
  await lockWorkspace(tx, 'shared');
  const destination = await routineRow(tx, id, { lockForUpdate: true });
  // A member or organisation sent by hand carries a note that is never
  // stored, so the sweeper could only resend half of it. Sending it again is
  // the caller's to decide.
  if (eventId.startsWith(ROUTINE_ORGANISATION_EVENT_PREFIX))
    throw new DestinationConfigError(
      'An organisation sent by hand cannot be retried from the delivery log.',
      'Send the organisation again with send_organisation_to_agent.',
    );
  if (isHandSentRoutineEvent(eventId))
    throw new DestinationConfigError(
      'A member sent by hand cannot be retried from the delivery log.',
      'Send the member again with send_member_to_agent.',
    );
  if (destination.disabledAt)
    throw new DestinationConfigError('Destination is disabled.', 'Enable it before retrying.');
  const [row] = await tx
    .select({
      id: deliveries.id,
      routeVersion: deliveries.routeVersion,
      expired: sql<boolean>`${deliveries.createdAt} <= now() - make_interval(days => ${MANUAL_RETRY_DAYS})`,
    })
    .from(deliveries)
    .where(
      and(
        eq(deliveries.destinationId, id),
        eq(deliveries.eventId, eventId),
        eq(deliveries.status, 'failed'),
        sql`${deliveries.consumedAt} is null`,
      ),
    )
    .for('update');
  if (!row)
    throw new DestinationConfigError(
      'Only a failed routine delivery can be retried.',
      'Successful, skipped and pending deliveries cannot be retried.',
    );
  if (requiresClaim(destination.provider) && row.expired)
    throw new DestinationConfigError(
      `This delivery is too old to retry. Retry within ${MANUAL_RETRY_DAYS} days of queuing.`,
      `The workflow must claim the delivery within ${CLAIM_DAYS} days.`,
    );
  await tx
    .update(deliveries)
    .set({
      status: 'pending',
      nextAttemptAt: new Date(),
      finishedAt: null,
      manual: true,
      // Bind once at send after an edit. Otherwise a late claim can still settle this attempt.
      routeVersion: row.routeVersion === destination.routeVersion ? row.routeVersion : null,
    })
    .where(eq(deliveries.id, row.id));
  await audit(tx, actor, 'destination.delivery_retried', { destinationId: id, eventId });
  return { success: true };
}
export async function testRoutine(tx: TenantTx, id: string, actor: Actor) {
  const destination = await routineRow(tx, id);
  if (destination.disabledAt)
    throw new DestinationConfigError(
      'Select an enabled automation destination.',
      'Enable the destination, then send a test.',
    );
  if (destination.provider === 'zapier')
    throw new DestinationConfigError('Test in Zapier.', 'Use the sample in the Zap editor.');
  const eventId = `test_${randomUUID()}`;
  await tx.insert(schema.routineEventReceipts).values({ destinationId: id, eventId });
  // Due at this process's clock, which `deliverRoutine` and the sweep compare
  // against (as `scanRoutineEvents` does for event deliveries). The column
  // default is Postgres's clock: a few ms ahead, it left the test not yet due.
  await tx.insert(deliveries).values({
    id: `rd_${randomUUID()}`,
    destinationId: id,
    eventId,
    test: true,
    nextAttemptAt: new Date(),
  });
  await audit(tx, actor, 'destination.test_sent', { destinationId: id, eventId });
  return { eventId };
}
