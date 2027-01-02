/**
 * CLI calls share validation and dry-run behaviour with their tools.
 *
 * Routing and card dry runs delegate to the shared send services, carrying
 * the selected user/email/activity and preserving service refusals. The engine
 * tests own team checks, activity validation, cooldown rollback and
 * no-post assertions.
 *
 * A bare `--team-domains` is refused because an unset shell variable can
 * produce it accidentally; `--clear-team-domains` explicitly clears the list.
 */
import { RequestRefusedError } from '@ocmgr/engine';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { commandRoot } from '../src/command-root.js';
import { registerJudgment } from '../src/commands/judgment.js';
import * as labels from '../src/commands/labels.js';
import { registerMembers } from '../src/commands/members.js';
import { registerWorkspaceSettings } from '../src/commands/organisations.js';
import { registerRouting } from '../src/commands/routing.js';

const mocks = vi.hoisted(() => ({
  assertDmDestinationIsTeam: vi.fn(),
  slackUserIdForEmail: vi.fn(),
  loadMemberCard: vi.fn(),
  sendMemberCard: vi.fn(),
  runRoutingTest: vi.fn(),
  setWorkspaceSettings: vi.fn(),
  checkMemberToAgent: vi.fn(),
  checkMemberToSubscription: vi.fn(),
  tenant: vi.fn(),
  close: vi.fn(),
}));
vi.mock('@ocmgr/engine', async (original) => ({
  ...(await original<typeof import('@ocmgr/engine')>()),
  connectionForRouting: vi.fn(async () => ({ id: CONNECTION, kind: 'slack-export', config: {} })),
  resolveConnectionCredentials: vi.fn(async () => ({})),
  assertDmDestinationIsTeam: mocks.assertDmDestinationIsTeam,
  slackUserIdForEmail: mocks.slackUserIdForEmail,
  loadMemberCard: mocks.loadMemberCard,
  sendMemberCard: mocks.sendMemberCard,
  runRoutingTest: mocks.runRoutingTest,
  setWorkspaceSettings: mocks.setWorkspaceSettings,
  workspaceLogoView: vi.fn(async () => ({ source: null, foundFrom: null })),
  checkMemberToAgent: mocks.checkMemberToAgent,
  checkMemberToSubscription: mocks.checkMemberToSubscription,
}));
vi.mock('../src/context.js', async (original) => ({
  ...(await original<typeof import('../src/context.js')>()),
  openHandles: () => ({ db: { tenant: mocks.tenant }, close: mocks.close }),
}));

const WS = '00000000-0000-4000-8000-000000000001';
const CONNECTION = '00000000-0000-4000-8000-000000000002';

beforeEach(() => {
  vi.resetAllMocks();
  mocks.tenant.mockImplementation((_ws: string, fn: (tx: unknown) => unknown) => fn({}));
});
afterEach(() => {
  process.exitCode = undefined;
  vi.restoreAllMocks();
});

async function run(...args: string[]) {
  const program = commandRoot();
  registerJudgment(program);
  labels.registerLabels(program);
  registerMembers(program);
  registerRouting(program);
  registerWorkspaceSettings(program);
  const stderr: string[] = [];
  const stdout: string[] = [];
  vi.spyOn(process.stderr, 'write').mockImplementation((t) => {
    stderr.push(String(t));
    return true;
  });
  vi.spyOn(process.stdout, 'write').mockImplementation((t) => {
    stdout.push(String(t));
    return true;
  });
  await program.parseAsync(['--json', '--workspace', WS, ...args], { from: 'user' });
  return { stdout: stdout.join(''), stderr: stderr.join(''), exit: process.exitCode };
}

it('routing test --user forwards dry-run to the shared service and preserves its refusal', async () => {
  mocks.runRoutingTest.mockRejectedValue(
    Object.assign(new Error('U0STRANGER is not on your team'), { name: 'Refused' }),
  );
  const refused = await run(
    'routing',
    'test',
    '--user',
    'U0STRANGER',
    '--connection',
    CONNECTION,
    '--dry-run',
  );
  expect(mocks.runRoutingTest).toHaveBeenCalledWith(
    expect.any(Function),
    { connectionId: CONNECTION, userId: 'U0STRANGER' },
    expect.objectContaining({ dryRun: true }),
  );
  expect(refused.stdout).toBe('');
  expect(refused.exit).not.toBe(0);

  mocks.runRoutingTest.mockResolvedValue({
    sent: false,
    dryRun: true,
    wouldSend: false,
    reason: 'No posting credentials',
    preview: {},
    userId: 'U0TEAM',
    channelId: '',
  });
  process.exitCode = undefined;
  const allowed = await run(
    'routing',
    'test',
    '--user',
    'U0TEAM',
    '--connection',
    CONNECTION,
    '--dry-run',
  );
  expect(JSON.parse(allowed.stdout)).toMatchObject({
    wouldSend: false,
    reason: expect.any(String),
    preview: expect.any(Object),
    userId: 'U0TEAM',
    dryRun: true,
  });
});

