import { Command } from 'commander';
import { beforeEach, expect, it, vi } from 'vitest';
import { registerAdmin } from '../src/commands/admin.js';
import { registerJobs } from '../src/commands/jobs.js';
import { registerMembers } from '../src/commands/members.js';
import { registerNotes } from '../src/commands/notes.js';
import { withResources } from '../src/resources.js';

const mocks = vi.hoisted(() => ({
  poolClose: vi.fn(),
  dependentClose: vi.fn(),
  acquire: vi.fn(),
  work: vi.fn(),
}));
vi.mock('@ocmgr/connectors', () => ({}));
vi.mock('@ocmgr/db', () => ({ schema: { SOURCE_KINDS: [], OBSERVATION_FIELDS: [] } }));
// `jobs status` reads the events backlog; the real module builds SQL over the
// schema mocked out above at import time, so it is stubbed with it.
vi.mock('@ocmgr/events', () => ({ eventCounts: vi.fn() }));
// Activity reads use MCP's runtime schemas. These cleanup tests exercise
// activity tagging only; loading the catalogue would require the real engine
// and database schemas that this file deliberately replaces.
vi.mock('@ocmgr/mcp', () => ({}));
vi.mock('@ocmgr/engine', () => ({
  MEMBER_SORTS: [],
  MEMBER_INCLUDES: [],
  MEMBER_FIELD_GROUPS: [],
  AddNoteInput: { parse: (value: unknown) => value },
  tagActivity: mocks.work,
  addNoteWithMentions: mocks.work,
}));
vi.mock('@ocmgr/jobs', () => ({
  DEAD_LETTER_QUEUE: 'dead',
  retryDeadLetters: mocks.work,
  purgeDeadLetters: mocks.work,
}));
vi.mock('../src/context.js', () => ({
  databaseUrl: () => 'postgres://localhost/test',
  requireWorkspace: () => 'workspace',
  openHandles: () => ({
    pool: {},
    db: { tenant: (_ws: string, run: (tx: object) => unknown) => run({}) },
    close: mocks.poolClose,
  }),
}));
vi.mock('../src/errors.js', () => ({ CliError: class extends Error {} }));
vi.mock('../src/connectors.js', () => ({ CONNECTOR_KINDS: [] }));
vi.mock('../src/system/workspace.js', () => ({}));
vi.mock('../src/system/auth.js', () => ({
  AdminEmail: { parse: (value: string) => value },
  AdminRole: { parse: (value: string) => value },
  authEnv: () => ({}),
  openAuth: mocks.acquire,
  createAdminUser: mocks.work,
}));
vi.mock('../src/note-mentions.js', () => ({ noteMentionsFor: mocks.acquire }));
vi.mock('../src/worker.js', () => ({
  buildWorker: mocks.acquire,
  createRelabelRouter: mocks.acquire,
}));
vi.mock('../src/commands/pipeline.js', () => ({ positiveInt: () => undefined }));
vi.mock('../src/commands/shared.js', () => ({
  isDryRunRollback: () => false,
  withOutput:
    (action: (...args: unknown[]) => Promise<void>) =>
    async (...args: unknown[]) =>
      action(
        { note: vi.fn(), result: vi.fn() },
        (args.at(-1) as Command).optsWithGlobals(),
        ...args.slice(0, -2),
      ),
}));

beforeEach(() => {
  vi.resetAllMocks();
  mocks.acquire.mockImplementation(() => ({
    close: mocks.dependentClose,
    worker: { start: async () => {}, stop: mocks.dependentClose, boss: {} },
  }));
  mocks.work.mockResolvedValue({ changed: false, created: true });
});

const commands = [
  { name: 'jobs retry', register: registerJobs, args: ['jobs', 'retry'] },
  { name: 'jobs purge', register: registerJobs, args: ['jobs', 'purge', '--dead'] },
  { name: 'activity tag', register: registerMembers, args: ['activity', 'tag', 'event', 'tag'] },
  {
    name: 'notes add',
    register: registerNotes,
    args: ['notes', 'add', 'member', 'member', '--body', 'note', '--request-id', 'request'],
  },
  {
    name: 'admin user create',
    register: registerAdmin,
    args: ['admin', 'user', 'create', '--email', 'owner@example.test'],
  },
];
async function run(command: (typeof commands)[number]) {
  const program = new Command();
  program.command('segments');
  command.register(program);
  await program.parseAsync(command.args, { from: 'user' });
}

it.each(commands)('$name releases its pool when dependency acquisition fails', async (command) => {
  const failure = new Error('acquisition');
  mocks.acquire.mockImplementation(() => {
    throw failure;
  });
  await expect(run(command)).rejects.toBe(failure);
  expect(mocks.poolClose).toHaveBeenCalledOnce();
  expect(mocks.dependentClose).not.toHaveBeenCalled();
});
it.each(commands)(
  '$name preserves action errors and closes its pool after a failed close',
  async (command) => {
    const failure = new Error('action');
    mocks.work.mockRejectedValue(failure);
    mocks.dependentClose.mockRejectedValue(new Error('close'));
    await expect(run(command)).rejects.toBe(failure);
    expect(mocks.dependentClose).toHaveBeenCalledOnce();
    expect(mocks.poolClose).toHaveBeenCalledOnce();
  },
);
it.each(commands)('$name reports shutdown failure after releasing its pool', async (command) => {
  const failure = new Error('close');
  mocks.dependentClose.mockImplementation(() => {
    throw failure;
  });
  await expect(run(command)).rejects.toBe(failure);
  expect(mocks.poolClose).toHaveBeenCalledOnce();
});
it('attempts every cleanup in reverse order and retains the first cleanup error', async () => {
  const order: number[] = [];
  const first = new Error('first');
  await expect(
    withResources(async (defer) => {
      defer(() => {
        order.push(1);
        throw new Error('last');
      });
      defer(async () => {
        order.push(2);
        throw first;
      });
      defer(() => {
        order.push(3);
      });
    }),
  ).rejects.toBe(first);
  expect(order).toEqual([3, 2, 1]);
});
