import { listReports } from '@ocmgr/engine';
import { Command } from 'commander';
import { expect, it, vi } from 'vitest';
import { registerReports } from '../src/commands/reports.js';

vi.mock('@ocmgr/engine', async (original) => ({
  ...(await original<typeof import('@ocmgr/engine')>()),
  listReports: vi.fn(async () => ({ reports: [] })),
}));
vi.mock('../src/context.js', async (original) => ({
  ...(await original<typeof import('../src/context.js')>()),
  openHandles: () => ({
    db: { tenant: (_id: string, run: (tx: object) => Promise<unknown>) => run({}) },
    close: async () => {},
  }),
}));

it.each([
  { flags: [], filter: {} },
  {
    flags: ['--starred', '--tag', 'Weekly review'],
    filter: { starred: true, tag: 'Weekly review' },
  },
  { flags: ['--untagged'], filter: { untagged: true } },
  { flags: ['--pinned'], filter: { pinned: true } },
  { flags: ['--no-pinned'], filter: { pinned: false } },
])('passes the selected pin filter to reports list: $flags', async ({ flags, filter }) => {
  const program = new Command().option('--json').option('--workspace <id>');
  registerReports(program);
  const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  try {
    await program.parseAsync(
      [
        '--json',
        '--workspace',
        '00000000-0000-4000-8000-000000000001',
        'reports',
        'list',
        ...flags,
      ],
      { from: 'user' },
    );
    expect(listReports).toHaveBeenLastCalledWith(
      {},
      filter,
      expect.objectContaining({ type: 'operator' }),
    );
  } finally {
    output.mockRestore();
  }
});

it('refuses a second name on create instead of silently discarding it', async () => {
  const program = new Command().exitOverride().configureOutput({ writeErr: () => {} });
  registerReports(program);
  await expect(
    program.parseAsync(['reports', 'create', 'foo', '--name', 'bar', '--sql', 'select 1'], {
      from: 'user',
    }),
  ).rejects.toMatchObject({ code: 'commander.unknownOption' });
});
