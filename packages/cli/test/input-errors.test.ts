import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerAct } from '../src/commands/act.js';
import { registerAdmin } from '../src/commands/admin.js';
import { analyticsParams, registerAnalytics } from '../src/commands/analytics.js';
import { registerDoctor } from '../src/commands/doctor.js';
import { registerExplore } from '../src/commands/explore.js';
import { scriptCode } from '../src/commands/input-file.js';
import { registerLabels } from '../src/commands/labels.js';
import { registerMembers } from '../src/commands/members.js';
import { registerMerge } from '../src/commands/merge.js';
import { registerMigration } from '../src/commands/migration.js';
import { registerNotes } from '../src/commands/notes.js';
import { registerOrganisations, registerWorkspaceSettings } from '../src/commands/organisations.js';
import { registerPieces } from '../src/commands/pieces.js';
import { registerPresence } from '../src/commands/presence.js';
import { registerReports } from '../src/commands/reports.js';
import { registerReview } from '../src/commands/review.js';
import { registerRouting } from '../src/commands/routing.js';
import { registerSinks } from '../src/commands/sinks.js';
import { registerSlackExport } from '../src/commands/slack-export.js';
import { toCliError } from '../src/errors.js';

const mocks = vi.hoisted(() => ({ close: vi.fn(), readFile: vi.fn(), tenant: vi.fn() }));
vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof import('node:fs/promises')>()),
  readFile: mocks.readFile,
}));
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
  mocks.readFile.mockResolvedValue('{broken');
});
afterEach(() => {
  process.exitCode = previousExitCode;
  vi.restoreAllMocks();
});

async function command(args: string[]) {
  const stderr: string[] = [];
  const stdout: string[] = [];
  vi.spyOn(process.stderr, 'write').mockImplementation((text) => {
    stderr.push(String(text));
    return true;
  });
  vi.spyOn(process.stdout, 'write').mockImplementation((text) => {
    stdout.push(String(text));
    return true;
  });
  const program = new Command().option('--json').option('--workspace <id>');
  registerMembers(program);
  registerRouting(program);
  registerReview(program);
  registerMerge(program);
  registerOrganisations(program);
  registerLabels(program);
  registerNotes(program);
  registerAnalytics(program);
  registerReports(program);
  registerPresence(program);
  await program.parseAsync([...args, '--json', '--workspace', workspace], { from: 'user' });
  expect(stdout).toEqual([]);
  expect(mocks.tenant).not.toHaveBeenCalled();
  return JSON.parse(stderr.join('')) as { error: { code: string; message: string } };
}

it.each(['CANARY{', 'null', '{}', '{"CANARY":1}'])(
  'rejects invalid --expected before opening a database (%s)',
  async (raw) => {
    const result = await command([
      'tags',
      'update',
      'existing',
      '--name',
      'next',
      '--expected',
      raw,
    ]);
    expect(result.error.code).toBe('USAGE');
    expect(result.error.message).toContain('--expected');
    expect(JSON.stringify(result)).not.toContain('CANARY');
  },
);

it.each([
  ['activity summary member', ['activity', 'summary']],
  ['activity summary window', ['activity', 'summary', '--member', workspace, '--days', '367']],
  ['activity summary end', ['activity', 'summary', '--member', workspace, '--until', 'bad-date']],
  ['member limit', ['members', 'search', '--limit', '201']],
  ['review limit', ['review', 'list', '--limit', '201']],
  ['merge since without a year', ['merge', 'list', '--since', 'Jan 1']],
  ['empty reason', ['review', 'decide', workspace, '--skip', '--reason', '']],
  ['contradictory rule flags', ['routing', 'rule', 'list', '--enabled', '--disabled']],
  ['null organisation filter', ['organisations', 'list', '--filter', 'null']],
  [
    'invalid note URL',
    ['notes', 'delete', workspace, '--url', 'bad-url', '--session-cookie-file', 'unused'],
  ],
  ['parameter without equals', ['analytics', 'query', 'select 1', '--param', 'bad']],
  ['object parameter', ['analytics', 'query', 'select 1', '--param', '1={}']],
  ['array parameter', ['reports', 'run', workspace, '--param', '1=[]']],
  ['query format', ['analytics', 'query', 'select 1', '--format', 'yaml']],
  ['conflicting pins', ['reports', 'create', 'test', '--sql', 'select 1', '--pin', '--unpin']],
  ['inline parameters', ['reports', 'create', 'test', '--sql', 'select 1', '--params', '{broken']],
  ['inline chart', ['reports', 'update', workspace, '--chart', '{broken']],
  ['parameter file', ['reports', 'update', workspace, '--params', '@invalid.json']],
  ['chart file', ['reports', 'update', workspace, '--chart', '@invalid.json']],
  ['presence file', ['presence', 'push', workspace, '--file', 'invalid.json']],
] as const)('classifies invalid %s as USAGE with exit 2', async (_name, args) => {
  const result = await command([...args]);
  expect(result.error.code).toBe('USAGE');
  expect(process.exitCode).toBe(2);
});

