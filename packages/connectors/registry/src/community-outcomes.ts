import {
  type Connector,
  type ConnectorContext,
  ConnectorRateLimitError,
  connectorRetryAfterMs,
  filterInstant,
  type IdentityFragment,
  JourneyDefinition,
  JourneyProgress,
  ProviderOutcome,
  providerTimestamp,
  textPrefix,
} from '@ocmgr/core';
import { fetchForKind, ResponseBodyLimitError, readTextBounded } from '@ocmgr/egress';
import { z } from 'zod';

const tkConfig = z.strictObject({
  enabled: z.boolean().default(true),
  communityName: z.string().trim().min(1).max(160),
  selection: z.enum(['journeys', 'awards', 'registrations', 'all']).default('journeys'),
  matchEmail: z.boolean().default(false),
  stalledAfterDays: z.enum(['7', '14', '30', '60', '90']).default('14'),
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
// The activity log comes first. Journey progress then has its own two lists,
// each starting without a page token.
const tkCursorSchema = z.union([
  z.strictObject({
    stage: z.enum(['milestones', 'journeys']),
    from: z.int().nonnegative(),
    until: z.int().positive(),
    cursor: pageToken.nullable(),
  }),
  cursorSchema,
]);
type TKCursor = z.infer<typeof tkCursorSchema>;
type JourneyCursor = Extract<TKCursor, { stage: string }>;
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
/** `retryable` separates a provider that is down from one that refused or changed. */
class UnreadableError extends Error {
  constructor(readonly retryable = false) {
    super('Unexpected community activity response. Check API access and source settings.');
  }
}
const bad = () => new UnreadableError();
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
      throw new UnreadableError(response.status >= 500);
    }
    if (!response.body) throw bad();
    const text = await readTextBounded(response, {
      maxBytes: 4 * 1024 * 1024,
      timeoutMs: 20000,
      signal: deadline,
    });
    // A whole answer that isn't one of ours stays wrong however often it is read.
    try {
      return record.parse(JSON.parse(text));
    } catch {
      throw bad();
    }
  } catch (e) {
    if (e instanceof ConnectorRateLimitError || e instanceof UnreadableError) throw e;
    if (e instanceof ResponseBodyLimitError) throw bad();
    // No answer, or one cut short.
    throw new UnreadableError(true);
  }
}

