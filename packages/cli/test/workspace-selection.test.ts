import { Command } from 'commander';
import { afterEach, expect, it, vi } from 'vitest';
import { validateSelectedWorkspace } from '../src/workspace-selection.js';

const mocks = vi.hoisted(() => ({ tenant: vi.fn(), close: vi.fn() }));
vi.mock('../src/context.js', async (original) => ({
  ...(await original<typeof import('../src/context.js')>()),
  openHandles: () => ({ db: { tenant: mocks.tenant }, close: mocks.close }),
}));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});
const missing = '00000000-0000-4000-8000-000000000001';

async function select(path: string[], flags: string[] = []) {
  const root = new Command('ocmgr').option('--workspace <id>').option('--dry-run');
  let command = root;
  for (const part of path) command = command.command(part);
  command.action(() => validateSelectedWorkspace(command));
  await root.parseAsync([...path, ...flags], { from: 'user' });
}

it.each([
  ['stats'],
  ['jobs', 'status'],
  ['admin', 'user', 'list'],
  ['workspace', 'settings', 'show'],
  ['mcp'],
])('rejects unknown tenant selections for %j', async (...path) => {
  vi.stubEnv('DATABASE_URL', 'postgres://unused/test');
  mocks.tenant.mockResolvedValue([]);
  for (const flag of [true, false]) {
    vi.stubEnv('OCMGR_WORKSPACE', flag ? undefined : missing);
    await expect(
      select(path, flag ? ['--workspace', missing, '--dry-run'] : []),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', exitCode: 3 });
  }
  expect(mocks.close).toHaveBeenCalledTimes(2);
});

it('uses the explicit selection ahead of a stale environment default', async () => {
  vi.stubEnv('DATABASE_URL', 'postgres://unused/test');
  vi.stubEnv('OCMGR_WORKSPACE', missing);
  const existing = 'abcdef00-0000-4000-8000-000000000002';
  mocks.tenant.mockResolvedValue([{ id: existing }]);
  await select(['stats'], ['--workspace', existing.toUpperCase()]);
  expect(mocks.tenant).toHaveBeenCalledWith(existing, expect.any(Function));
  expect(mocks.close).toHaveBeenCalledOnce();
});

it.each([
  ['workspace', 'list'],
  ['workspace', 'create'],
  ['doctor'],
  ['migrate'],
  ['events', 'destination', 'types'],
])('keeps recovery and instance commands usable with a stale selection: %j', async (...path) => {
  vi.stubEnv('DATABASE_URL', 'postgres://unused/test');
  vi.stubEnv('OCMGR_WORKSPACE', missing);
  await select(path);
  expect(mocks.tenant).not.toHaveBeenCalled();
});
