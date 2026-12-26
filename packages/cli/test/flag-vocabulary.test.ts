import { SourceKind } from '@ocmgr/core';
import { TOOL_DEFINITIONS } from '@ocmgr/mcp';
import { Command } from 'commander';
import { afterEach, expect, it, vi } from 'vitest';
import { commandRoot } from '../src/command-root.js';
import { registerLabels } from '../src/commands/labels.js';
import { registerLinks } from '../src/commands/links.js';
import { registerMembers } from '../src/commands/members.js';
import { eventsCommands, registerOperations } from '../src/commands/operations.js';
import { registerWorkspaceSettings } from '../src/commands/organisations.js';
import { registerRouting } from '../src/commands/routing.js';
import { validateToolFlags } from '../src/tool-flags.js';

// DATABASE_URL points nowhere so a command reaching it fails as DATABASE.
const WS = '00000000-0000-4000-8000-000000000001';
const MEMBER = '00000000-0000-4000-8000-000000000002';

afterEach(() => {
  process.exitCode = undefined;
  vi.unstubAllEnvs();
});

async function invoke(...args: string[]) {
  process.exitCode = undefined;
  vi.stubEnv('DATABASE_URL', 'postgres://nobody@127.0.0.1:1/none');
  vi.stubEnv('OCMGR_BILLING', '');
  const program = commandRoot();
  registerLabels(program);
  registerLinks(program);
  registerMembers(program);
  registerOperations(program);
  eventsCommands(program.command('events'));
  registerWorkspaceSettings(program);
  registerRouting(program);
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  try {
    await program.parseAsync(['--json', '--workspace', WS, ...args], { from: 'user' });
    return {
      stderr: stderr.mock.calls.map((c) => String(c[0])).join(''),
      stdout: stdout.mock.calls.map((c) => String(c[0])).join(''),
      exit: process.exitCode,
    };
  } finally {
    stderr.mockRestore();
    stdout.mockRestore();
  }
}

async function run(...args: string[]) {
  const { stderr, exit } = await invoke(...args);
  return {
    exit,
    error: JSON.parse(stderr).error as { code: string; message: string; hint?: string },
  };
}

it('refuses unused activity options before opening the database', async () => {
  for (const [action, ...option] of [
    ['export', '--limit', '1'],
    ['export', '--cursor', 'next'],
    ['threads', '--sort', 'oldest'],
    ['threads', '--days', '5'],
    ['export', '--tz', 'UTC'],
    ['threads', '--totals'],
    ['summary', '--source', 'github'],
  ] as const) {
    for (const args of [
      [action, ...option],
      [...option, action],
    ]) {
      const result = await run('activity', ...args);
      expect(result.exit).toBe(2);
      expect(result.error.code).toBe('USAGE');
      expect(result.error.message).toContain(option[0]);
    }
  }
  // Variadic --include consumes subsequent positional arguments.
  const include = await run('activity', 'threads', '--include', 'daily');
  expect(include.error).toMatchObject({
    code: 'USAGE',
    message: expect.stringContaining('--include'),
  });
});

it('refuses an unknown routing source before database access and names the valid kinds', async () => {
  const r = await run(
    'routing',
    'rule',
    'create',
    'Issues',
    '--source',
    'nonexistent-source',
    '--connection',
    MEMBER,
    '--channel',
    'C0SUPPORT',
    '--disabled',
  );
  expect(r.exit).toBe(2);
  expect(r.error.code).toBe('USAGE');
  expect(r.error.message).toContain('--source');
  for (const kind of SourceKind.options) expect(r.error.hint).toContain(kind);
});

it.each(['campaign', 'content', 'event', 'note'])(
  'refuses to set and clear the link %s together',
  async (field) => {
    const result = await run('links', 'update', MEMBER, `--${field}`, MEMBER, `--clear-${field}`);
    expect(result.exit).toBe(2);
    expect(result.error).toMatchObject({
      code: 'USAGE',
      message: expect.stringContaining(`--clear-${field}`),
    });
  },
);