it('preserves ordinary scalar analytics parameters', () => {
  expect(analyticsParams(['1=plain text', '2=42', '3=true', '4=null', '5="quoted"'])).toEqual({
    1: 'plain text',
    2: 42,
    3: true,
    4: null,
    5: 'quoted',
  });
});

it('binds exact digits when converting a numeric parameter would change its value', () => {
  expect(
    analyticsParams([
      '1=9007199254740993',
      '2=-19486283.19523802063',
      '3=1.234567890123456789e-9',
      '4=1e-350',
      '5=1.00',
      '6=2.5e2',
      '7="42"',
    ]),
  ).toEqual({
    1: '9007199254740993',
    2: '-19486283.19523802063',
    3: '1.234567890123456789e-9',
    4: '1e-350',
    5: 1,
    6: 250,
    7: '42',
  });
});

it('keeps programmer TypeErrors distinct from invalid user input', () => {
  expect(toCliError(new TypeError('programmer defect'))).toMatchObject({
    code: 'INTERNAL',
    exitCode: 1,
  });
});

it('does not reclassify a report file read failure as a JSON error', async () => {
  mocks.readFile.mockRejectedValue(
    Object.assign(new Error('permission denied'), { code: 'EACCES' }),
  );
  const result = await command(['reports', 'update', workspace, '--chart', '@unreadable.json']);
  expect(result.error.message).toBe('permission denied');
  expect(result.error.code).not.toBe('USAGE');
});

describe('JSON flags and files outside the first sweep', () => {
  // A bare JSON.parse throws SyntaxError, classified as INTERNAL (exit 1).
  // Malformed user input must instead be reported as the caller's typo.
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ocmgr-input-errors-'));
    await writeFile(join(dir, 'broken.json'), '{broken');
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function run(args: string[]) {
    const stderr: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((text) => {
      stderr.push(String(text));
      return true;
    });
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const program = new Command().option('--json').option('--workspace <id>');
    registerMigration(program);
    registerAct(program);
    registerExplore(program);
    registerSlackExport(program);
    registerWorkspaceSettings(program);
    registerDoctor(program);
    await program.parseAsync([...args, '--json', '--workspace', workspace], { from: 'user' });
    expect(mocks.tenant).not.toHaveBeenCalled();
    return JSON.parse(stderr.join('').trim().split('\n').pop() ?? '{}') as {
      error: { code: string; message: string };
    };
  }

  it.each(['act', 'explore'])('rejects invalid UTF-8 before running a %s script', async (name) => {
    const file = join(dir, 'corrupt.js');
    await writeFile(file, Buffer.from('return "a\xffb"', 'latin1'));
    expect((await run([name, '--file', file])).error).toMatchObject({
      code: 'USAGE',
      message: expect.stringContaining('UTF-8'),
    });
  });

  it.skipIf(process.platform === 'win32')('reads a script from a pipe', async () => {
    const pipe = join(dir, 'script.pipe');
    execFileSync('mkfifo', [pipe]);
    const [code] = await Promise.all([scriptCode({ file: pipe }), writeFile(pipe, 'return 1')]);
    expect(code).toBe('return 1');
    await expect(scriptCode({ file: dir })).rejects.toMatchObject({ code: 'USAGE' });
  });

  it('checks the script file byte limit before decoding', async () => {
    const file = join(dir, 'large.js');
    await writeFile(file, Buffer.alloc(64 * 1024 + 1, 0xff));
    expect((await run(['act', '--file', file])).error).toMatchObject({
      code: 'USAGE',
      message: expect.stringContaining('64 KiB'),
    });
  });

  it('rejects invalid UTF-8 inside JSON strings instead of changing the uploaded data', async () => {
    const file = join(dir, 'corrupt.json');
    await writeFile(
      file,
      Buffer.concat([
        Buffer.from('{"secret":"private-example'),
        Buffer.from([0xff]),
        Buffer.from('"}'),
      ]),
    );
    const result = await run(['slack-export', 'import', workspace, '--batch', file]);
    expect(result.error).toMatchObject({
      code: 'USAGE',
      message: expect.stringContaining('UTF-8'),
    });
    expect(JSON.stringify(result)).not.toContain('private-example');
    expect(process.exitCode).toBe(2);
  });

  it('rejects oversized Slack export batches before reading their contents', async () => {
    const file = join(dir, 'large.json');
    await writeFile(file, Buffer.alloc(768 * 1024 + 1));
    const result = await run(['slack-export', 'import', workspace, '--batch', file]);
    expect(result.error).toMatchObject({
      code: 'USAGE',
      message: expect.stringContaining('768 KiB'),
    });
    expect(process.exitCode).toBe(2);
  });

  it.each([
    [
      'slack-export --batch',
      () => ['slack-export', 'import', workspace, '--batch', join(dir, 'broken.json')],
    ],
    [
      'migration --page-file',
      () => ['migration', 'stage', workspace, '--page-file', join(dir, 'broken.json')],
    ],
    ['--enrichment-caps', () => ['workspace', 'settings', 'set', '--enrichment-caps', '{broken']],
    [
      'doctor --manifest',
      () => [
        'doctor',
        '--verify-restore',
        'postgres://nobody@127.0.0.1:9/none',
        '--manifest',
        join(dir, 'broken.json'),
      ],
    ],
  ] as const)('classifies malformed %s as USAGE with exit 2', async (_name, args) => {
    const result = await run([...args()]);
    expect(result.error.code).toBe('USAGE');
    expect(result.error.message).toMatch(/not valid JSON/);
    expect(process.exitCode).toBe(2);
  });

  it.each([
    ['{"version":4}', /manifest is version 4/],
    ['{"version":3}', /invalid or missing fields/],
  ] as const)(
    'checks the manifest format before inspecting the restore database',
    async (body, message) => {
      mocks.readFile.mockResolvedValue(body);
      const result = await run([
        'doctor',
        '--verify-restore',
        'postgres://nobody@127.0.0.1:9/none',
        '--manifest',
        join(dir, 'broken.json'),
      ]);
      expect(result.error.code).toBe('CONFIG');
      expect(result.error.message).toMatch(message);
    },
  );
});

