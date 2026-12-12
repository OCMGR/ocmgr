import { Command } from 'commander';
import { afterEach, expect, it, vi } from 'vitest';
import { registerIdp } from '../src/commands/idp.js';

const seam = vi.hoisted(() => ({
  add: vi.fn(),
  rotateSecret: vi.fn(),
  assertOwner: vi.fn(),
  factory: vi.fn(),
  close: vi.fn(),
}));
vi.mock('@ocmgr/auth', async (original) => ({
  ...(await original<typeof import('@ocmgr/auth')>()),
  enterpriseClientAccess: (...args: unknown[]) => {
    seam.factory(...args);
    return { assertOwner: seam.assertOwner, add: seam.add, rotateSecret: seam.rotateSecret };
  },
}));
vi.mock('../src/system/auth.js', () => ({
  authEnv: () => ({}),
  openAuth: () => ({ auth: {}, close: seam.close }),
}));
vi.mock('../src/context.js', async (original) => ({
  ...(await original<typeof import('../src/context.js')>()),
  databaseUrl: () => 'postgres://unused',
  openHandles: () => ({ db: {}, close: seam.close }),
}));
afterEach(() => vi.clearAllMocks());
it.each([false, true])(
  'prints add and rotate secrets once, warning only in human mode (json=%s)',
  async (json) => {
    const secret = 'dcs_copy_this_once';
    seam.add.mockResolvedValue({
      client: { id: 'registration', clientId: 'dcl_example', secretRotatedAt: null },
      clientSecret: secret,
    });
    const rotatedAt = '2026-12-02T10:30:00.000Z';
    seam.rotateSecret.mockResolvedValue({
      client: { id: 'registration', secretRotatedAt: rotatedAt },
      clientSecret: secret,
    });
    for (const args of [
      [
        'add',
        '--name',
        'Kong',
        '--auth-method',
        'client_secret_basic',
        '--grants',
        'token_exchange',
      ],
      ['rotate-secret', 'registration'],
    ]) {
      const program = new Command().option('--json').option('--workspace <id>');
      registerIdp(program);
      const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
      const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      try {
        await program.parseAsync(
          [
            ...(json ? ['--json'] : []),
            '--workspace',
            '00000000-0000-4000-8000-000000000001',
            'idp',
            'client',
            ...args,
          ],
          { from: 'user' },
        );
        const output = stdout.mock.calls.map((c) => String(c[0])).join('');
        const warnings = stderr.mock.calls.map((c) => String(c[0])).join('');
        expect(output.split(secret)).toHaveLength(2);
        expect(warnings).not.toContain(secret);
        if (json) {
          expect(JSON.parse(output).clientSecret).toBe(secret);
          expect(JSON.parse(output).client.secretRotatedAt).toBe(
            args[0] === 'add' ? null : rotatedAt,
          );
          expect(warnings).toBe('');
        } else expect(warnings).toContain('shown only once');
        expect(seam.factory).toHaveBeenLastCalledWith(
          expect.anything(),
          expect.anything(),
          expect.objectContaining({ operator: true, hosted: false, dryRun: false }),
        );
      } finally {
        stdout.mockRestore();
        stderr.mockRestore();
      }
    }
  },
);
