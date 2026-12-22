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
    { kind: 'milestone_completed', at: log.occurred_at, externalId: member.id },
  ]);
  expect(p.fragments).toMatchObject([{ field: 'name', value: 'Ada', verified: false }]);
  expect(p.activities).toEqual([]);
  expect(JSON.stringify(p)).not.toMatch(/private|secret|@example/);
  expect(p.pieceStore).not.toHaveProperty('communityThrough');
  const next = await tk.backfill({ ...tkctx, now: () => '2026-12-19T12:25:00Z' }, p.nextCursor);
  expect(next.nextCursor).toBeNull();
  expect(next.pieceStore?.communityThrough).toBe(Date.parse(now));
  const url = new URL(String(request.mock.calls[3]?.[0]));
  expect(url.searchParams.getAll('type')).toEqual(['journey.completed', 'milestone.completed']);
  expect(url.searchParams.get('created_at[lte]')).toBe(now);
  expect(url.searchParams.get('starting_after')).toBe('opaque');
  expect(url.searchParams.has('apiKey')).toBe(false);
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
