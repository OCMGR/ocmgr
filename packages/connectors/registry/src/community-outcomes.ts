import {
  type Connector,
  type ConnectorContext,
  ConnectorRateLimitError,
  connectorRetryAfterMs,
  type IdentityFragment,
  ProviderOutcome,
} from '@ocmgr/core';
import { fetchForKind, readJsonBounded } from '@ocmgr/egress';
import { z } from 'zod';

const tkConfig = z.strictObject({
  enabled: z.boolean().default(true),
  communityName: z.string().trim().min(1).max(160),
  selection: z.enum(['journeys', 'awards', 'registrations', 'all']).default('journeys'),
  matchEmail: z.boolean().default(false),
});
const slackConfig = z.strictObject({
  enabled: z.boolean().default(true),
  teamId: z.string().regex(/^T[A-Z0-9]{4,32}$/),
  appId: z.string().regex(/^A[A-Z0-9]{4,32}$/),
  workflowId: z.string().regex(/^Wf[A-Za-z0-9]{4,64}$/),
});
const pageToken = z.string().min(1).max(4096);
const cursorSchema = z.strictObject({
  from: z.int().nonnegative(),
  until: z.int().positive(),
  cursor: pageToken,
});
type Cursor = z.infer<typeof cursorSchema>;
type TK = z.infer<typeof tkConfig>;
type Slack = z.infer<typeof slackConfig>;
const polling = { intervalMinutes: 15, defaultEnabled: true, walk: 'incremental' } as const;
const base = { source: 'generic', durableState: true, polling, cursorSchema } as const;
const record = z.record(z.string(), z.unknown());
const events = {
  'journey.completed': 'journey_completed',
  'milestone.completed': 'milestone_completed',
  'award.given': 'award_given',
  'calendar_event.user_registered': 'event_registered',
  'calendar_event.user_unregistered': 'event_unregistered',
} as const;
function selected(c: TK) {
  const groups = {
    journeys: ['journey.completed', 'milestone.completed'],
    awards: ['award.given'],
    registrations: ['calendar_event.user_registered', 'calendar_event.user_unregistered'],
    all: Object.keys(events),
  };
  return groups[c.selection];
}
const bad = () =>
  new Error('Unexpected community activity response. Check API access and source settings.');
// A fixed upper bound prevents new activity moving the cursor across pages.
// Replay five minutes for delayed visibility. A checkpoint moves only with
// the final page, in the same transaction as the observations.
function windowFor(ctx: ConnectorContext<unknown>, cursor: Cursor | null, days: number) {
  const until = Date.parse(ctx.now());
  const high = ctx.pieceStore?.communityThrough;
  return (
    cursor ?? {
      from: Math.max(0, typeof high === 'number' ? high - 300000 : until - days * 86400000),
      until,
    }
  );
}
function finish(
  ctx: ConnectorContext<unknown>,
  c: Cursor | null,
  w: { from: number; until: number },
  next: string | null | undefined,
) {
  if (next && next === c?.cursor) throw bad();
  return {
    nextCursor: next ? { ...w, cursor: pageToken.parse(next) } : null,
    pieceStore: { ...ctx.pieceStore, ...(next ? {} : { communityThrough: w.until }) },
  };
}

