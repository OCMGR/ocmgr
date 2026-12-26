import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { expect, it, vi } from 'vitest';
import { registerSso } from '../src/commands/sso.js';

it.each([
  ['--protocol', 'saml', '--metadata-url', 'https://idp.example.com/metadata'],
  ['--protocol', 'saml', '--refresh-metadata'],
  ['--protocol', 'saml', '--require-sso'],
  ['--protocol', 'saml', '--no-require-sso'],
  ['--issuer', 'https://idp.example.com', '--client-id', 'client', '--require-sso'],
  ['--issuer', 'https://idp.example.com', '--client-id', 'client', '--no-require-sso'],
  ['--protocol', 'saml', '--enable', '--email-attribute', 'mail'],
  ['--issuer', 'https://idp.example.com', '--client-id', 'client'],
])('validates provider set flags offline: %j', async (...flags) => {
  const program = new Command().option('--json').option('--dry-run');
  registerSso(program);
  const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  try {
    await program.parseAsync(['--json', '--dry-run', 'sso', 'provider', 'set', ...flags], {
      from: 'user',
    });
    expect(JSON.parse(output.mock.calls.map((call) => String(call[0])).join(''))).toMatchObject({
      dryRun: true,
      tool: 'set_sso_provider',
    });
  } finally {
    output.mockRestore();
  }
});
it('reads a local SAML metadata file before schema validation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ocmgr-saml-cli-'));
  const file = join(directory, 'metadata.xml');
  await writeFile(file, '<EntityDescriptor/>');
  const program = new Command().option('--json').option('--dry-run');
  registerSso(program);
  const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  try {
    await program.parseAsync(
      [
        '--json',
        '--dry-run',
        'sso',
        'provider',
        'set',
        '--protocol',
        'saml',
        '--metadata-file',
        file,
      ],
      { from: 'user' },
    );
    expect(output.mock.calls.map((call) => String(call[0])).join('')).toContain('set_sso_provider');
  } finally {
    output.mockRestore();
    await rm(directory, { recursive: true, force: true });
  }
});

it.each([
  ['create', 'create_scim_connection', '--days', '30'],
  ['rotate', 'rotate_scim_token'],
  ['revoke', 'revoke_scim_token', 'credential-test'],
  ['remove', 'remove_scim_connection'],
])('validates SCIM %s through its tool schema offline', async (command, tool, ...args) => {
  const program = new Command().option('--json').option('--dry-run');
  registerSso(program);
  const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  try {
    await program.parseAsync(['--json', '--dry-run', 'sso', 'scim', command, ...args], {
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

it('previews a provider test offline', async () => {
  const program = new Command().option('--json').option('--dry-run');
  registerSso(program);
  const exitCode = process.exitCode;
  const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const fetcher = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected request'));
  try {
    await program.parseAsync(['--json', '--dry-run', 'sso', 'provider', 'test'], { from: 'user' });
    expect(fetcher).not.toHaveBeenCalled();
    expect(JSON.parse(output.mock.calls.map(([text]) => text).join(''))).toEqual({
      dryRun: true,
      tool: 'test_sso_provider',
    });
  } finally {
    process.exitCode = exitCode;
    output.mockRestore();
    fetcher.mockRestore();
  }
});
