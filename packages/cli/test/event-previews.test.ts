import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, expect, it, vi } from 'vitest';
import { registerEvents } from '../src/commands/events.js';

const ws = '11111111-1111-4111-8111-111111111111';
vi.mock('../src/context.js', async (original) => ({
  ...(await original<typeof import('../src/context.js')>()),
  openHandles: () => ({
    db: { tenant: async (_ws: string, fn: (tx: unknown) => unknown) => fn({ workspaceId: _ws }) },
    close: async () => {},
  }),
}));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = undefined;
});

it('refuses unconfigured native delivery and invalid Fire URLs in both preview and real commands', async () => {
  vi.stubEnv('DATABASE_URL', 'postgres://unused:unused@127.0.0.1:1/unused');
  vi.stubEnv('OUTPOST_URL', '');
  vi.stubEnv('OUTPOST_API_KEY', '');
  const dir = await mkdtemp(join(tmpdir(), 'ocmgr-preview-'));
  let stderr = '';
  let stdout = '';
  vi.spyOn(process.stderr, 'write').mockImplementation((text) => {
    stderr += String(text);
    return true;
  });
  vi.spyOn(process.stdout, 'write').mockImplementation((text) => {
    stdout += String(text);
    return true;
  });
  try {
    const file = join(dir, 'request.json');
    for (const input of [
      { type: 'webhook', topics: '*', config: { url: 'https://example.com/hook' } },
      {
        type: 'claude_routine',
        topics: '*',
        config: { url: 'https://example.com/fire' },
        credentials: { token: 'SECRET-MARKER' },
      },
    ]) {
      await writeFile(file, JSON.stringify(input), { mode: 0o600 });
      const errors = [];
      for (const dry of [[], ['--dry-run']]) {
        stderr = '';
        stdout = '';
        process.exitCode = undefined;
        const program = new Command()
          .option('--json')
          .option('--workspace <id>')
          .option('--dry-run');
        registerEvents(program);
        await program.parseAsync(
          ['events', 'destination', 'create', '--file', file, '--workspace', ws, '--json', ...dry],
          { from: 'user' },
        );
        expect(stdout).toBe('');
        expect(process.exitCode).toBe(2);
        expect(stderr).not.toContain('SECRET-MARKER');
        errors.push(JSON.parse(stderr).error);
      }
      expect(errors[0]).toEqual(errors[1]);
      expect(errors[0].code).toBe(input.type === 'webhook' ? 'CONFIG' : 'USAGE');
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