const tkGet = (ctx: ConnectorContext<TK>, path: string, query: [string, string][] = []) => {
  const url = new URL(`https://api.tightknit.ai/v1/${path}`);
  for (const [name, value] of query) url.searchParams.append(name, value);
  return request('tightknit', url, ctx.credentials.apiKey, ctx.signal);
};
async function checkCommunity(ctx: ConnectorContext<TK>) {
  const key = await tkGet(ctx, 'api_key');
  if (key.community_name !== ctx.config.communityName)
    throw new Error(
      'The Tightknit key belongs to a different community. Check the community name.',
    );
}
function profileFragments(ctx: ConnectorContext<TK>, member: Record<string, unknown>, id: string) {
  const fields: IdentityFragment[] = [];
  for (const field of ['name', 'email'] as const) {
    const value =
      field === 'email'
        ? ctx.config.matchEmail
          ? member.email
          : null
        : (typeof member.display_name === 'string' && member.display_name.trim()) || member.name;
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
  return fields;
}
const tracksJourneys = (c: TK) => c.selection === 'journeys' || c.selection === 'all';

const tkList = (max: number) =>
  z.object({ data: z.array(record).max(max), next_cursor: pageToken.nullish() });
async function readJourneys(ctx: ConnectorContext<TK>, probe = false) {
  const journeys: JourneyDefinition[] = [];
  let after: string | null | undefined;
  let requests = 0;
  do {
    const page = tkList(100).safeParse(
      await tkGet(ctx, 'journeys', [
        ['limit', probe ? '1' : '100'],
        ['expand', 'milestones'],
        ...(after ? [['starting_after', after] as [string, string]] : []),
      ]),
    );
    requests++;
    if (!page.success || (page.data.next_cursor && page.data.next_cursor === after)) throw bad();
    for (const row of page.data.data) {
      const milestones = z.array(record).safeParse(row.milestones ?? []);
      const parsed = JourneyDefinition.safeParse({
        id: row.id,
        name: label(row.label, 'Tightknit journey'),
        milestones: (milestones.data ?? [])
          .sort((a, b) => Number(a.sort_order ?? 0) - Number(b.sort_order ?? 0))
          .map((m) => ({ id: m.id, name: label(m.label, 'Milestone') })),
      });
      if (!milestones.success || !parsed.success) throw bad();
      journeys.push(parsed.data);
    }
    after = page.data.next_cursor;
    // Plans allow a handful of journeys. Stop rather than read without end.
    if (requests === 5 && after) throw bad();
  } while (after && !probe);
  return { journeys, requests };
}
const label = (value: unknown, fallback: string) =>
  (typeof value === 'string' && textPrefix(value.trim(), 256).trimEnd()) || fallback;

/**
 * Who finished which milestone or journey. The activity log says that somebody
 * finished one without naming it, so progress comes from the achievements. The
 * first read covers all of them: progress through a journey is wrong if its
 * earlier milestones are missing.
 */
async function journeyPage(ctx: ConnectorContext<TK>, c: JourneyCursor, probe = false) {
  const whole = c.stage === 'journeys';
  const result = tkList(50).safeParse(
    await tkGet(ctx, whole ? 'journey_achievements' : 'milestone_achievements', [
      ['limit', probe ? '1' : '50'],
      ['created_at[gte]', new Date(c.from).toISOString()],
      ['created_at[lte]', new Date(c.until).toISOString()],
      ['expand', 'member'],
      ...(c.cursor ? [['starting_after', c.cursor] as [string, string]] : []),
    ]),
  );
  if (!result.success) throw bad();
  const next = result.data.next_cursor;
  if (next && next === c.cursor) throw bad();
  // Read after the achievements, so a journey made in between is known.
  const { journeys, requests } = await readJourneys(ctx, probe);
  const journeyOf = new Map(journeys.flatMap((j) => j.milestones.map((m) => [m.id, j.id])));
  const progress: JourneyProgress[] = [];
  const profiles = new Map<string, IdentityFragment[]>();
  for (const row of probe ? [] : result.data.data) {
    const member = record.safeParse(row.member);
    const id = row.member_id;
    if (
      typeof id !== 'string' ||
      !member.success ||
      member.data.id !== id ||
      member.data.is_deactivated === true
    )
      continue;
    const journey = whole ? row.journey_id : journeyOf.get(String(row.milestone_id));
    // A journey or milestone deleted since has nothing left to follow.
    if (!journey || !journeys.some((j) => j.id === journey)) continue;
    const parsed = JourneyProgress.safeParse({
      journeyId: journey,
      externalId: id,
      ...(whole ? {} : { milestoneId: row.milestone_id }),
      at: row.created_at,
    });
    if (!parsed.success) throw bad();
    profiles.set(id, profileFragments(ctx, member.data, id));
    progress.push(parsed.data);
  }
  const nextCursor: JourneyCursor | null = next
    ? { ...c, cursor: next }
    : whole
      ? null
      : { ...c, stage: 'journeys', cursor: null };
  return {
    fragments: [...profiles.values()].flat(),
    activities: [],
    journeys,
    journeyProgress: progress,
    stats: { requests: requests + 2 },
    nextCursor,
    pieceStore: {
      ...ctx.pieceStore,
      ...(nextCursor ? {} : { journeysThrough: c.until }),
    },
    ...(nextCursor ? {} : { journeysThrough: new Date(c.until).toISOString() }),
  };
}
const JOURNEYS_REFUSED =
  'Datum couldn’t read journeys from Tightknit. Check that the key has access to journeys and members, or choose outcomes without journeys.';
/**
 * A key can read the activity log and not journeys. Resuming at a page it can
 * never read would keep every later sync from the log, so give the walk up and
 * say why. The watermark stays, so nothing is missed once the key can read
 * them. An outage is different: the same page is worth asking for again.
 */
async function journeyPageOrSkip(ctx: ConnectorContext<TK>, c: JourneyCursor) {
  try {
    return await journeyPage(ctx, c);
  } catch (e) {
    if (!(e instanceof UnreadableError) || e.retryable) throw e;
    return {
      fragments: [],
      activities: [],
      stats: { requests: 2 },
      nextCursor: null,
      optionalScopeFailure: JOURNEYS_REFUSED,
    };
  }
}
function journeyStart(ctx: ConnectorContext<TK>, until: number): JourneyCursor {
  const high = ctx.pieceStore?.journeysThrough;
  return {
    stage: 'milestones',
    from: typeof high === 'number' ? Math.max(0, high - 300000) : 0,
    until,
    cursor: null,
  };
}

async function tightPage(ctx: ConnectorContext<TK>, c: TKCursor | null, probe = false) {
  await checkCommunity(ctx);
  if (c && 'stage' in c) {
    if (tracksJourneys(ctx.config)) return journeyPageOrSkip(ctx, c);
    // Left by a walk from before journeys were turned off.
    c = null;
  }
  const w = windowFor(ctx, c, 30);
  const get = (url: URL) => request('tightknit', url, ctx.credentials.apiKey, ctx.signal);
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
      at: providerTimestamp(log.occurred_at, 'iso'),
    });
    if (!parsed.success) throw bad();
    const created = filterInstant(log.created_at)?.at.getTime();
    if (created === undefined) throw bad();
    if (created < w.from || created > w.until) continue;
    const fields = profileFragments(ctx, member.data, id);
    if (fields.length) profiles.set(id, fields);
    outcomes.push(parsed.data);
  }
  const done = finish(ctx, c, w, result.data.next_cursor);
  return {
    fragments: [...profiles.values()].flat(),
    activities: [],
    outcomes,
    stats: { requests: 2 },
    ...done,
    nextCursor: done.nextCursor ?? (tracksJourneys(ctx.config) ? journeyStart(ctx, w.until) : null),
  };
}

