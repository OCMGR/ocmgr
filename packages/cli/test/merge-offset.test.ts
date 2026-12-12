/**
 * `merge list --offset` and `audit list --offset` must use the engine's cursor
 * encoding: base64url of `{"o": n}`, not of `String(offset)`. Without the `o`
 * field, `decodeCursor` rejects the cursor and neither command can reach a
 * second page. Tools instead page on `nextCursor`.
 */
import { Command } from 'commander';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { registerMerge } from '../src/commands/merge.js';

const mocks = vi.hoisted(() => ({
  listLinks: vi.fn(async () => ({ links: [], total: 0 })),
  listAudit: vi.fn(async () => ({ events: [], total: 0 })),
}));
vi.mock('@ocmgr/engine', async (original) => ({
  ...(await original<typeof import('@ocmgr/engine')>()),
  listLinks: mocks.listLinks,
  listAudit: mocks.listAudit,
}));
vi.mock('../src/context.js', async (original) => ({
  ...(await original<typeof import('../src/context.js')>()),
  openHandles: () => ({
    db: { tenant: (_ws: string, fn: (tx: unknown) => unknown) => fn({}) },
    close: async () => undefined,
  }),
}));

const workspace = '00000000-0000-4000-8000-000000000001';
let previousExitCode: typeof process.exitCode;
beforeEach(() => {
  previousExitCode = process.exitCode;
  process.exitCode = undefined;
  vi.clearAllMocks();
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});
afterEach(() => {
  process.exitCode = previousExitCode;
  vi.restoreAllMocks();
});

const offsetOf = (cursor: unknown) =>
  (JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8')) as { o: unknown }).o;

it.each([
  ['merge', mocks.listLinks],
  ['audit', mocks.listAudit],
] as const)('%s list --offset 25 asks the engine for the 26th row onwards', async (group, fn) => {
  const program = new Command().option('--json').option('--workspace <id>');
  registerMerge(program);
  await program.parseAsync([group, 'list', '--offset', '25', '--json', '--workspace', workspace], {
    from: 'user',
  });
  expect(process.exitCode ?? 0).toBe(0);
  expect(fn).toHaveBeenCalledTimes(1);
  const options = (fn.mock.calls[0] as unknown[])[1] as { cursor?: string };
  expect(offsetOf(options.cursor)).toBe(25);
});
