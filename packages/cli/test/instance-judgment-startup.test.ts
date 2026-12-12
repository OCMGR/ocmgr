import { afterEach, expect, it, vi } from 'vitest';
import { run } from '../src/program.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = undefined;
});
it.each(['serve', 'worker', 'mcp'])(
  '%s refuses a fake flag with an instance key before startup',
  async (command) => {
    vi.stubEnv('TYPESAFE_API_KEY', 'test-only-instance-key');
    vi.stubEnv('OCMGR_JUDGMENT_FAKE', '1');
    vi.stubEnv('DATABASE_URL', undefined);
    const errors: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((value) => {
      errors.push(String(value));
      return true;
    });
    const code = await run([command, '--json']);
    expect(code).not.toBe(0);
    expect(errors.join('')).toContain('cannot be combined');
    expect(errors.join('')).not.toContain('test-only-instance-key');
    expect(errors.join('')).not.toContain('DATABASE_URL');
  },
);

// A wrong instance judgment variable is the operator's to fix, so
// every command exits CONFIG (2) with a hint naming the variable — never
// INTERNAL (1), which AGENTS.md defines as a bug to report — and never prints
// the value it was given.
it.each([
  [{ TYPESAFE_API_KEY: 'test-only-instance-key', OCMGR_JUDGMENT_FAKE: '1' }, 'OCMGR_JUDGMENT_FAKE'],
  [{ TYPESAFE_JUDGMENT_MODEL: 'Not A Model!' }, 'TYPESAFE_JUDGMENT_MODEL'],
  [{ OCMGR_JUDGMENT_CAP_CALLS: '-12345' }, 'OCMGR_JUDGMENT_CAP_CALLS'],
] as const)('exits CONFIG for invalid instance judgment configuration %#', async (env, named) => {
  vi.stubEnv('TYPESAFE_API_KEY', undefined);
  vi.stubEnv('OCMGR_JUDGMENT_FAKE', undefined);
  vi.stubEnv('TYPESAFE_JUDGMENT_MODEL', undefined);
  vi.stubEnv('OCMGR_JUDGMENT_CAP_CALLS', undefined);
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  vi.stubEnv('DATABASE_URL', undefined);
  const errors: string[] = [];
  vi.spyOn(process.stderr, 'write').mockImplementation((value) => {
    errors.push(String(value));
    return true;
  });
  const code = await run(['stats', '--json']);
  expect(code).toBe(2);
  const { error } = JSON.parse(errors.join('').trim().split('\n').at(-1) ?? '{}') as {
    error: { code: string; message: string; hint?: string };
  };
  expect(error.code).toBe('CONFIG');
  expect(`${error.message} ${error.hint}`).toContain(named);
  for (const value of Object.values(env)) {
    if (value === '1') continue;
    expect(errors.join('')).not.toContain(value);
  }
});
