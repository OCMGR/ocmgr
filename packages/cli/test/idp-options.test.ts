import { Command } from 'commander';
import { expect, it, vi } from 'vitest';
import { registerAgentReconnect, registerAgents, registerIdp } from '../src/commands/idp.js';

it.each([
  [
    'add',
    'add_trusted_issuer',
    '--issuer',
    'https://idp.example.com',
    '--grants',
    'jwt_bearer,token_exchange',
  ],
  ['add', 'add_trusted_issuer', '--from-sso', '--grants', 'jwt_bearer', '--enable'],
  ['enable', 'update_trusted_issuer', 'trust-id'],
  ['disable', 'update_trusted_issuer', 'trust-id'],
  [
    'update',
    'update_trusted_issuer',
    'trust-id',
    '--audiences',
    'datum',
    '--grants',
    'token_exchange',
  ],
  ['remove', 'remove_trusted_issuer', 'trust-id'],
])('idp trust %s validates offline and writes JSON', async (command, tool, ...args) => {
  const program = new Command().option('--json').option('--dry-run');
  registerIdp(program);
  const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  try {
    await program.parseAsync(['--json', '--dry-run', 'idp', 'trust', command, ...args], {
      from: 'user',
    });
    expect(JSON.parse(output.mock.calls.map((call) => String(call[0])).join(''))).toEqual({
      dryRun: true,
      tool,
    });
  } finally {
    output.mockRestore();
  }
});
it.each([true, false])(
  'reconnect uses the person-authenticated REST route (alias=%s)',
  async (alias) => {
    const program = new Command().option('--json').option('--dry-run').option('--workspace <id>');
    if (alias) registerAgents(program);
    else registerAgentReconnect(program.command('admin').command('agent'));
    const input = vi
      .spyOn(process.stdin, Symbol.asyncIterator)
      .mockImplementation(async function* () {
        yield 'better-auth.session_token=secret-cookie\n';
      });
    const fetcher = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({ reconnected: 1, dryRun: true }));
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      await program.parseAsync(
        [
          '--json',
          '--dry-run',
          '--workspace',
          '00000000-0000-4000-8000-000000000001',
          ...(alias ? ['agents'] : ['admin', 'agent']),
          'reconnect',
          '--client-id',
          'client',
          '--grant-id',
          'grant',
          '--url',
          'https://datum.example.com',
          '--session-cookie-stdin',
        ],
        { from: 'user' },
      );
      expect(fetcher).toHaveBeenCalledWith(
        new URL('https://datum.example.com/v1/agent-connections/reconnect'),
        expect.objectContaining({
          method: 'POST',
          redirect: 'error',
          headers: expect.objectContaining({
            Cookie: 'better-auth.session_token=secret-cookie',
            'x-ocmgr-workspace': '00000000-0000-4000-8000-000000000001',
          }),
          body: JSON.stringify({ client_id: 'client', grant_id: 'grant', dry_run: true }),
        }),
      );
      const text = output.mock.calls.map((call) => String(call[0])).join('');
      expect(JSON.parse(text)).toEqual({ reconnected: 1, dryRun: true });
      expect(text).not.toContain('secret-cookie');
    } finally {
      input.mockRestore();
      fetcher.mockRestore();
      output.mockRestore();
    }
  },
);

it('renders a person-only REST refusal as a CLI FORBIDDEN JSON error', async () => {
  const program = new Command().option('--json');
  registerAgents(program);
  const input = vi
    .spyOn(process.stdin, Symbol.asyncIterator)
    .mockImplementation(async function* () {
      yield 'better-auth.session_token=secret-cookie';
    });
  const fetcher = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(
      Response.json(
        { error: { code: 'FORBIDDEN', message: 'Only the person may reconnect.' } },
        { status: 403 },
      ),
    );
  const output = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const exitCode = process.exitCode;
  try {
    await program.parseAsync(
      [
        '--json',
        'agents',
        'reconnect',
        '--client-id',
        'client',
        '--grant-id',
        'other-person-grant',
        '--url',
        'https://datum.example.com',
        '--session-cookie-stdin',
      ],
      { from: 'user' },
    );
    const text = output.mock.calls.map((call) => String(call[0])).join('');
    expect(JSON.parse(text)).toMatchObject({ error: { code: 'FORBIDDEN' } });
    expect(process.exitCode).toBe(2);
    expect(text).not.toContain('secret-cookie');
  } finally {
    input.mockRestore();
    fetcher.mockRestore();
    output.mockRestore();
    process.exitCode = exitCode;
  }
});

it.each([
  [
    'add',
    'add_enterprise_client',
    '--name',
    'Kong',
    '--auth-method',
    'client_secret_basic',
    '--grants',
    'token_exchange',
    '--enable',
  ],
  [
    'add',
    'add_enterprise_client',
    '--name',
    'Gateway',
    '--auth-method',
    'client_secret_post',
    '--grants',
    'jwt_bearer',
  ],
  [
    'add',
    'add_enterprise_client',
    '--name',
    'Gateway',
    '--auth-method',
    'private_key_jwt',
    '--grants',
    'jwt_bearer,token_exchange',
    '--jwks-uri',
    'https://gateway.example/jwks',
  ],
  [
    'update',
    'update_enterprise_client',
    'registration',
    '--name',
    'Renamed',
    '--grants',
    'jwt_bearer',
  ],
  ['enable', 'update_enterprise_client', 'registration'],
  ['disable', 'update_enterprise_client', 'registration'],
  ['rotate-secret', 'rotate_enterprise_client_secret', 'registration'],
  ['remove', 'remove_enterprise_client', 'registration'],
])('idp client %s validates offline and writes JSON', async (command, tool, ...args) => {
  const program = new Command().option('--json').option('--dry-run');
  registerIdp(program);
  const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  try {
    await program.parseAsync(['--json', '--dry-run', 'idp', 'client', command, ...args], {
      from: 'user',
    });
    expect(JSON.parse(output.mock.calls.map((call) => String(call[0])).join(''))).toEqual({
      dryRun: true,
      tool,
    });
  } finally {
    output.mockRestore();
  }
});

it.each([['agents'], ['admin', 'agent']])(
  'checks an empty workspace before %s reconnect',
  async (...path) => {
    const exitCode = process.exitCode;
    const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({}));
    vi.spyOn(process.stdin, Symbol.asyncIterator).mockImplementation(async function* () {
      yield 'session=test';
    });
    const error = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      for (const flags of [['--workspace', ''], []]) {
        vi.stubEnv('OCMGR_WORKSPACE', flags.length ? '00000000-0000-4000-8000-000000000001' : '');
        const program = new Command().option('--json').option('--workspace <id>');
        registerAgents(program);
        registerAgentReconnect(program.command('admin').command('agent'));
        error.mockClear();
        await program.parseAsync(
          [
            '--json',
            ...flags,
            ...path,
            'reconnect',
            '--client-id',
            'client',
            '--grant-id',
            'grant',
            '--url',
            'https://datum.example.com',
            '--session-cookie-stdin',
          ],
          { from: 'user' },
        );
        expect(fetcher).not.toHaveBeenCalled();
        expect(JSON.parse(String(error.mock.calls[0]?.[0])).error.code).toBe('USAGE');
      }
    } finally {
      process.exitCode = exitCode;
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  },
);