it('refuses an empty --id instead of acting on the record in --input', async () => {
  const result = await run(
    'attention',
    'show',
    '--input',
    JSON.stringify({ id: MEMBER }),
    '--id',
    '',
  );
  expect(result.error.code).toBe('USAGE');
});

it('validates the effective subscription ID even when the tool accepts non-UUID identifiers', async () => {
  const preview = (id: string, ...overrides: string[]) =>
    invoke(
      'events',
      'reporting',
      '--dry-run',
      '--input',
      JSON.stringify({ id, enabled: false, plan: { name: 'Follow up', steps: [] } }),
      ...overrides,
    );
  for (const result of [await preview('cr_example', '--id', ''), await preview('   ')]) {
    expect(result.exit).toBe(2);
    expect(JSON.parse(result.stderr).error).toMatchObject({
      code: 'USAGE',
      message: expect.stringContaining('--id'),
    });
  }
  const valid = await preview('', '--id', 'cr_example');
  expect(valid.stderr).toBe('');
  expect(JSON.parse(valid.stdout)).toEqual({
    dryRun: true,
    action: 'configure_workflow_reporting',
  });
});

it('refuses a blank --limit override for a page in --input', async () => {
  const input = JSON.stringify({ limit: 2 });
  const result = await run('attention', 'list', '--input', input, '--limit', '');
  expect(result.error.code).toBe('USAGE');
});

it('reads the first page for an empty --cursor, not the page in --input', async () => {
  const read = vi
    .spyOn(TOOL_DEFINITIONS.list_attention_items, 'handler')
    .mockRejectedValue(new Error('stop before the database'));
  const input = JSON.stringify({ cursor: MEMBER, limit: 2 });
  await run('attention', 'list', '--input', input, '--cursor', '');
  const query = read.mock.lastCall?.[1];
  read.mockRestore();
  expect(query).toMatchObject({ limit: 2 });
  expect(query?.cursor).toBeUndefined();
});

it('rejects a whitespace-only --cursor even for opaque page tokens', async () => {
  const result = await run('automations', 'list', '--cursor', '   ');
  expect(result.error).toMatchObject({
    code: 'USAGE',
    message: expect.stringContaining('--cursor'),
  });
});

it('refuses whitespace-only file destinations', async () => {
  const result = await run('activity', 'export', '--out', '   ');
  expect(result.error).toMatchObject({ code: 'USAGE', message: expect.stringContaining('--out') });
});

it('refuses a custom-field subject or type outside the vocabulary', async () => {
  for (const args of [
    ['custom-fields', 'list', '--subject', 'people'],
    ['custom-fields', 'set', MEMBER, 'plan', 'pro', '--subject', 'organisation'],
    ['custom-fields', 'set', MEMBER, 'plan', 'pro', '--type', 'integer'],
    ['custom-fields', 'set-organisation', 'domain:acme.io', 'plan', 'pro', '--type', 'text'],
  ]) {
    const r = await run(...args);
    expect(r.error.code, args.join(' ')).toBe('USAGE');
    expect(r.exit).toBe(2);
  }
});

it('refuses usage limits on an instance with billing off as USAGE, not INTERNAL', async () => {
  const r = await run('workspace', 'settings', 'set', '--usage-cap-events', '5');
  expect(r.error.code).toBe('USAGE');
  expect(r.error.message).toMatch(/billing is off/);
  expect(r.exit).toBe(2);
});

// The CLI accepts a bare audience tree; MCP wraps it in SinkFilter.filter.
// Validate against the real tool schemas without opening a database.
it.each(['create', 'update'])('accepts bare sink %s audience filters', async (action) => {
  const command = new Command('ocmgr').command('sink').command(action);
  for (const filter of [
    { field: 'organisation.key', op: 'any_of', value: ['domain:example.com'] },
    { field: 'contact.tags', op: 'any_of', value: ['test'] },
  ]) {
    await expect(
      validateToolFlags(command, { filter: JSON.stringify(filter) }),
    ).resolves.toBeUndefined();
  }
  await expect(validateToolFlags(command, { filter: '{broken' })).rejects.toThrow('--filter');
});