it('members send-card --user --dry-run is refused for somebody outside the team', async () => {
  const MEMBER = '00000000-0000-4000-8000-000000000003';
  mocks.sendMemberCard.mockRejectedValue(new RequestRefusedError('USAGE', 'not on your team'));
  const refused = await run(
    'members',
    'send-card',
    MEMBER,
    '--connection',
    CONNECTION,
    '--user',
    'U0STRANGER',
    '--dry-run',
  );
  expect(mocks.sendMemberCard).toHaveBeenCalledWith(
    expect.objectContaining({
      memberId: MEMBER,
      connectionId: CONNECTION,
      userId: 'U0STRANGER',
      dryRun: true,
    }),
    expect.any(Object),
  );
  expect(refused.stdout).toBe('');
  expect(refused.exit).not.toBe(0);

  mocks.sendMemberCard.mockResolvedValue({
    sent: false,
    dryRun: true,
    userId: 'U0TEAM',
    wouldSend: true,
    preview: {},
  });
  process.exitCode = undefined;
  const allowed = await run(
    'members',
    'send-card',
    MEMBER,
    '--connection',
    CONNECTION,
    '--user',
    'U0TEAM',
    '--dry-run',
  );
  expect(JSON.parse(allowed.stdout)).toMatchObject({ dryRun: true, userId: 'U0TEAM' });
});

it('members send-agent --dry-run checks a subscription as a terminal and sends nothing', async () => {
  const MEMBER = '00000000-0000-4000-8000-000000000004';
  mocks.checkMemberToSubscription.mockResolvedValue({ memberId: MEMBER });
  const r = await run(
    'members',
    'send-agent',
    MEMBER,
    '--destination',
    'sub_abc',
    '--note',
    'look',
    '--dry-run',
  );
  // null: a terminal may name any subscription, and the same checks a real
  // send makes decide whether this one could go.
  expect(mocks.checkMemberToSubscription).toHaveBeenCalledWith(
    {},
    { memberId: MEMBER, destinationId: 'sub_abc' },
    null,
  );
  expect(mocks.checkMemberToAgent).not.toHaveBeenCalled();
  expect(JSON.parse(r.stdout)).toEqual({
    dryRun: true,
    memberId: MEMBER,
    destinationId: 'sub_abc',
  });

  mocks.checkMemberToSubscription.mockRejectedValue(
    new Error('this member was sent less than a minute ago'),
  );
  process.exitCode = undefined;
  const held = await run('members', 'send-agent', MEMBER, '--destination', 'sub_abc', '--dry-run');
  expect(held.stdout).toBe('');
  expect(held.exit).not.toBe(0);
});

it('segments fields --group outside the vocabulary is USAGE, before the database', async () => {
  const r = await run('segments', 'fields', '--group', 'contacts');
  expect(JSON.parse(r.stderr).error.code).toBe('USAGE');
  expect(r.exit).toBe(2);
  expect(mocks.tenant).not.toHaveBeenCalled();
});

it('segments update --pin --unpin is refused rather than silently unpinning', async () => {
  const r = await run('segments', 'update', 'champions', '--pin', '--unpin');
  expect(JSON.parse(r.stderr).error.code).toBe('USAGE');
  expect(r.exit).toBe(2);
  expect(mocks.tenant).not.toHaveBeenCalled();
});

it('workspace settings set --team-domains with no domains is refused; --clear-team-domains clears', async () => {
  mocks.setWorkspaceSettings.mockResolvedValue({ teamDomains: [] });
  const bare = await run('workspace', 'settings', 'set', '--team-domains');
  expect(JSON.parse(bare.stderr).error).toMatchObject({ code: 'USAGE' });
  expect(JSON.parse(bare.stderr).error.hint).toContain('--clear-team-domains');
  expect(bare.exit).toBe(2);
  expect(mocks.setWorkspaceSettings).not.toHaveBeenCalled();

  process.exitCode = undefined;
  const both = await run(
    'workspace',
    'settings',
    'set',
    '--team-domains',
    'acme.io',
    '--clear-team-domains',
  );
  expect(JSON.parse(both.stderr).error.code).toBe('USAGE');
  expect(mocks.setWorkspaceSettings).not.toHaveBeenCalled();

  process.exitCode = undefined;
  const r = await run('workspace', 'settings', 'set', '--clear-team-domains');
  expect(r.exit).toBeUndefined();
  expect(mocks.setWorkspaceSettings.mock.calls[0]?.[1]).toMatchObject({ teamDomains: [] });

  // …and a list is still a list, ending at the next flag.
  mocks.setWorkspaceSettings.mockClear();
  await run('workspace', 'settings', 'set', '--team-domains', 'acme.io', '--reply-sla-hours', '4');
  expect(mocks.setWorkspaceSettings.mock.calls[0]?.[1]).toMatchObject({
    teamDomains: ['acme.io'],
    replySlaHours: 4,
  });

  // A window past a year is USAGE before the database.
  mocks.setWorkspaceSettings.mockClear();
  process.exitCode = undefined;
  const long = await run('workspace', 'settings', 'set', '--reply-sla-hours', '8761');
  expect(JSON.parse(long.stderr).error.code).toBe('USAGE');
  expect(long.exit).toBe(2);
  expect(mocks.setWorkspaceSettings).not.toHaveBeenCalled();
  await run('workspace', 'settings', 'set', '--reply-sla-hours', '8760');
  expect(mocks.setWorkspaceSettings.mock.calls[0]?.[1]).toMatchObject({ replySlaHours: 8760 });
});

