import { type ConnectorContext, ConnectorRateLimitError } from '@ocmgr/core';
import { beforeEach, expect, it, vi } from 'vitest';
import {
  slackWorkflowsConnector as slack,
  tightknitConnector as tk,
} from '../src/community-outcomes.js';

const { request } = vi.hoisted(() => ({ request: vi.fn<typeof fetch>() }));
vi.mock('@ocmgr/egress', async (original) => ({
  ...(await original<typeof import('@ocmgr/egress')>()),
  fetchForKind: () => request,
}));
const now = '2026-12-19T12:00:00.000Z';
function context<C>(config: C): ConnectorContext<C> {
  return {
    connectionId: 'connection',
    ingestRunId: 'walk',
    config,
    credentials: { apiKey: 'secret', serviceToken: 'service-secret' },
    now: () => now,
    pieceStore: {},
  };
}
beforeEach(() => {
  request.mockReset();
});
const community = { community_name: 'Community' };
const member = { id: 'prof_SAMPLE000001', display_name: 'Ada', email: 'never@example.test' };
const log = {
  id: 'alog_SAMPLE000001',
  type: 'milestone.completed',
  created_at: now,
  occurred_at: '2026-12-18T08:00:00Z',
  initiator_id: member.id,
  initiator: member,
  activity_metadata: { snippet: 'private' },
};
const tkctx = context(tk.configSchema.parse({ communityName: 'Community' }));
it('only asks for selected Tightknit outcomes, walks a fixed creation window and strips private fields', async () => {
  request
    .mockResolvedValueOnce(Response.json(community))
    .mockResolvedValueOnce(
      Response.json({
        object: 'list',
        data: [log, { ...log, type: 'site.auth.login_failure' }, { ...log, initiator_id: null }],
        next_cursor: 'opaque',
      }),
    )
    .mockResolvedValueOnce(Response.json(community))
    .mockResolvedValueOnce(Response.json({ object: 'list', data: [] }));
  const p = await tk.backfill(tkctx, null);
  expect(p.outcomes).toMatchObject([
    { kind: 'milestone_completed', at: '2026-12-18T08:00:00.000Z', externalId: member.id },
  ]);
  expect(p.fragments).toMatchObject([{ field: 'name', value: 'Ada', verified: false }]);
  expect(p.activities).toEqual([]);
  expect(JSON.stringify(p)).not.toMatch(/private|secret|@example/);
  expect(p.pieceStore).not.toHaveProperty('communityThrough');
  const next = await tk.backfill({ ...tkctx, now: () => '2026-12-19T12:25:00Z' }, p.nextCursor);
  // The log is read. Journey progress follows, from the beginning the first time.
  expect(next.nextCursor).toEqual({
    stage: 'milestones',
    from: 0,
    until: Date.parse(now),
    cursor: null,
  });
  expect(next.pieceStore?.communityThrough).toBe(Date.parse(now));
  const url = new URL(String(request.mock.calls[3]?.[0]));
  expect(url.searchParams.getAll('type')).toEqual(['journey.completed', 'milestone.completed']);
  expect(url.searchParams.get('created_at[lte]')).toBe(now);
  expect(url.searchParams.get('starting_after')).toBe('opaque');
  expect(url.searchParams.has('apiKey')).toBe(false);
});
const journey = {
  id: 'jour_SAMPLE000001',
  label: 'Onboarding',
  status: 'active',
  milestones: [
    { id: 'mile_SAMPLE000002', label: 'Say hello', sort_order: 2 },
    { id: 'mile_SAMPLE000001', label: 'Join a group', sort_order: 1 },
  ],
};
const achieved = {
  id: 'mach_SAMPLE000001',
  created_at: '2026-12-01T08:00:00Z',
  milestone_id: 'mile_SAMPLE000001',
  member_id: member.id,
  member,
};
/** Answer each path from a map, so a test need not follow the request order. */
function serve(pages: Record<string, unknown[]>) {
  request.mockImplementation(async (input) => {
    const path = new URL(String(input)).pathname.replace('/v1/', '');
    if (path === 'api_key') return Response.json(community);
    return Response.json(pages[path]?.shift() ?? { data: [] });
  });
}
it('falls back to a member name and shortens labels at whole characters', async () => {
  const prefix = 'a'.repeat(255);
  const label = `${prefix}🎓 graduation`;
  serve({
    activity_logs: [
      { data: [{ ...log, initiator: { ...member, display_name: ' \u00a0 ', name: 'June Hall' } }] },
    ],
    milestone_achievements: [{ data: [achieved] }],
    journeys: [
      { data: [{ ...journey, label, milestones: [{ id: achieved.milestone_id, label }] }] },
    ],
  });
  const activity = await tk.backfill(tkctx, null);
  expect(activity.fragments).toMatchObject([{ field: 'name', value: 'June Hall' }]);
  const page = await tk.backfill(tkctx, activity.nextCursor);
  expect(page.journeys).toMatchObject([{ name: prefix, milestones: [{ name: prefix }] }]);
});