export const tightknitConnector: Connector<TK, TKCursor> = {
  ...base,
  cursorSchema: tkCursorSchema,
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
          'Journeys includes milestones, and shows each member’s progress in Automations. All includes these three categories only. First sync covers 30 days of activity and all journey progress.',
      },
      {
        name: 'stalledAfterDays',
        label: 'Days without progress before a journey is stalled',
        kind: 'string',
        required: false,
        options: ['7', '14', '30', '60', '90'],
        description:
          'Tightknit doesn’t report stalled journeys. Datum works this out. Default: 14.',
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
          'Create a read-only key for community activity, journeys and member details. Name this connection for your community. Slack is optional.',
      },
    ],
    verify: { description: 'Check community name and read access to the selected activity log.' },
  },
  async verify(ctx) {
    let logRead = false;
    try {
      await tightPage(ctx, null, true);
      logRead = true;
      if (tracksJourneys(ctx.config)) {
        const start = journeyStart(ctx, Date.parse(ctx.now()));
        await journeyPage(ctx, start, true);
        await journeyPage(ctx, { ...start, stage: 'journeys' }, true);
      }
      return { ok: true, details: {}, message: 'Tightknit activity log connected.' };
    } catch (e) {
      if (e instanceof ConnectorRateLimitError || (e instanceof UnreadableError && e.retryable))
        return {
          ok: false,
          details: { retryable: true },
          message: 'Tightknit is busy or not answering. Verify again later.',
        };
      return {
        ok: false,
        // The log can still be read, so an import may still run.
        details: logRead ? { optionalScope: true } : {},
        message: logRead
          ? JOURNEYS_REFUSED
          : 'Check the Tightknit community name and the key’s access to the activity log.',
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
    // Slack supplies integer microseconds. Keep the remainder beyond Date's
    // millisecond clock so action lists and their time filters agree.
    const millis = new Date(Math.floor(t / 1000)).toISOString();
    const micros = t % 1000;
    const parsed = ProviderOutcome.safeParse({
      provider: 'slack-workflows',
      key: row.trace_id,
      kind: row.event_type,
      state,
      at: micros ? `${millis.slice(0, -1)}${String(micros).padStart(3, '0')}Z` : millis,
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