describe('values the matching tool refuses', () => {
  async function run(args: string[]) {
    const stderr: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((text) => {
      stderr.push(String(text));
      return true;
    });
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const program = new Command().option('--json').option('--workspace <id>');
    registerMigration(program);
    registerAdmin(program);
    registerMembers(program);
    registerLabels(program);
    registerSinks(program);
    registerPieces(program);
    await program.parseAsync([...args, '--json', '--workspace', workspace], { from: 'user' });
    expect(mocks.tenant).not.toHaveBeenCalled();
    return JSON.parse(stderr.join('').trim().split('\n').pop() ?? '{}') as {
      error: { code: string; message: string };
    };
  }

  it.each([
    // The page-file and bundle branches must both reject an unknown dataset,
    // rather than report that no pages matched it.
    [
      'migration stage --bundle --dataset bogus',
      ['migration', 'stage', workspace, '--bundle', '/nonexistent', '--dataset', 'bogus'],
    ],
    // `create_connection` rejects an empty name; the CLI must do the same.
    [
      'connection create --name ""',
      ['connection', 'create', '--kind', 'github', '--config', '{"org":"acme"}', '--name', ''],
    ],
    // `list_member_review` takes an enum; reject a typo before it reaches the
    // review_status cast and becomes a DATABASE error.
    ['members review --status bogus', ['members', 'review', workspace, '--status', 'bogus']],
    // Validate legacy date keys before querying or saving a segment that
    // would fail every later evaluation.
    ['segments create --seen-since bogus', ['segments', 'create', 'S', '--seen-since', 'bogus']],
    ['segments history --since bogus', ['segments', 'history', 'S', '--since', 'bogus']],
    // A blank value must not create a pinned identity with no facts.
    [
      'members add-fragment --value " "',
      [
        'members',
        'add-fragment',
        workspace,
        '--source',
        'manual',
        '--field',
        'title',
        '--value',
        ' ',
      ],
    ],
    ['sink create ""', ['sink', 'create', '', '--mapping', 'hubspot', '--connection', workspace]],
    ['sink update --name ""', ['sink', 'update', workspace, '--name', '']],
    [
      'members send-card --note <201 characters>',
      [
        'members',
        'send-card',
        workspace,
        '--connection',
        workspace,
        '--channel',
        'C1',
        '--note',
        'x'.repeat(201),
      ],
    ],
  ] as const)('refuses %s as USAGE before touching the database', async (_name, args) => {
    const result = await run([...args]);
    expect(result.error.code).toBe('USAGE');
    expect(process.exitCode).toBe(2);
  });

  it.each([
    ['install', 'nope'],
    ['remove', 'piece:nope'],
  ])('says a piece name it does not know is not found (%s)', async (verb, name) => {
    const result = await run(['pieces', verb, name]);
    expect(result.error).toMatchObject({
      code: 'NOT_FOUND',
      message: `no reviewed piece is called "${name}"`,
    });
    expect(process.exitCode).toBe(3);
  });
});