it('keeps a zoneless Tightknit creation time at the UTC checkpoint', async () => {
  vi.stubEnv('TZ', 'America/Los_Angeles');
  try {
    serve({ activity_logs: [{ data: [{ ...log, created_at: '2026-12-19T12:00:00' }] }] });
    const page = await tk.backfill(tkctx, null);
    expect(page.outcomes).toMatchObject([{ key: log.id }]);
    expect(page.pieceStore?.communityThrough).toBe(Date.parse(now));
  } finally {
    vi.unstubAllEnvs();
  }
});
it('refuses an impossible Tightknit creation date', async () => {
  serve({ activity_logs: [{ data: [{ ...log, created_at: '2026-02-30T12:00:00Z' }] }] });
  await expect(tk.backfill(tkctx, null)).rejects.toThrow('Unexpected community activity response');
});
it('reads who finished which milestone, then who finished the journey, and nothing else about them', async () => {
  serve({
    journeys: [{ data: [journey] }, { data: [journey] }, { data: [journey] }],
    milestone_achievements: [
      {
        data: [
          achieved,
          { ...achieved, milestone_id: 'mile_DELETED00001' },
          { ...achieved, member: { ...member, is_deactivated: true } },
          { ...achieved, member: null },
        ],
        next_cursor: 'more',
      },
      { data: [] },
    ],
    journey_achievements: [
      { data: [{ ...achieved, id: 'joac_SAMPLE000001', journey_id: journey.id }] },
    ],
  });
  const start = { stage: 'milestones', from: 0, until: Date.parse(now), cursor: null } as const;
  const first = await tk.backfill(tkctx, start);
  expect(first.journeys).toEqual([
    {
      id: journey.id,
      name: 'Onboarding',
      milestones: [
        { id: 'mile_SAMPLE000001', name: 'Join a group' },
        { id: 'mile_SAMPLE000002', name: 'Say hello' },
      ],
    },
  ]);
  expect(first.journeyProgress).toEqual([
    {
      journeyId: journey.id,
      externalId: member.id,
      milestoneId: 'mile_SAMPLE000001',
      at: achieved.created_at,
    },
  ]);
  expect(first.fragments).toMatchObject([{ field: 'name', value: 'Ada', verified: false }]);
  expect(JSON.stringify(first)).not.toMatch(/@example|secret/);
  expect(first.nextCursor).toEqual({ ...start, cursor: 'more' });
  expect(first.pieceStore).not.toHaveProperty('journeysThrough');

  const second = await tk.backfill(tkctx, first.nextCursor);
  expect(second.nextCursor).toEqual({ ...start, stage: 'journeys' });
  const last = await tk.backfill(tkctx, second.nextCursor);
  expect(last.journeyProgress).toEqual([
    { journeyId: journey.id, externalId: member.id, at: achieved.created_at },
  ]);
  expect(last.nextCursor).toBeNull();
  expect(last.pieceStore?.journeysThrough).toBe(Date.parse(now));
  expect([first, second, last].map((p) => p.journeysThrough)).toEqual([undefined, undefined, now]);
});
it('continues journey progress where the last sync ended, and refuses a page token that repeats', async () => {
  serve({ milestone_achievements: [{ data: [], next_cursor: 'same' }] });
  const through = Date.parse('2026-12-19T11:45:00.000Z');
  const log = await tk.backfill({ ...tkctx, pieceStore: { journeysThrough: through } }, null);
  expect(log.nextCursor).toMatchObject({ stage: 'milestones', from: through - 300000 });
  const repeated = await tk.backfill(tkctx, { ...walk, cursor: 'same' });
  expect(repeated).toMatchObject({ nextCursor: null, optionalScopeFailure: expect.any(String) });
});
const walk = { stage: 'milestones', from: 0, until: 1, cursor: null } as const;
/** Refuse the journey lists with one status, and answer everything else. */
function refuseJourneys(status: number) {
  request.mockImplementation(async (input) => {
    const path = new URL(String(input)).pathname.replace('/v1/', '');
    if (path === 'api_key') return Response.json(community);
    return path === 'activity_logs'
      ? Response.json({ data: [] })
      : new Response('{}', { status, headers: { 'Retry-After': '60' } });
  });
}
async function refuseWith(body: string) {
  request.mockImplementation(async (input) =>
    String(input).endsWith('/api_key') ? Response.json(community) : new Response(body),
  );
  return walk;
}
it('keeps reading the activity log when the key cannot read journeys', async () => {
  refuseJourneys(403);
  const page = await tk.backfill({ ...tkctx, pieceStore: { communityThrough: 5 } }, walk);
  expect(page).toMatchObject({
    nextCursor: null,
    optionalScopeFailure: expect.stringContaining('access to journeys'),
  });
  // A whole answer in the wrong shape is no outage either.
  for (const body of ['[]', '<html>'])
    expect(await tk.backfill(tkctx, await refuseWith(body))).toMatchObject({ nextCursor: null });
  refuseJourneys(403);
  // Neither watermark moves, so a key that can read them later misses nothing.
  expect(page.pieceStore).toBeUndefined();
  expect(page.journeysThrough).toBeUndefined();
  expect(await tk.verify(tkctx)).toEqual({
    ok: false,
    details: { optionalScope: true },
    message: expect.stringContaining('access to journeys'),
  });
});
it('waits for a provider that is down or busy, and never calls that missing access', async () => {
  for (const status of [429, 503]) {
    refuseJourneys(status);
    await expect(tk.backfill(tkctx, walk)).rejects.toThrow();
    expect(await tk.verify(tkctx)).toMatchObject({ ok: false, details: { retryable: true } });
  }
  request.mockRejectedValue(new Error('reset'));
  expect(await tk.verify(tkctx)).toMatchObject({ details: { retryable: true } });
});
it('drops a journey page left over from before journeys were turned off', async () => {
  serve({});
  const page = await tk.backfill(
    { ...tkctx, config: { ...tkctx.config, selection: 'awards' } },
    walk,
  );
  expect(page.nextCursor).toBeNull();
  expect(page.pieceStore).toHaveProperty('communityThrough');
  expect(request.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual([
    '/v1/api_key',
    '/v1/activity_logs',
  ]);
});
it('checks access to journeys when the source follows them', async () => {
  serve({});
  expect(await tk.verify(tkctx)).toMatchObject({ ok: true });
  const paths = () =>
    request.mock.calls.map(([input]) => new URL(String(input)).pathname.replace('/v1/', ''));
  expect(paths()).toEqual(expect.arrayContaining(['journeys', 'milestone_achievements']));
  request.mockClear();
  await tk.verify({ ...tkctx, config: { ...tkctx.config, selection: 'awards' } });
  expect(paths()).toEqual(['api_key', 'activity_logs']);
});
it('selects award recipients, skips legacy duplicate badges and only uses email by permission', async () => {
  const recipient = { ...member, id: 'prof_SAMPLE000002' };
  request.mockResolvedValueOnce(Response.json(community)).mockResolvedValueOnce(
    Response.json({
      data: [
        { ...log, type: 'award.given', recipient, recipient_id: recipient.id },
        { ...log, type: 'badge.given' },
        { ...log, type: 'award.given', recipient_id: null },
      ],
    }),
  );
  const p = await tk.backfill(
    { ...tkctx, config: { ...tkctx.config, selection: 'awards', matchEmail: true } },
    null,
  );
  expect(p.outcomes).toMatchObject([{ kind: 'award_given', externalId: recipient.id }]);
  expect(p.nextCursor).toBeNull();
  expect(p.fragments).toContainEqual(expect.objectContaining({ field: 'email', verified: false }));
});
it('rejects a key for a different community before reading logs', async () => {
  request.mockResolvedValueOnce(Response.json({ community_name: 'Other' }));
  await expect(tk.backfill(tkctx, null)).rejects.toThrow('different community');
  expect(request).toHaveBeenCalledTimes(1);
});
const config = slack.configSchema.parse({
  teamId: 'T12345',
  appId: 'A12345',
  workflowId: 'Wf12345',
});
const ctx = context(config);
const row = {
  trace_id: 'Tr12345',
  created: Date.parse(now) * 1000,
  event_type: 'workflow_execution_result',
  source: 'slack',
  component_type: 'workflows',
  component_id: config.workflowId,
  payload: { exec_outcome: 'Error', actor: 'Uprivate', inputs: { token: 'private' } },
};
it('pins one Slack workflow and keeps only typed provider results with no actor or function inputs', async () => {
  request.mockResolvedValueOnce(
    Response.json({
      ok: true,
      activities: [
        { ...row, component_id: 'WfOther' },
        { ...row, source: 'developer' },
        { ...row, event_type: 'function_execution_output' },
        { ...row, team_id: 'T99999' },
        {
          ...row,
          event_type: 'workflow_step_started',
          payload: { current_step: 1, function_execution_id: 'Fx12345' },
        },
        {
          ...row,
          event_type: 'workflow_step_execution_result',
          payload: { ...row.payload, function_execution_id: 'Fx12345' },
        },
        row,
      ],
      response_metadata: { next_cursor: '' },
    }),
  );
  const p = await slack.backfill(ctx, null);
  expect(p.outcomes).toMatchObject([
    { step: 1, state: 'attempted' },
    { kind: 'workflow_step_execution_result', state: 'failed' },
    { kind: 'workflow_execution_result', state: 'failed' },
  ]);
  expect(JSON.stringify(p)).not.toMatch(/private|inputs|actor|token/);
  expect(p.fragments).toEqual([]);
  const url = new URL(String(request.mock.calls[0]?.[0]));
  expect(url.pathname).toBe('/api/apps.activities.list');
  expect(Object.fromEntries(url.searchParams)).toMatchObject({
    component_id: config.workflowId,
    team_id: config.teamId,
    app_id: config.appId,
    source: 'slack',
  });
  expect(request.mock.calls[0]?.[1]).toMatchObject({
    redirect: 'error',
    headers: { Authorization: 'Bearer service-secret' },
  });
});
it('keeps Slack microseconds including leading zeroes', async () => {
  const created = row.created - 995;
  request.mockResolvedValueOnce(Response.json({ ok: true, activities: [{ ...row, created }] }));
  expect((await slack.backfill(ctx, null)).outcomes).toMatchObject([
    { micros: created, at: '2026-12-19T11:59:59.999005Z' },
  ]);
});

it('honours throttles and fails closed on a Slack error or stalled cursor', async () => {
  request
    .mockResolvedValueOnce(new Response('', { status: 429, headers: { 'Retry-After': '123' } }))
    .mockResolvedValueOnce(Response.json({ ok: false, error: 'private' }))
    .mockResolvedValueOnce(
      Response.json({ ok: true, activities: [], response_metadata: { next_cursor: 'same' } }),
    );
  await expect(slack.backfill(ctx, null)).rejects.toEqual(new ConnectorRateLimitError(123));
  expect(await slack.verify(ctx)).toMatchObject({ ok: false });
  await expect(slack.backfill(ctx, { cursor: 'same', from: 1, until: 2 })).rejects.toThrow(
    'Unexpected',
  );
});

it('defers a rate limited workflow without waiting on response cleanup', async () => {
  const cancel = vi.fn(() => new Promise<void>(() => {}));
  request.mockResolvedValueOnce(
    new Response(new ReadableStream({ cancel }), {
      status: 429,
      headers: { 'Retry-After': '123' },
    }),
  );
  await expect(slack.backfill(ctx, null)).rejects.toMatchObject({ retryAfterSeconds: 123 });
  expect(cancel).toHaveBeenCalledOnce();
}, 1000);