async function request(
  kind: 'tightknit' | 'slack-workflows',
  url: URL,
  token: string | undefined,
  signal?: AbortSignal,
) {
  if (!token) throw new Error('Add a credential to the community source.');
  const deadline = AbortSignal.timeout(20000);
  try {
    const response = await fetchForKind(kind)(url.toString(), {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      redirect: 'error',
      signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      if (response.status === 429) {
        const wait = connectorRetryAfterMs(response.headers.get('retry-after'), Date.now());
        throw new ConnectorRateLimitError(Math.max(1, Math.ceil((wait ?? 60_000) / 1000)));
      }
      throw bad();
    }
    return record.parse(
      await readJsonBounded(response, {
        maxBytes: 4 * 1024 * 1024,
        timeoutMs: 20000,
        signal: deadline,
      }),
    );
  } catch (e) {
    if (e instanceof ConnectorRateLimitError) throw e;
    throw bad();
  }
}

async function tightPage(ctx: ConnectorContext<TK>, c: Cursor | null, probe = false) {
  const w = windowFor(ctx, c, 30);
  const get = (url: URL) => request('tightknit', url, ctx.credentials.apiKey, ctx.signal);
  const key = await get(new URL('https://api.tightknit.ai/v1/api_key'));
  if (key.community_name !== ctx.config.communityName)
    throw new Error(
      'The Tightknit key belongs to a different community. Check the community name.',
    );
  const url = new URL('https://api.tightknit.ai/v1/activity_logs');
  const q = url.searchParams;
  q.set('limit', probe ? '1' : '50');
  if (c) q.set('starting_after', c.cursor);
  q.set('created_at[gte]', new Date(w.from).toISOString());
  q.set('created_at[lte]', new Date(w.until).toISOString());
  const types = selected(ctx.config);
  for (const type of types) q.append('type', type);
  if (!probe) {
    if (types.some((t) => t !== 'award.given')) q.append('expand', 'initiator');
    if (types.some((t) => t === 'award.given' || t.startsWith('calendar_event.')))
      q.append('expand', 'recipient');
  }
  const result = z
    .object({
      object: z.literal('list').optional(),
      data: z.array(record).max(50),
      next_cursor: pageToken.nullish(),
    })
    .safeParse(await get(url));
  if (!result.success) throw bad();
  const outcomes: ProviderOutcome[] = [];
  const profiles = new Map<string, IdentityFragment[]>();
  for (const log of probe ? [] : result.data.data) {
    if (typeof log.type !== 'string' || !types.includes(log.type)) continue;
    const kind = events[log.type as keyof typeof events];
    // Awards name their recipient. For registrations the admin, if any,
    // is separately named by registered_by_profile_id in version 0.10+.
    const who = kind === 'award_given' ? 'recipient' : 'initiator';
    const member = record.safeParse(log[who]);
    const id = log[`${who}_id`];
    if (
      typeof id !== 'string' ||
      !member.success ||
      member.data.id !== id ||
      member.data.is_deactivated === true
    )
      continue;
    const parsed = ProviderOutcome.safeParse({
      provider: 'tightknit',
      key: log.id,
      externalId: id,
      kind,
      at: log.occurred_at,
    });
    if (!parsed.success) throw bad();
    const created = Date.parse(String(log.created_at));
    if (!Number.isFinite(created)) throw bad();
    if (created < w.from || created > w.until) continue;
    const fields: IdentityFragment[] = [];
    for (const field of ['name', 'email'] as const) {
      const value =
        field === 'email'
          ? ctx.config.matchEmail
            ? member.data.email
            : null
          : member.data.display_name || member.data.name;
      if (typeof value !== 'string' || !value.trim() || value.length > 320) continue;
      fields.push({
        source: 'generic',
        externalId: id,
        field,
        value: value.trim(),
        verified: false,
        observedAt: ctx.now(),
        connectionId: ctx.connectionId,
        ingestRunId: ctx.ingestRunId,
      });
    }
    if (fields.length) profiles.set(id, fields);
    outcomes.push(parsed.data);
  }
  return {
    fragments: [...profiles.values()].flat(),
    activities: [],
    outcomes,
    stats: { requests: 2 },
    ...finish(ctx, c, w, result.data.next_cursor),
  };
}

export const tightknitConnector: Connector<TK, Cursor> = {
  ...base,
  name: 'tightknit',
  configSchema: tkConfig,
  identityScopeKeys: ['communityName'],
  setup: {
    auth: { kind: 'secret' },
    inputs: [
      {
        name: 'communityName',
        label: 'Tightknit community name',
        kind: 'string',
        required: true,
        description: 'Use the exact community name shown for your API key.',
      },
      { name: 'apiKey', label: 'Tightknit Admin API v1 key', kind: 'secret', required: true },
      {
        name: 'selection',
        label: 'Community outcomes',
        kind: 'string',
        required: false,
        options: ['journeys', 'awards', 'registrations', 'all'],
        description:
          'Journeys includes milestones. All includes these three categories only. First sync covers 30 days.',
      },
      {
        name: 'matchEmail',
        label: 'Include email for member matching',
        kind: 'boolean',
        required: false,
        description: 'Off by default. Imports an unverified email alongside the member’s name.',
      },
    ],
    humanSteps: [
      {
        human_url: 'https://docs.tightknit.ai/v1/api-reference/activity-logs/list-activity-logs',
        what_to_say:
          'Create a read-only key for community activity and member details. Name this connection for your community. Slack is optional.',
      },
    ],
    verify: { description: 'Check community name and read access to the selected activity log.' },
  },
  async verify(ctx) {
    try {
      await tightPage(ctx, null, true);
      return { ok: true, details: {}, message: 'Tightknit activity log connected.' };
    } catch {
      return {
        ok: false,
        details: {},
        message: 'Check the Tightknit community name and v1 activity log permissions.',
      };
    }
  },
  async discover(ctx) {
    return { outcomes: selected(ctx.config), initialDays: 30 };
  },
  backfill: tightPage,
};

const slackTypes = new Set([
  'workflow_execution_started',
  'workflow_execution_result',
  'workflow_step_started',
  'workflow_step_execution_result',
]);
async function slackPage(ctx: ConnectorContext<Slack>, c: Cursor | null, probe = false) {
  const w = windowFor(ctx, c, 1);
  const cfg = ctx.config;
  const url = new URL('https://slack.com/api/apps.activities.list');
  url.search = new URLSearchParams({
    team_id: cfg.teamId,
    app_id: cfg.appId,
    component_type: 'workflows',
    component_id: cfg.workflowId,
    source: 'slack',
    sort_direction: 'asc',
    min_date_created: String(w.from * 1000),
    max_date_created: String(w.until * 1000),
    limit: probe ? '1' : '100',
    ...(c ? { cursor: c.cursor } : {}),
  }).toString();
  const body = await request('slack-workflows', url, ctx.credentials.serviceToken, ctx.signal);
  if (body.error === 'ratelimited') throw new ConnectorRateLimitError(60);
  const result = z
    .object({
      ok: z.literal(true),
      activities: z.array(record).max(100),
      response_metadata: z.object({ next_cursor: z.string().nullish() }).optional(),
    })
    .safeParse(body);
  if (!result.success) throw bad();
  const outcomes: ProviderOutcome[] = [];
  for (const row of probe ? [] : result.data.activities) {
    if (
      row.component_id !== cfg.workflowId ||
      row.component_type !== 'workflows' ||
      row.source !== 'slack' ||
      (row.team_id !== undefined && row.team_id !== cfg.teamId) ||
      (row.app_id !== undefined && row.app_id !== cfg.appId) ||
      typeof row.event_type !== 'string' ||
      !slackTypes.has(row.event_type)
    )
      continue;
    const t = row.created;
    if (typeof t !== 'number' || !Number.isSafeInteger(t)) throw bad();
    if (t < w.from * 1000 || t > w.until * 1000) continue;
    const payload = record.safeParse(row.payload);
    if (!payload.success) throw bad();
    const step = row.event_type.startsWith('workflow_step_');
    const value = row.event_type.endsWith('_started') ? 'Pending' : payload.data.exec_outcome;
    const state =
      value === 'Success'
        ? 'succeeded'
        : value === 'Error'
          ? 'failed'
          : value === 'Pending'
            ? 'attempted'
            : null;
    if (!state) continue;
    if (step && typeof payload.data.function_execution_id !== 'string') continue;
    const parsed = ProviderOutcome.safeParse({
      provider: 'slack-workflows',
      key: row.trace_id,
      kind: row.event_type,
      state,
      at: new Date(Math.floor(t / 1000)).toISOString(),
      micros: t,
      ...(step
        ? {
            stepRef: payload.data.function_execution_id,
            ...(row.event_type.endsWith('_started') ? { step: payload.data.current_step } : {}),
          }
        : {}),
    });
    if (!parsed.success) throw bad();
    outcomes.push(parsed.data);
  }
  return {
    fragments: [],
    activities: [],
    outcomes,
    stats: { requests: 1 },
    ...finish(ctx, c, w, result.data.response_metadata?.next_cursor),
  };
}
export const slackWorkflowsConnector: Connector<Slack, Cursor> = {
  ...base,
  name: 'slack-workflows',
  configSchema: slackConfig,
  identityScopeKeys: ['teamId', 'appId', 'workflowId'],
  setup: {
    auth: { kind: 'secret' },
    inputs: [
      {
        name: 'teamId',
        kind: 'string',
        label: 'Slack workspace ID',
        required: true,
        description: 'The workspace ID starts with T.',
      },
      {
        name: 'appId',
        kind: 'string',
        label: 'Workflow app ID',
        required: true,
        description: 'The app ID starts with A.',
      },
      {
        name: 'workflowId',
        kind: 'string',
        label: 'Community workflow ID',
        required: true,
        description:
          'Choose one workflow, such as welcoming members. The ID starts with Wf. Name this connection after the workflow.',
      },
      {
        name: 'serviceToken',
        kind: 'secret',
        label: 'Workflow app service token',
        required: true,
        description: 'Obtain this from the Slack CLI for the selected workflow app.',
      },
    ],
    humanSteps: [
      {
        human_url: 'https://docs.slack.dev/reference/methods/apps.activities.list/',
        what_to_say:
          'Choose one community workflow and use its Slack CLI service token. Ordinary bot tokens cannot read these logs. The first sync covers 24 hours. Inputs, messages and actor names are discarded.',
      },
    ],
    verify: { description: 'Check access to the selected Slack workflow app logs.' },
  },
  async verify(ctx) {
    try {
      await slackPage(ctx, null, true);
      return {
        ok: true,
        details: {},
        message:
          'Slack workflow log accessible. Executions appear after the selected workflow runs.',
      };
    } catch {
      return {
        ok: false,
        details: {},
        message: 'Check the Slack workflow app, workspace ID and service token.',
      };
    }
  },
  async discover(ctx) {
    return { workflowId: ctx.config.workflowId, initialDays: 1 };
  },
  backfill: slackPage,
};
