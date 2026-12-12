/**
 * `ocmgr apikey revoke` answers as `revoke_api_key` does: a non-uuid id is the
 * caller's typo (USAGE), an id this workspace never issued is NOT_FOUND, and
 * only a key that exists is revoked.
 */
import { Command } from 'commander';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { registerApiKeys } from '../src/commands/apikey.js';

const mocks = vi.hoisted(() => ({
  close: vi.fn(),
  listApiKeys: vi.fn(),
  revokeApiKey: vi.fn(),
}));
vi.mock('@ocmgr/db', async (original) => ({
  ...(await original<typeof import('@ocmgr/db')>()),
  listApiKeys: mocks.listApiKeys,
  revokeApiKey: mocks.revokeApiKey,
}));
vi.mock('../src/context.js', async (original) => ({
  ...(await original<typeof import('../src/context.js')>()),
  openHandles: () => ({
    db: { tenant: (_ws: string, fn: (tx: unknown) => unknown) => fn({}) },
    close: mocks.close,
  }),
}));

const workspace = '00000000-0000-4000-8000-000000000001';
const known = '00000000-0000-4000-8000-0000000000aa';
let previousExitCode: typeof process.exitCode;
beforeEach(() => {
  previousExitCode = process.exitCode;
  process.exitCode = undefined;
  vi.clearAllMocks();
  mocks.listApiKeys.mockResolvedValue([{ id: known, revokedAt: null }]);
  mocks.revokeApiKey.mockResolvedValue({ revoked: true });
});
afterEach(() => {
  process.exitCode = previousExitCode;
  vi.restoreAllMocks();
});

async function revoke(id: string, ...extra: string[]) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((t) => {
    stdout.push(String(t));
    return true;
  });
  vi.spyOn(process.stderr, 'write').mockImplementation((t) => {
    stderr.push(String(t));
    return true;
  });
  const program = new Command().option('--json').option('--workspace <id>').option('--dry-run');
  registerApiKeys(program);
  await program.parseAsync(['apikey', 'revoke', id, '--json', '--workspace', workspace, ...extra], {
    from: 'user',
  });
  return { stdout: stdout.join(''), stderr: stderr.join('') };
}

it('refuses a non-uuid id as USAGE without reaching the database', async () => {
  const { stdout, stderr } = await revoke('not-a-key');
  expect(stdout).toBe('');
  expect(JSON.parse(stderr)).toMatchObject({ error: { code: 'USAGE' } });
  expect(process.exitCode).toBe(2);
  expect(mocks.listApiKeys).not.toHaveBeenCalled();
});

it('does not print a pasted token back in the refusal', async () => {
  const token = 'ocmgr_live_0123abcd_s3cr3t-material-that-must-not-print';
  const { stderr } = await revoke(token);
  expect(JSON.parse(stderr)).toMatchObject({ error: { code: 'USAGE' } });
  expect(stderr).not.toContain('s3cr3t');
});

it('answers NOT_FOUND for an id this workspace never issued, as the tool does', async () => {
  const { stdout, stderr } = await revoke('00000000-0000-4000-8000-0000000000bb');
  expect(stdout).toBe('');
  expect(JSON.parse(stderr)).toMatchObject({ error: { code: 'NOT_FOUND' } });
  expect(process.exitCode).toBe(3);
  expect(mocks.revokeApiKey).not.toHaveBeenCalled();
});

it('revokes a key that exists, and a dry run revokes nothing', async () => {
  expect(JSON.parse((await revoke(known)).stdout)).toMatchObject({ id: known, revoked: true });
  expect(mocks.revokeApiKey).toHaveBeenCalledOnce();
  mocks.revokeApiKey.mockClear();
  expect(JSON.parse((await revoke(known, '--dry-run')).stdout)).toMatchObject({
    id: known,
    revoked: true,
    dryRun: true,
  });
  expect(mocks.revokeApiKey).not.toHaveBeenCalled();
  expect(process.exitCode).toBeUndefined();
});

it('finds a key whose id was typed in uppercase', async () => {
  const { stdout } = await revoke(known.toUpperCase());
  expect(JSON.parse(stdout)).toMatchObject({ id: known, revoked: true });
  expect(mocks.revokeApiKey).toHaveBeenCalledWith(expect.anything(), known, expect.any(Date), {
    type: 'operator',
    id: expect.any(String),
  });
});

it('marks repeat revocations explicitly, including previews', async () => {
  mocks.listApiKeys.mockResolvedValue([{ id: known, revokedAt: new Date() }]);
  mocks.revokeApiKey.mockResolvedValue({ revoked: false });
  expect(JSON.parse((await revoke(known)).stdout)).toMatchObject({
    revoked: false,
    alreadyRevoked: true,
  });
  expect(JSON.parse((await revoke(known, '--dry-run')).stdout)).toMatchObject({
    revoked: false,
    alreadyRevoked: true,
    dryRun: true,
  });
});
