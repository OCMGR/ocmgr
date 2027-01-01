import { OPEN_ACCESS } from '@ocmgr/db';
import { Command } from 'commander';
import { afterEach, expect, it, vi } from 'vitest';
import { registerRead } from '../src/commands/read.js';

const workspaceId = '00000000-0000-4000-8000-000000000001';
const select = vi.fn();
vi.mock('../src/context.js', async (original) => ({
  ...(await original<typeof import('../src/context.js')>()),
  openHandles: () => ({
    db: { tenant: async (_ws: string, fn: (tx: object) => unknown) => fn({ select }) },
    close: async () => {},
  }),
}));
vi.mock('@ocmgr/engine', async (original) => ({
  ...(await original<typeof import('@ocmgr/engine')>()),
  stats: async () => ({ connections: 2 }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  select.mockReset();
});

async function stats(...args: string[]) {
  const program = new Command().option('--json').option('--workspace <id>');
  registerRead(program);
  const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  await program.parseAsync(['stats', '--workspace', workspaceId, ...args], { from: 'user' });
  const output = stdout.mock.calls.map(([chunk]) => chunk).join('');
  stdout.mockRestore();
  return output;
}

it('reports open access without extra queries on self-hosted instances even with links enabled', async () => {
  vi.stubEnv('OCMGR_HOSTED', '0');
  vi.stubEnv('OCMGR_LINKS', 'on');
  expect(JSON.parse(await stats('--json'))).toEqual({
    workspaceId,
    connections: 2,
    hosting: { ...OPEN_ACCESS, hosted: false },
  });
  expect(await stats()).toBe(`workspaceId: ${workspaceId}\nconnections: 2\n`);
  expect(select).not.toHaveBeenCalled();
});

it('reports hosted restrictions without refusing the command and only adds a line when restricted', async () => {
  vi.stubEnv('OCMGR_HOSTED', '1');
  const state = {
    status: 'canceled',
    readOnlyAt: new Date(0),
    pausedAt: new Date(0),
    endsAt: null,
    manageUrl: 'https://example.org/manage',
    sentAt: new Date(0),
  };
  select.mockReturnValue({ from: () => ({ limit: () => [state] }) });
  expect(JSON.parse(await stats('--json')).hosting).toEqual({
    hosted: true,
    status: state.status,
    state: 'read_only',
    writes: false,
    readOnlyAt: state.readOnlyAt.toISOString(),
    endsAt: null,
    manageUrl: state.manageUrl,
    message: expect.stringContaining('subscription has ended'),
  });
  const text = await stats();
  select.mockReturnValue({ from: () => ({ limit: () => [] }) });
  const open = await stats();
  expect(open).not.toContain('hosting');
  expect(text).toMatch(/^hosting: read-only.*subscription has ended.*$/m);
  expect(text.split('\n')).toHaveLength(open.split('\n').length + 1);
});
