/**
 * An id argument that is not a uuid is the caller's typo: USAGE, exit 2, and
 * no transaction opened. Unchecked, it would reach Postgres as a cast error
 * and exit DATABASE (4), blaming the database for a mistyped id.
 */
import { Command } from 'commander';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { registerPipeline } from '../src/commands/pipeline.js';
import { registerReview } from '../src/commands/review.js';

const mocks = vi.hoisted(() => ({ close: vi.fn(), tenant: vi.fn() }));
vi.mock('../src/context.js', async (original) => ({
  ...(await original<typeof import('../src/context.js')>()),
  openHandles: () => ({ db: { tenant: mocks.tenant }, close: mocks.close }),
}));

const workspace = '00000000-0000-4000-8000-000000000001';
let previousExitCode: typeof process.exitCode;
beforeEach(() => {
  previousExitCode = process.exitCode;
  process.exitCode = undefined;
  vi.clearAllMocks();
});
afterEach(() => {
  process.exitCode = previousExitCode;
  vi.restoreAllMocks();
});

async function command(args: string[]) {
  const stderr: string[] = [];
  vi.spyOn(process.stderr, 'write').mockImplementation((text) => {
    stderr.push(String(text));
    return true;
  });
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const program = new Command().option('--json').option('--workspace <id>').option('--dry-run');
  registerPipeline(program);
  registerReview(program);
  await program.parseAsync([...args, '--json', '--workspace', workspace], { from: 'user' });
  return JSON.parse(stderr.join('')) as { error: { code: string; message: string } };
}

it.each([
  ['match --identity', ['match', '--identity', workspace, 'not-a-uuid']],
  ['review decide', ['review', 'decide', 'not-a-uuid', '--merge']],
  ['review decide --ids', ['review', 'decide', '--ids', `${workspace},not-a-uuid`, '--merge']],
] as const)('%s refuses a non-uuid id as USAGE with exit 2', async (_name, args) => {
  const result = await command([...args]);
  expect(result.error.code).toBe('USAGE');
  expect(result.error.message).toMatch(/not-a-uuid/);
  expect(process.exitCode).toBe(2);
  expect(mocks.tenant).not.toHaveBeenCalled();
});
