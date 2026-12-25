import type { TenantDb } from '@ocmgr/db';
import { expect, it, vi } from 'vitest';
import { directContext, type ToolContext } from '../src/context.js';
import { QueueStatusView } from '../src/schemas/operations.js';
import { get_ops_status } from '../src/tools/operations.js';

it('requests connection diagnostics for the MCP caller’s workspace and preserves the breakdown', async () => {
  const workspaceId = '00000000-0000-4000-8000-000000000001';
  const queue = {
    installed: true,
    status: 'queue_failing',
    reasons: [],
    canaryAgeSeconds: 60,
    piecesCanaryAgeSeconds: 60,
    oldestRunnableSeconds: null,
    longActiveJobs: 0,
    deadLetters: 2,
    failingQueues: [],
    states: [],
    deadLettersByQueue: [
      {
        queue: 'piece.poll',
        total: 2,
        last24Hours: 1,
        oldestSeconds: 90_000,
        connections: [
          {
            connectionId: '10000000-0000-4000-8000-000000000001',
            total: 2,
            last24Hours: 1,
            oldestSeconds: 90_000,
          },
        ],
      },
    ],
  };
  const queueOps = vi.fn().mockResolvedValue(queue);
  const context = {
    adminEnabled: true,
    workspaceId,
    queueOps,
    run: vi.fn().mockResolvedValue({}),
  } as unknown as ToolContext;
  const result = await get_ops_status.handler(context, {});
  expect(queueOps).toHaveBeenCalledExactlyOnceWith(workspaceId);
  expect(QueueStatusView.parse(result.queue)).toEqual(queue);
});

it('exposes instance judgment totals through the admin ops surface', async () => {
  const totals = {
    month: '2026-10',
    calls: 15,
    refunded: 6,
    optedOutWorkspaces: 1,
    match: { calls: 10, refunded: 5 },
    tone: { calls: 5, refunded: 1 },
  };
  const instanceJudgmentUsage = vi.fn().mockResolvedValue(totals);
  const context = {
    adminEnabled: true,
    run: vi.fn().mockResolvedValue({}),
    instanceJudgmentUsage,
  } as unknown as ToolContext;
  const result = await get_ops_status.handler(context, {});
  expect(result.instanceJudgment).toEqual(totals);
  expect(instanceJudgmentUsage).toHaveBeenCalledOnce();
  expect(JSON.stringify(result.instanceJudgment)).not.toContain('workspaceId');
});

/*
 * A delivery service with a URL and no key makes the client factory throw.
 * `get_ops_status` must report `delivery: {ok: false, detail}` and continue,
 * as `ocmgr jobs status` does, so the rest of the health report stays readable.
 */
it('reports a misconfigured delivery service instead of failing the whole read', async () => {
  const context = {
    adminEnabled: true,
    run: vi.fn().mockResolvedValue({}),
    eventsClient: () => {
      throw new Error('OUTPOST_URL is set but OUTPOST_API_KEY is not');
    },
  } as unknown as ToolContext;
  const result = await get_ops_status.handler(context, {});
  expect(result.events.delivery).toMatchObject({
    ok: false,
    detail: expect.stringContaining('OUTPOST_API_KEY'),
  });
});

/*
 * The totals are instance-wide, so only the instance operator
 * reads them. A stdio server (started at a terminal holding DATABASE_URL) says
 * so; the hosted REST and MCP surfaces build their context without it, and a
 * workspace admin there gets `null`, not aggregates about other tenants.
 */
it('gives instance totals to the operator context only', async () => {
  const sweeper = vi.fn().mockResolvedValue([
    {
      match_calls: '10',
      match_refunded: '5',
      tone_calls: '5',
      tone_refunded: '1',
      opted_out: '1',
    },
  ]);
  const db = { sweeper } as unknown as TenantDb;
  const workspaceId = '00000000-0000-4000-8000-000000000001';
  const hosted = directContext({ db, workspaceId, adminEnabled: true });
  expect(hosted.instanceOperator).toBeUndefined();
  expect(hosted.instanceJudgmentUsage).toBeUndefined();
  const operator = directContext({ db, workspaceId, adminEnabled: true, instanceOperator: true });
  expect(operator.instanceOperator).toBe(true);
  expect(await operator.instanceJudgmentUsage?.()).toMatchObject({
    calls: 15,
    refunded: 6,
    optedOutWorkspaces: 1,
    match: { calls: 10, refunded: 5 },
    tone: { calls: 5, refunded: 1 },
  });
  expect(sweeper).toHaveBeenCalledOnce();
  const result = await get_ops_status.handler(
    { ...hosted, run: vi.fn().mockResolvedValue({}) } as ToolContext,
    {},
  );
  expect(result.instanceJudgment).toBeNull();
});

/*
 * What a stdio server actually binds: the operator flag, and no admin scope.
 * `get_ops_status` is refused there before anything is read, so the totals
 * reach a person through `ocmgr jobs status` only — which is what the tool and
 * schema descriptions say, rather than naming stdio as a reader.
 */
it('refuses get_ops_status over a stdio-shaped context, totals and all', async () => {
  const sweeper = vi.fn();
  const db = { sweeper } as unknown as TenantDb;
  const stdio = directContext({
    db,
    workspaceId: '00000000-0000-4000-8000-000000000001',
    instanceOperator: true,
    writeEnabled: true,
  });
  await expect(get_ops_status.handler(stdio, {})).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(sweeper).not.toHaveBeenCalled();
  expect(get_ops_status.description).not.toContain('stdio server at their own terminal');
});

for (const mode of ['self-hosted', 'hosted flag', 'polar billing'] as const)
  it(`scopes installation diagnostics for ${mode}`, async () => {
    const hosted = mode !== 'self-hosted';
    vi.stubEnv('OCMGR_HOSTED', mode === 'hosted flag' ? '1' : '0');
    try {
      const queueOps = vi.fn(async () => ({ installed: true }));
      const health = vi.fn(async () => ({ ok: true }));
      const instanceJudgmentUsage = vi.fn(async () => ({ calls: 7 }));
      const run = vi.fn().mockResolvedValue({});
      const ctx = {
        adminEnabled: true,
        billingMode: mode === 'polar billing' ? 'polar' : 'off',
        workspaceId: 'w',
        queueOps,
        eventsClient: () => ({ health }),
        instanceJudgmentUsage,
        run,
      } as unknown as ToolContext;
      const result = await get_ops_status.handler(ctx, {});
      if (hosted) {
        expect(result).toMatchObject({
          queue: null,
          events: { delivery: null },
          backups: { known: false, last: null, lastRestoreTest: null },
          instanceJudgment: null,
        });
        expect(queueOps).not.toHaveBeenCalled();
        expect(health).not.toHaveBeenCalled();
        expect(instanceJudgmentUsage).not.toHaveBeenCalled();
        expect(run).toHaveBeenCalledTimes(3);
      } else {
        expect(queueOps).toHaveBeenCalledOnce();
        expect(health).toHaveBeenCalledOnce();
        expect(instanceJudgmentUsage).toHaveBeenCalledOnce();
        expect(run).toHaveBeenCalledTimes(4);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