it('queues deferred segments after a reply-window-only save, except on a dry run', async () => {
  const queue = vi.spyOn(labels, 'queueDeferredSegments').mockResolvedValue(undefined);
  const args = ['workspace', 'settings', 'set', '--reply-sla-hours', '8'];
  await run(...args, '--dry-run');
  expect(queue).not.toHaveBeenCalled();
  await run(...args);
  expect(queue).toHaveBeenCalledExactlyOnceWith(expect.anything(), WS);
});

it('judgment list --limit that is not a positive integer is USAGE, before the database', async () => {
  for (const limit of ['abc', '0', '2.5']) {
    process.exitCode = undefined;
    const r = await run('judgment', 'list', '--limit', limit);
    expect(JSON.parse(r.stderr).error.code).toBe('USAGE');
    expect(r.exit).toBe(2);
  }
  expect(mocks.tenant).not.toHaveBeenCalled();
});

it('send-card forwards email/activity and both retry inputs through the shared schema', async () => {
  const member = '00000000-0000-4000-8000-000000000003';
  const activity = '00000000-0000-4000-8000-000000000004';
  const event = '00000000-0000-4000-8000-000000000005';
  mocks.sendMemberCard.mockResolvedValue({ sent: true });
  const result = await run(
    'members',
    'send-card',
    member,
    '--connection',
    CONNECTION,
    '--user-email',
    'colleague@example.com',
    '--activity',
    activity,
    '--event-id',
    event,
    '--idempotency-key',
    'workflow',
  );
  expect(JSON.parse(result.stdout)).toEqual({ sent: true });
  expect(mocks.sendMemberCard).toHaveBeenCalledWith(
    expect.objectContaining({
      memberId: member,
      connectionId: CONNECTION,
      userEmail: 'colleague@example.com',
      activityId: activity,
      event_id: event,
      idempotency_key: 'workflow',
    }),
    expect.any(Object),
  );
});

it('send-card dry-run resolves only team email and validates selected activity without sending', async () => {
  const member = '00000000-0000-4000-8000-000000000003';
  const activity = '00000000-0000-4000-8000-000000000004';
  const args = [
    'members',
    'send-card',
    member,
    '--connection',
    CONNECTION,
    '--user-email',
    'colleague@example.com',
    '--activity',
    activity,
    '--dry-run',
  ];
  mocks.sendMemberCard.mockRejectedValueOnce(
    new RequestRefusedError('USAGE', 'No team member has that email'),
  );
  const denied = await run(...args);
  expect(JSON.parse(denied.stderr).error.code).toBe('USAGE');
  expect(mocks.sendMemberCard).toHaveBeenCalledWith(
    expect.objectContaining({
      memberId: member,
      connectionId: CONNECTION,
      userEmail: 'colleague@example.com',
      activityId: activity,
      dryRun: true,
    }),
    expect.any(Object),
  );
  process.exitCode = undefined;
  mocks.sendMemberCard.mockResolvedValue({
    sent: false,
    dryRun: true,
    userId: 'U0TEAM',
    wouldSend: true,
    preview: {},
  });
  const allowed = await run(...args);
  expect(JSON.parse(allowed.stdout)).toMatchObject({
    dryRun: true,
    userId: 'U0TEAM',
    sent: false,
    wouldSend: true,
  });
  // Email, activity and team checks belong to the shared send service.
  expect(mocks.slackUserIdForEmail).not.toHaveBeenCalled();
  expect(mocks.loadMemberCard).not.toHaveBeenCalled();
  expect(mocks.sendMemberCard).toHaveBeenCalledWith(
    expect.objectContaining({
      memberId: member,
      connectionId: CONNECTION,
      userEmail: 'colleague@example.com',
      activityId: activity,
      dryRun: true,
    }),
    expect.any(Object),
  );
});
