import { RoutingFilter } from '@ocmgr/core';
import type { TenantTx } from '@ocmgr/db';
import { beforeEach, expect, it, vi } from 'vitest';
import { resolveConnectionCredentials } from '../src/oauth.js';
import { assertDmDestinationIsTeam, connectionForRouting } from '../src/routing/destinations.js';
import { getRoutingRule } from '../src/routing/rules.js';
import type { TenantRunner } from '../src/routing/slack.js';
import {
  claimRoutingTest,
  claimUserTest,
  ruleTestMessage,
  sendRoutingTest,
  sendUserTest,
} from '../src/routing/test-send.js';
import {
  executeRoutingTest,
  prepareRoutingTest,
  runRoutingTest,
} from '../src/routing-test-service.js';

vi.mock('../src/oauth.js', () => ({ resolveConnectionCredentials: vi.fn() }));
vi.mock('../src/routing/destinations.js', () => ({
  assertDmDestinationIsTeam: vi.fn(),
  connectionForRouting: vi.fn(),
}));
vi.mock('../src/routing/rules.js', () => ({ getRoutingRule: vi.fn() }));
vi.mock('../src/routing/test-send.js', () => ({
  claimRoutingTest: vi.fn(),
  claimUserTest: vi.fn(),
  sendRoutingTest: vi.fn(),
  sendUserTest: vi.fn(),
  ruleTestMessage: vi.fn(() => ({ text: 'Rule sample', blocks: [] })),
  testMessage: vi.fn(() => ({ text: 'Preview', blocks: [] })),
}));
const tx = {} as TenantTx;
const transactions = vi.fn();
const run: TenantRunner = async (fn) => {
  transactions();
  return fn(tx);
};
const runtime = { actor: { type: 'user' as const }, connectorFor: vi.fn(), posterFor: vi.fn() };
const rule: Awaited<ReturnType<typeof getRoutingRule>> = {
  id: 'rule',
  name: 'Support',
  enabled: false,
  createdAt: '2026-12-01T12:00:00Z',
  updatedAt: '2026-12-01T12:00:00Z',
  deliveries: { sent: 0, pending: 0, failed: 0, skipped: 0 },
  filter: RoutingFilter.parse({ not_team: true }),
  eventTypes: [],
  destination: { kind: 'channel', connectionId: 'connection', channelId: 'C1' },
};
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getRoutingRule).mockResolvedValue(rule);
});

it('prepares a dry-run without claiming, resolving credentials or sending', async () => {
  expect(await prepareRoutingTest(run, { rule: 'name' })).toEqual({
    kind: 'rule',
    rule,
    claimed: false,
  });
  expect(transactions).toHaveBeenCalledTimes(1);
  expect(claimRoutingTest).not.toHaveBeenCalled();
  expect(resolveConnectionCredentials).not.toHaveBeenCalled();
  expect(sendRoutingTest).not.toHaveBeenCalled();
  expect(await prepareRoutingTest(run, { connectionId: 'connection', userId: 'U1' })).toEqual({
    kind: 'user',
    connectionId: 'connection',
    userId: 'U1',
    claimed: false,
  });
  expect(claimUserTest).not.toHaveBeenCalled();
  // …but the team gate the claim would apply is still asked.
  expect(assertDmDestinationIsTeam).toHaveBeenCalledWith(tx, 'connection', 'U1');
});
it('refuses a dry-run to somebody outside the team, as the send would', async () => {
  vi.mocked(assertDmDestinationIsTeam).mockRejectedValueOnce(new Error('not team'));
  await expect(
    prepareRoutingTest(run, { connectionId: 'connection', userId: 'U2' }),
  ).rejects.toThrow('not team');
  expect(claimUserTest).not.toHaveBeenCalled();
});
it('keeps the tool read and claim in one transaction and does not claim twice', async () => {
  const plan = await prepareRoutingTest(run, { rule: 'name' }, { claim: true });
  expect(transactions).toHaveBeenCalledTimes(1);
  expect(claimRoutingTest).toHaveBeenCalledWith(tx, 'rule');
  await executeRoutingTest(run, plan, runtime);
  expect(claimRoutingTest).toHaveBeenCalledTimes(1);
  expect(transactions).toHaveBeenCalledTimes(1);
  expect(sendRoutingTest).toHaveBeenCalledWith(
    rule,
    expect.objectContaining({ actor: runtime.actor, run }),
  );
});
it('claims an unclaimed plan only when executing and retains the missing-connection result', async () => {
  const plan = await prepareRoutingTest(run, { connectionId: 'connection', userId: 'U1' });
  await executeRoutingTest(run, plan, runtime);
  expect(claimUserTest).toHaveBeenCalledWith(tx, 'connection', 'U1');
  const wire = vi.mocked(sendUserTest).mock.calls[0]?.[1];
  expect(await wire?.posterFor('connection')).toEqual({
    skip: 'connection connection is not in this workspace',
  });
  expect(connectionForRouting).toHaveBeenCalledWith(tx, 'connection');
  expect(runtime.posterFor).not.toHaveBeenCalled();
});

it('runs the shared preview through the team gate and a rolled-back claim without sending', async () => {
  let rollbacks = 0;
  const previewRun: TenantRunner = async (fn) => {
    try {
      return await fn(tx);
    } catch (error) {
      if (typeof error === 'symbol') rollbacks++;
      throw error;
    }
  };
  vi.mocked(connectionForRouting).mockResolvedValue({
    id: 'connection',
    kind: 'slack',
    config: {},
  } as never);
  vi.mocked(resolveConnectionCredentials).mockResolvedValue({ token: 'fixture' });
  runtime.posterFor.mockReturnValue({ skip: 'No posting credentials' });
  const result = await runRoutingTest(
    previewRun,
    { connectionId: 'connection', userId: 'U1' },
    { ...runtime, dryRun: true },
  );
  expect(result).toMatchObject({
    dryRun: true,
    sent: false,
    wouldSend: false,
    userId: 'U1',
    preview: { text: 'Preview' },
  });
  expect(assertDmDestinationIsTeam).toHaveBeenCalledWith(tx, 'connection', 'U1');
  expect(claimUserTest).toHaveBeenCalledWith(tx, 'connection', 'U1');
  expect(rollbacks).toBe(1);
  expect(resolveConnectionCredentials).toHaveBeenCalledWith(
    previewRun,
    expect.any(Object),
    runtime.connectorFor,
    { dryRun: true },
  );
  expect(sendUserTest).not.toHaveBeenCalled();
  expect(sendRoutingTest).not.toHaveBeenCalled();

  const sample = await runRoutingTest(previewRun, { rule: 'rule' }, { ...runtime, dryRun: true });
  expect(sample.preview?.text).toBe('Rule sample');
  expect(ruleTestMessage).toHaveBeenCalledWith(rule, expect.any(Date));
  expect(rollbacks).toBe(2);
  vi.mocked(getRoutingRule).mockResolvedValueOnce({
    ...rule,
    destination: { kind: 'user', connectionId: 'connection', userId: 'U2' },
  });
  vi.mocked(assertDmDestinationIsTeam).mockRejectedValueOnce(new Error('no longer staff'));
  await expect(
    runRoutingTest(previewRun, { rule: 'rule' }, { ...runtime, dryRun: true }),
  ).rejects.toThrow('no longer staff');
  expect(claimRoutingTest).toHaveBeenCalledTimes(1);
  expect(sendRoutingTest).not.toHaveBeenCalled();
});
