import { afterEach, expect, it, vi } from 'vitest';
import { commandRoot } from '../src/command-root.js';
import { registerRouting } from '../src/commands/routing.js';
import { registerSinks } from '../src/commands/sinks.js';

afterEach(() => {
  vi.unstubAllEnvs();
  process.exitCode = undefined;
});
it.each([
  [registerRouting, ['routing', 'rule', 'list', '--member', 'not-a-uuid']],
  [registerRouting, ['routing', 'rule', 'list', '--window-days', '91']],
  [registerSinks, ['sink', 'list', '--window-days', '91']],
] as const)(
  'refuses invalid B12 selectors before connecting to a database',
  async (register, args) => {
    vi.stubEnv('DATABASE_URL', 'postgres://nobody@127.0.0.1:1/none');
    const program = commandRoot();
    register(program);
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await program.parseAsync(
        ['--json', '--workspace', '00000000-0000-4000-8000-000000000001', ...args],
        { from: 'user' },
      );
      expect(process.exitCode).toBe(2);
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
  },
);
