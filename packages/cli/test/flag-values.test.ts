/**
 * What a flag's value means before any command runs: an empty one is refused
 * rather than read as "not given", a date is a date on every command, and a
 * refusal names the flag it is about.
 *
 * The database address goes nowhere, so a call that got past its flags fails
 * as DATABASE instead of USAGE. The lookup of the selected workspace, which
 * would connect before the command's own checks, is left out.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cliText } from '../src/cli-text.js';
import { nonNegativeInt, positiveInt } from '../src/number-flag.js';
import { run } from '../src/program.js';

vi.mock('../src/workspace-selection.js', () => ({ validateSelectedWorkspace: async () => {} }));

const ID = '00000000-0000-4000-8000-000000000001';

beforeEach(() => {
  vi.stubEnv('DATABASE_URL', 'postgres://nobody@127.0.0.1:1/nothing');
  vi.stubEnv('OCMGR_WORKSPACE', ID);
});
afterEach(() => {
  process.exitCode = undefined;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function cli(...args: string[]) {
  const err: string[] = [];
  const out: string[] = [];
  vi.spyOn(process.stderr, 'write').mockImplementation((text) => err.push(String(text)) > 0);
  vi.spyOn(process.stdout, 'write').mockImplementation((text) => out.push(String(text)) > 0);
  const exit = await run(args);
  return { exit, out: out.join(''), err: err.join('') };
}

async function refusal(...args: string[]) {
  const { exit, err } = await cli(...args, '--json');
  const { error } = JSON.parse(err.trim().split('\n').at(-1) ?? '{}') as {
    error: { code: string; message: string; hint?: string };
  };
  return { exit, ...error };
}

describe('an empty value', () => {
  it('uses the default fixture size when the flag stands alone', async () => {
    const result = await cli('judgment', 'eval', '--fixture', '--dry-run', '--json');
    expect(result.exit, result.err).toBe(0);
    expect(JSON.parse(result.out).source).toBe('fixture');
  });

  it.each(['--template', '--channel-name', '--user-name'])(
    'allows an empty %s on a new rule',
    async (flag) => {
      const result = await refusal(
        'routing',
        'rule',
        'create',
        'R',
        '--source',
        'github',
        '--connection',
        ID,
        ...(flag === '--user-name' ? ['--user', 'U1'] : ['--channel', 'C1']),
        flag,
        '',
      );
      expect(result.message).not.toContain('needs a value');
    },
  );

  // `--segment "$SEGMENT"` with the variable unset would otherwise act on everybody.
  it.each([
    ['--segment', ['tags', 'bulk', 'vip', '--segment', '']],
    ['--segment', ['segments', 'add', 'S', '--segment', '  ']],
    ['--segment', ['export', '--segment', '']],
    ['--tag', ['members', 'search', '--tag', '']],
    ['--name', ['connection', 'create', '--kind', 'github', '--name', '  ']],
    ['--name', ['sink', 'update', ID, '--name', '  ']],
    ['--fixture', ['judgment', 'eval', '--dry-run', '--fixture', '']],
    ['--company', ['segments', 'create', 'S', '--company', '']],
    ['--max-confidence', ['merge', 'bulk-undo', '--max-confidence', '', '--reason', 'x']],
    ['--min-score', ['review', 'list', '--min-score', '']],
    ['--out', ['export', '--out', '']],
    ['--cursor', ['members', 'search', '--cursor', '  ']],
    ['--cursor', ['ingest', ID, '--cursor', '']],
    ['--cursor', ['migration', 'stage', ID, '--page-file', 'page.json', '--cursor', '']],
    ['--fields', ['sink', 'create', 'S', '--mapping', 'm', '--connection', ID, '--fields', '']],
  ])('is refused for %s', async (flag, args) => {
    expect(await refusal(...args)).toMatchObject({
      exit: 2,
      code: 'USAGE',
      message: `${flag} needs a value, and the one given is empty.`,
    });
  });

  it.each([
    ['allows a tag without description', ['tags', 'create', 'Tag', '--description', '']],
    [
      'allows a link without a note',
      ['links', 'create', '--target', 'https://example.com', '--channel', 'email', '--note', ''],
    ],
    ['allows a blank link note on update', ['links', 'update', ID, '--note', '']],
    ['clears a description', ['tags', 'update', ID, '--description', '']],
    ['clears a rule’s event types', ['routing', 'rule', 'update', ID, '--event-types', '']],
    ['clears a sink’s fields', ['sink', 'update', ID, '--fields', '']],
    ['starts a paging loop', ['tags', 'list', '--cursor', '']],
    ['is not a tab delimiter', ['csv', 'propose', '--file', '/nope.csv', '--delimiter', '\t']],
  ])('%s', async (_name, args) => {
    expect((await refusal(...args)).message).not.toContain('needs a value');
  });
});

it.each([
  ['--file', ['events', 'destination', 'create', '--file', 'request.json', '--topics', 'none']],
  [
    '--file',
    ['events', 'destination', 'create', '--file', 'request.json', '--instructions', 'Review'],
  ],
  ['--cursor', ['migration', 'stage', ID, '--bundle', 'export', '--cursor', 'null']],
  ['--transport', ['migration', 'inspect', ID, '--bundle', 'export', '--transport', 'rest']],
])('refuses conflicting %s options before opening a file', async (flag, args) => {
  expect(await refusal(...args)).toMatchObject({
    exit: 2,
    code: 'USAGE',
    message: expect.stringContaining(flag),
  });
});

describe('a date', () => {
  // Redelivery looks back a day at most, and midnight today is within it.
  const today = new Date().toISOString().slice(0, 10);
  const commands: string[][] = [
    ['activity'],
    ['gateway', 'resolutions'],
    ['network', 'graph'],
    ['connection', 'github-redeliver', ID],
    ['merge', 'list'],
    ['audit', 'list'],
    ['sink', 'deliveries'],
    ['events', 'outbox'],
    ['events', 'attempts'],
    ['events', 'publish'],
    ['inbound', 'list'],
  ];
  it.each(commands.map((args) => [args.join(' '), args] as const))(
    'may be a day for %s',
    async (_name, args) => {
      const result = await refusal(...args, '--since', today);
      expect(result.code).not.toBe('USAGE');
    },
  );
  it.each(commands.map((args) => [args.join(' '), args] as const))(
    'must name a year for %s',
    async (_name, args) => {
      expect(await refusal(...args, '--since', 'Dec 20')).toMatchObject({
        exit: 2,
        code: 'USAGE',
        message: '--since must be a date or timestamp, got Dec 20',
      });
    },
  );
});

it('checks the integer text before conversion can round it', () => {
  for (const raw of ['', '  ', '1.00000000000000001', '1e-400']) {
    expect(() => positiveInt(raw, '--limit')).toThrow('--limit');
    expect(() => nonNegativeInt(raw, '--min-members', 2)).toThrow('--min-members');
  }
  expect(positiveInt('0012', '--limit')).toBe(12);
  expect(nonNegativeInt('0', '--min-members', 2)).toBe(0);
  expect(nonNegativeInt(undefined, '--min-members', 2)).toBe(2);
});

describe('a refusal names the flag', () => {
  it.each([
    ['--limit', ['tags', 'list', '--limit', '1.00000000000000001']],
    ['--min-members', ['organisations', 'list', '--min-members', '1e-400']],
    ['--limit', ['tags', 'list', '--limit', '9999']],
    ['--status', ['connection', 'update', ID, '--status', 'asleep']],
    ['--event-id', ['notes', 'add', 'member', ID, '--body', 'x', '--event-id', 'nope']],
    [
      '--idempotency-key',
      ['notes', 'add', 'member', ID, '--body', 'x', '--idempotency-key', 'k'.repeat(201)],
    ],
  ])('%s', async (flag, args) => {
    const { exit, code, message } = await refusal(...args);
    expect({ exit, code }).toEqual({ exit: 2, code: 'USAGE' });
    expect(message).toMatch(new RegExp(`^${flag}: `));
    expect(message).not.toMatch(/\(root\)|"path"/);
  });

  it.each([
    ['--max-calls', ['judgment', 'eval', '--max-calls', 'abc']],
    ['--fixture', ['judgment', 'eval', '--fixture', 'abc']],
  ])('%s of the judgment evaluation', async (flag, args) => {
    const { exit, message } = await refusal(...args);
    expect(exit).toBe(2);
    expect(message).toMatch(new RegExp(`^${flag}: `));
    expect(message).not.toContain('"path"');
  });

  it.each([
    ['--limit', ['avatars', 'hash', '--limit', '99999999999']],
    ['--offset', ['review', 'list', '--offset', '99999999999']],
    ['--limit', ['review', 'export-html', '--out', '/tmp/q.html', '--limit', '99999999999']],
  ])('%s past what a query can hold', async (flag, args) => {
    const { exit, code, message } = await refusal(...args);
    expect({ exit, code }).toEqual({ exit: 2, code: 'USAGE' });
    expect(message).toContain(flag);
  });

  it('activity summary without a member', async () => {
    expect((await refusal('activity', 'summary')).message).toMatch(/^--member is required/);
  });

  it('erasure confirmed without its scope version or reason', async () => {
    expect(await refusal('members', 'redact', ID, '--confirm')).toMatchObject({
      exit: 2,
      message: '--confirm also needs --scope-version and --reason.',
    });
  });

  it('a database to verify that is not a database URL, without repeating it', async () => {
    const result = await refusal('doctor', '--verify-restore', 'nope:restore-secret');
    expect(result).toMatchObject({ exit: 2, code: 'USAGE' });
    expect(result.message).toContain('--verify-restore must be a valid postgres://');
    expect(JSON.stringify(result)).not.toContain('restore-secret');
  });
});

describe('csv propose', () => {
  it.each([
    ['--headers', ['--headers', '{broken']],
    ['--headers', ['--headers', '{"a":1}']],
    ['--rows', ['--headers', '["mail"]', '--rows', '[1]']],
    ['--rows', ['--headers', '["mail"]', '--rows', '{broken']],
  ])('refuses a %s value that is not the JSON it takes', async (flag, args) => {
    const result = await refusal('csv', 'propose', '--file', 'x.csv', ...args);
    expect(result).toMatchObject({ exit: 2, code: 'USAGE' });
    expect(result.message).toContain(flag);
  });
});

describe('usage errors', () => {
  it('are printed once at a terminal', async () => {
    const { exit, err } = await cli('members', 'search', '--nope');
    expect(exit).toBe(2);
    expect(err.match(/unknown option/g)).toHaveLength(1);
    expect(err).toContain('hint: Run with --help for usage.');
  });

  it('still show a group’s commands when it is run on its own', async () => {
    expect((await cli('members')).err).toContain('Commands:');
  });
});

describe('operations commands', () => {
  it.each([
    [['outcomes', 'list'], ['--id', '--limit', '--cursor'], []],
    [['attention', 'show'], ['--limit', '--cursor'], ['--id']],
    [['automations', 'list'], [], ['--id', '--limit', '--cursor']],
  ])('%j offers only the options its input takes', async (command, absent, present) => {
    const { out } = await cli(...command, '--help');
    for (const flag of absent) expect(out).not.toMatch(new RegExp(`${flag} <`));
    for (const flag of present) expect(out).toMatch(new RegExp(`${flag} <`));
  });
});

describe('words written for another surface', () => {
  it('names commands for the webhook and push tools', () => {
    expect(cliText('Use push_source_data, or prepare_connection_webhook.')).toBe(
      'Use ocmgr sources push <id>, or ocmgr connection webhook <id>.',
    );
  });
  it('names both options that take an event position', () => {
    expect(cliText('position is not one this endpoint issued')).toContain('--cursor or --after');
  });
});

describe('explicit selectors and overrides', () => {
  it.each([
    [
      'routing',
      'rule',
      'create',
      'R',
      '--connection',
      ID,
      '--source',
      'github',
      '--channel',
      'C1',
      '--event-types',
    ],
    ['sink', 'create', 'S', '--mapping', 's3', '--connection', ID, '--fields'],
    ['sink', 'update', ID, '--fields'],
  ])('%s %s refuses a list with no entries', async (...args) => {
    for (const list of args.includes('update') ? ['  ', ', ,'] : ['', '  ', ', ,']) {
      const result = await refusal(...args, list);
      expect(result.code).toBe('USAGE');
      expect(result.message).toContain(args.at(-1));
    }
  });

  it.each([
    ['members', 'search'],
    ['pieces', 'install'],
  ])('%s %s refuses a blank argument', async (...command) => {
    for (const value of ['', '  ']) {
      expect(await refusal(...command, value, '--dry-run')).toMatchObject({
        exit: 2,
        code: 'USAGE',
      });
    }
  });

  it('still previews every piece when no name is given', async () => {
    const result = await cli('pieces', 'install', '--dry-run', '--json');
    expect(JSON.parse(result.out).pieces.length).toBeGreaterThan(1);
  });

  it('checks the spike limit before showing the plan', async () => {
    const result = await refusal(
      'spike',
      '--name',
      'Demo',
      '--fixture',
      '3',
      '--limit',
      '-1',
      '--dry-run',
    );
    expect(result.exit).toBe(2);
    expect(result.message).toContain('--limit');
  });

  it('allows an empty backup recipient to override the environment', async () => {
    vi.stubEnv('OCMGR_BACKUP_PUBKEY', 'configured');
    const result = await cli('backup', '--recipient', '', '--no-upload', '--dry-run', '--json');
    expect(result.exit, result.err).toBe(0);
    expect(JSON.parse(result.out).encrypted).toBe(false);
  });

  it('allows the server to ignore a configured proxy', async () => {
    vi.stubEnv('OCMGR_TRUST_PROXY', '1');
    vi.stubEnv('OCMGR_AUTH_SECRET', '');
    const result = await cli('serve', '--trust-proxy', '', '--dry-run', '--json');
    expect(result.exit, result.err).toBe(0);
    expect(JSON.parse(result.out).trustProxy).toContain('no proxy trusted');
  });
});
