import { ListDestinationsOutput } from '@ocmgr/mcp';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { databaseUrl, freshDatabase, seedWorkspace } from '../../db/test/harness.js';
import { commandRoot } from '../src/command-root.js';
import { registerEvents } from '../src/commands/events.js';

afterEach(() => {
  vi.unstubAllEnvs();
  process.exitCode = undefined;
});

// `events destinations --json` is `list_destinations` at a terminal, so its
// output has to parse as that tool's output — `hosted` included.
it.skipIf(databaseUrl() === null)(
  'prints the list_destinations output shape when no delivery service is configured',
  async () => {
    // Direct routine destinations are local, so listing always reads the workspace.
    const t = await freshDatabase();
    onTestFinished(() => t.close());
    const workspaceId = await seedWorkspace(t.system);
    vi.stubEnv('DATABASE_URL', t.url);
    vi.stubEnv('OUTPOST_URL', '');
    vi.stubEnv('OCMGR_BILLING', '');
    vi.stubEnv('OCMGR_HOSTED', '');
    const program = commandRoot();
    registerEvents(program);
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await program.parseAsync(['--json', '--workspace', workspaceId, 'events', 'destinations'], {
        from: 'user',
      });
      const printed = JSON.parse(stdout.mock.calls.map((c) => String(c[0])).join(''));
      expect(ListDestinationsOutput.parse(printed)).toEqual({
        configured: false,
        hosted: false,
        destinations: [],
      });
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
  },
);

it('validates window-days even when the delivery service is not configured', async () => {
  vi.stubEnv('DATABASE_URL', 'postgres://nobody@127.0.0.1:1/none');
  vi.stubEnv('OUTPOST_URL', '');
  const program = commandRoot();
  registerEvents(program);
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    await program.parseAsync(
      [
        '--json',
        '--workspace',
        '00000000-0000-4000-8000-000000000001',
        'events',
        'destinations',
        '--window-days',
        '91',
      ],
      { from: 'user' },
    );
    expect(process.exitCode).toBe(2);
    expect(stdout.mock.calls.map((c) => String(c[0])).join('')).not.toContain('"configured"');
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
});
