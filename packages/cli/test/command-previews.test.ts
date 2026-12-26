/**
 * Commands through the real binary and a real database: what a dry run keeps
 * and reports, and what is said about input the database would refuse.
 */
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CLI_BIN } from '../../db/test/cli-build.js';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';

describe.skipIf(databaseUrl() === null)('command previews and refusals', () => {
  let t: TestDatabase;
  let ws: string;
  let dir: string;
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    dir = await mkdtemp(join(tmpdir(), 'ocmgr-previews-'));
  });
  afterAll(async () => {
    await t?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  function cli(...args: string[]) {
    const run = spawnSync(process.execPath, [CLI_BIN, ...args, '--json'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        DATABASE_URL: t.url,
        OCMGR_WORKSPACE: ws,
        OCMGR_AUTH_SECRET: 'a'.repeat(48),
        OCMGR_PUBLIC_URL: 'http://localhost:3000',
        OCMGR_FEEDBACK_EMAIL: '',
        OCMGR_MASTER_KEYS: `test:${Buffer.alloc(32, 7).toString('base64')}`,
      },
    });
    return {
      exit: run.status,
      err: run.stderr,
      out: run.stdout === '' ? undefined : JSON.parse(run.stdout),
      error: () => JSON.parse(run.stderr.trim().split('\n').at(-1) ?? '{}').error,
    };
  }

  it('ends without a stack trace when the reader stops early', () => {
    const piped = spawnSync(
      'bash',
      [
        '-c',
        '{ "$0" "$1" segments fields --json; echo "exit $?" >&2; } | true',
        process.execPath,
        CLI_BIN,
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, LC_ALL: 'C', DATABASE_URL: t.url, OCMGR_WORKSPACE: ws },
      },
    );
    expect(piped.stderr.trim()).toBe('exit 0');
  });

  it('feedback send --dry-run stores nothing', () => {
    const send = ['feedback', 'send', 'Broken', '--type', 'bug', '--impact', 'minor'];
    expect(cli(...send, '--dry-run').out).toMatchObject({
      dryRun: true,
      wouldSend: { message: 'Broken', type: 'bug', impact: 'minor' },
    });
    expect(cli('feedback', 'list').out.feedback).toEqual([]);
    expect(cli(...send).exit).toBe(0);
    expect(cli('feedback', 'list').out.feedback).toHaveLength(1);
  });

  it.each([
    ['idp', 'client', 'list'],
    ['idp', 'trust', 'list'],
    ['sso', 'domain', 'list'],
    ['sso', 'provider', 'show'],
    ['sso', 'scim', 'status'],
  ])('%s %s %s reads the same under --dry-run', (...args) => {
    const plain = cli(...args);
    expect(plain.exit, plain.err).toBe(0);
    expect(cli(...args, '--dry-run').out).toEqual(plain.out);
  });

  it('says which gateway slug is taken, without the statement or its parameters', () => {
    const create = (slug: string) =>
      cli(
        'gateway',
        'create',
        '--slug',
        slug,
        '--display-name',
        'Private vendor name',
        '--url',
        'https://vendor.example/mcp',
      );
    expect(create('vendor').exit).toBe(0);
    const again = create('vendor');
    expect(again.exit).toBe(6);
    expect(again.error()).toMatchObject({
      code: 'CONFLICT',
      message: 'A gateway server with the slug "vendor" already exists.',
    });
    expect(again.err).not.toMatch(/insert into|params|Private vendor name/);
    const other = create('other').out;
    const renamed = cli('gateway', 'update', other.id, '--slug', 'vendor');
    expect(renamed.exit).toBe(6);
    expect(renamed.error().message).toContain('"vendor" already exists');
  });

  it('warns about a credential the source does not have, and names those it does', () => {
    const slack = (secret: string) =>
      cli('connection', 'create', '--kind', 'slack', '--secret', secret, '--dry-run');
    const wrong = slack('botToken=xoxb-private');
    expect(wrong.exit, wrong.err).toBe(0);
    expect(wrong.err).toContain('slack has no credential named botToken');
    expect(wrong.err).toMatch(/It takes: .*\btoken\b.*\bsigningSecret\b/);
    expect(wrong.err).not.toContain('xoxb-private');
    expect(slack('token=xoxb-private').err).not.toContain('warning');
  });

  it('csv import refuses a file with nothing to send, and says when it was sent before', async () => {
    const contacts = join(dir, 'contacts.csv');
    await writeFile(contacts, 'mail,Full Name\nada@example.test,Ada\n');
    const { columns } = cli('csv', 'propose', '--file', contacts).out;
    const source = cli(
      'connection',
      'create',
      '--kind',
      'csv',
      '--config',
      JSON.stringify({ browserUpload: true, columns }),
    ).out;
    const send = (file: string) => cli('csv', 'import', source.id, '--file', file);
    for (const [name, body] of [
      ['empty.csv', ''],
      ['header.csv', 'mail,Full Name\n'],
    ] as const) {
      const file = join(dir, name);
      await writeFile(file, body);
      const refused = send(file);
      expect(refused.exit, name).toBe(2);
      expect(refused.error().code).toBe('USAGE');
    }
    expect(send(contacts).err).toContain('batch 1: 1 rows queued');
    expect(send(contacts).err).toContain('batch 1: 1 rows already imported from this file');
  });

  it('sink test --dry-run checks the sink and who it would send', async () => {
    const connection = cli(
      'connection',
      'create',
      '--kind',
      'piece:s3',
      '--config',
      JSON.stringify({ bucket: 'records', region: 'eu-west-1' }),
    ).out;
    const sink = cli('sink', 'create', 'Records', '--mapping', 's3', '--connection', connection.id);
    expect(sink.exit, sink.err).toBe(0);
    const preview = (subject: string) => cli('sink', 'test', sink.out.id, subject, '--dry-run');
    const { rows } = await t.superuser.query<{ id: string }>(
      'insert into members (workspace_id) values ($1) returning id',
      [ws],
    );
    const member = rows[0]?.id as string;
    expect(preview(member).error().message).toContain('has not been verified');
    await t.superuser.query('update sinks set verified_at = now() where id = $1', [sink.out.id]);
    expect(preview(member).out).toEqual({
      dryRun: true,
      sinkId: sink.out.id,
      subjectKind: 'member',
      memberId: member,
    });
    expect(preview('00000000-0000-4000-8000-00000000dead').exit).toBe(3);
    const wrong = cli(
      'sink',
      'send',
      sink.out.id,
      '--organisation',
      'domain:acme.test',
      '--dry-run',
    );
    expect(wrong.error().message).not.toContain('subject list');
  });
});
