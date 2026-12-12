/**
 * `organisations send-card`, `organisations send-agent` and
 * `members send-agent --activity` under `--dry-run`: the same checks the real
 * send makes, as a terminal, and nothing posted, fired or claimed.
 */
import { RequestRefusedError } from '@ocmgr/engine';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { commandRoot } from '../src/command-root.js';
import { registerMembers } from '../src/commands/members.js';
import { registerOrganisations } from '../src/commands/organisations.js';

const mocks = vi.hoisted(() => ({
  assertDmDestinationIsTeam: vi.fn(),
  slackUserIdForEmail: vi.fn(),
  sendableOrganisation: vi.fn(),
  sendOrganisationCard: vi.fn(),
  sendMemberCard: vi.fn(),
  checkOrganisationToAgent: vi.fn(),
  checkOrganisationToSubscription: vi.fn(),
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
  sendableOrganisation: mocks.sendableOrganisation,
  sendOrganisationCard: mocks.sendOrganisationCard,
  sendMemberCard: mocks.sendMemberCard,
  checkOrganisationToAgent: mocks.checkOrganisationToAgent,
  checkOrganisationToSubscription: mocks.checkOrganisationToSubscription,
  checkMemberToAgent: mocks.checkMemberToAgent,
  checkMemberToSubscription: mocks.checkMemberToSubscription,
}));
vi.mock('../src/context.js', async (original) => ({
  ...(await original<typeof import('../src/context.js')>()),
  openHandles: () => ({ db: { tenant: mocks.tenant }, close: mocks.close }),
}));

const WS = '00000000-0000-4000-8000-000000000001';
const CONNECTION = '00000000-0000-4000-8000-000000000002';
const ORG = '00000000-0000-4000-8000-000000000003';
const MEMBER = '00000000-0000-4000-8000-000000000004';
const ACTIVITY = '00000000-0000-4000-8000-000000000005';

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
  registerMembers(program);
  registerOrganisations(program);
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

it('organisations send-card --dry-run checks the organisation and the team gate, and posts nothing', async () => {
  mocks.sendOrganisationCard.mockResolvedValue({
    dryRun: true,
    sent: false,
    wouldSend: false,
    reason: 'No posting credentials',
    organisationId: ORG,
    channelId: '',
    userId: 'U0TEAM',
  });
  const r = await run(
    'organisations',
    'send-card',
    'domain:acme.io',
    '--connection',
    CONNECTION,
    '--user',
    'U0TEAM',
    '--dry-run',
  );
  expect(mocks.sendOrganisationCard).toHaveBeenCalledWith(
    expect.objectContaining({
      organisation: 'domain:acme.io',
      connectionId: CONNECTION,
      userId: 'U0TEAM',
      dryRun: true,
    }),
    expect.any(Object),
  );
  expect(JSON.parse(r.stdout)).toMatchObject({
    dryRun: true,
    wouldSend: false,
    reason: expect.any(String),
    organisationId: ORG,
    channelId: '',
    userId: 'U0TEAM',
  });

  // A staff-only organisation is refused by the dry run as by the send.
  mocks.sendOrganisationCard.mockRejectedValue(
    new RequestRefusedError('USAGE', 'Only your own team is in StaffCo'),
  );
  process.exitCode = undefined;
  const refused = await run(
    'organisations',
    'send-card',
    'domain:staff.io',
    '--connection',
    CONNECTION,
    '--channel',
    'C0123',
    '--dry-run',
  );
  expect(refused.stdout).toBe('');
  expect(refused.exit).not.toBe(0);
});

it('organisations send-card needs exactly one destination', async () => {
  const r = await run('organisations', 'send-card', ORG, '--connection', CONNECTION);
  expect(JSON.parse(r.stderr).error.code).toBe('USAGE');
  expect(mocks.tenant).not.toHaveBeenCalled();
});

it('organisations send-agent --dry-run checks a subscription as a terminal and sends nothing', async () => {
  mocks.checkOrganisationToSubscription.mockResolvedValue({ organisation: { id: ORG } });
  const r = await run(
    'organisations',
    'send-agent',
    'domain:acme.io',
    '--destination',
    'sub_abc',
    '--note',
    'brief me',
    '--dry-run',
  );
  expect(mocks.checkOrganisationToSubscription).toHaveBeenCalledWith(
    {},
    { organisation: 'domain:acme.io', destinationId: 'sub_abc' },
    null,
  );
  expect(mocks.checkOrganisationToAgent).not.toHaveBeenCalled();
  expect(JSON.parse(r.stdout)).toEqual({
    dryRun: true,
    organisationId: ORG,
    destinationId: 'sub_abc',
  });

  mocks.checkOrganisationToAgent.mockResolvedValue({ organisation: { id: ORG } });
  const routine = await run(
    'organisations',
    'send-agent',
    ORG,
    '--destination',
    'cr_abc',
    '--dry-run',
  );
  expect(mocks.checkOrganisationToAgent).toHaveBeenCalledWith(
    {},
    { organisation: ORG, destinationId: 'cr_abc' },
  );
  expect(JSON.parse(routine.stdout)).toMatchObject({ dryRun: true, organisationId: ORG });
});

it('members send-agent --activity checks the activity with the member', async () => {
  mocks.checkMemberToAgent.mockResolvedValue({ memberId: MEMBER });
  const r = await run(
    'members',
    'send-agent',
    MEMBER,
    '--destination',
    'cr_abc',
    '--activity',
    ACTIVITY,
    '--dry-run',
  );
  expect(mocks.checkMemberToAgent).toHaveBeenCalledWith(
    {},
    { memberId: MEMBER, destinationId: 'cr_abc', activityId: ACTIVITY },
  );
  expect(JSON.parse(r.stdout)).toEqual({
    dryRun: true,
    memberId: MEMBER,
    activityId: ACTIVITY,
    destinationId: 'cr_abc',
  });
  process.exitCode = undefined;
  const bad = await run(
    'members',
    'send-agent',
    MEMBER,
    '--destination',
    'cr_abc',
    '--activity',
    'not-a-uuid',
    '--dry-run',
  );
  expect(JSON.parse(bad.stderr).error.code).toBe('USAGE');
});

it('send-card --dry-run refuses a person’s id given as the channel, for members and organisations', async () => {
  const refusal = new RequestRefusedError('USAGE', 'Channel names a person or a direct message');
  mocks.sendOrganisationCard.mockRejectedValue(refusal);
  mocks.sendMemberCard.mockRejectedValue(refusal);
  for (const args of [
    ['organisations', 'send-card', ORG],
    ['members', 'send-card', MEMBER],
  ]) {
    process.exitCode = undefined;
    const r = await run(...args, '--connection', CONNECTION, '--channel', 'U0CARL', '--dry-run');
    expect(JSON.parse(r.stderr).error.code).toBe('USAGE');
    expect(JSON.parse(r.stderr).error.message).toMatch(/person or a direct message/);
    expect(r.stdout).toBe('');
  }
  for (const send of [mocks.sendMemberCard, mocks.sendOrganisationCard])
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ channelId: 'U0CARL', dryRun: true }),
      expect.any(Object),
    );
  expect(mocks.sendableOrganisation).not.toHaveBeenCalled();
  expect(mocks.assertDmDestinationIsTeam).not.toHaveBeenCalled();
});
