import { execFileSync, spawnSync } from 'node:child_process';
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

describe.skipIf(databaseUrl() === null)('file import CLI', () => {
  let t: TestDatabase;
  let ws: string;
  let dir: string;
  let path: string;
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    dir = await mkdtemp(join(tmpdir(), 'csv-cli-'));
    path = join(dir, 'contacts.csv');
    await writeFile(
      path,
      'mail,Full Nme,Employer\nteam@example.test,Ada,Acme\nada@example.test,Ada,Acme\n',
    );
  });
  afterAll(async () => {
    await t?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });
  function cli(args: string[]) {
    const out = spawnSync(process.execPath, [CLI_BIN, ...args, '--json'], {
      encoding: 'utf8',
      env: { ...process.env, DATABASE_URL: t.url, OCMGR_WORKSPACE: ws },
    });
    if (out.status !== 0) throw new Error(out.stderr);
    return JSON.parse(out.stdout);
  }
  it.skipIf(process.platform === 'win32')(
    'rejects a named pipe without waiting for a writer',
    () => {
      const pipe = join(dir, 'batch.fifo');
      execFileSync('mkfifo', [pipe]);
      const result = spawnSync(
        process.execPath,
        [CLI_BIN, 'slack-export', 'import', ws, '--batch', pipe, '--json'],
        {
          timeout: 30_000,
          encoding: 'utf8',
          env: { ...process.env, DATABASE_URL: t.url, OCMGR_WORKSPACE: ws },
        },
      );
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(2);
      expect(JSON.parse(result.stderr).error).toMatchObject({
        code: 'USAGE',
        message: expect.stringContaining('regular JSON file'),
      });
    },
  );

  it('previews, accepts, shows, edits and dry-runs without silently re-detecting', () => {
    const preview = cli([
      'connection',
      'create',
      '--kind',
      'csv',
      '--config',
      JSON.stringify({ path }),
      '--dry-run',
    ]);
    expect(preview.verification.ok).toBe(false);
    expect(preview.verification.details.files[0].proposal.mapping).toBe('commonroom-upload');
    expect(cli(['connection', 'list']).connections).toEqual([]);
    const accepted = cli([
      'connection',
      'create',
      '--kind',
      'csv',
      '--config',
      JSON.stringify({ path }),
      '--mapping',
      'auto',
    ]);
    expect(accepted.config.mapping).toBeUndefined();
    const shown = cli(['connection', 'show', accepted.id]);
    expect(shown.config.columns).toEqual(accepted.config.columns);
    expect(shown.config.columns[0].assignments[1]).toMatchObject({
      header: 'Full Nme',
      field: 'full_name',
      how: 'fuzzy',
    });
    const verify = cli(['connection', 'verify', accepted.id]);
    expect(verify.details).toMatchObject({ rowsRead: 2, roleAddresses: 1 });
    const dry = cli(['ingest', accepted.id, '--dry-run']);
    expect(dry.verification.details).toMatchObject({ rowsRead: 2, roleAddresses: 1 });
    expect(dry.connectorStats.rows).toBe(2);
    const columns = shown.config.columns;
    columns[0].assignments[1].field = null;
    columns[0].assignments[1].edited = true;
    cli(['connection', 'update', accepted.id, '--config', JSON.stringify({ columns })]);
    expect(
      cli(['connection', 'show', accepted.id]).config.columns[0].assignments[1].field,
    ).toBeNull();
  });
  it('validates explicit sample rows even when reading headers from disk', () => {
    const result = spawnSync(
      process.execPath,
      [CLI_BIN, 'csv', 'propose', '--file', path, '--rows', '[42]', '--json'],
      {
        encoding: 'utf8',
        env: { ...process.env, DATABASE_URL: t.url, OCMGR_WORKSPACE: ws },
      },
    );
    expect(result.status, result.stderr).toBe(2);
    expect(JSON.parse(result.stderr).error.message).toContain('--rows');
  });

  it.each([
    ['unclosed quote', 'broken@example.test,"unfinished', 'closing quotes'],
    // Escaping expands each control character to six bytes. This row fits
    // in 768 KiB alone, but not alongside its headers and upload metadata.
    ['oversize upload', ['\u001f'.repeat(65520), '\u001f'.repeat(65520)].join(','), '768 KiB'],
  ])(
    'finds a final record with an %s before queueing earlier CSV batches',
    async (problem, last, hint) => {
      const file = join(dir, `${problem}.csv`);
      const rows = Array.from(
        { length: 2500 },
        (_, i) => `member${i}@example.test,${'a'.repeat(64)}`,
      );
      await writeFile(file, ['mail,Full Nme', ...rows, last].join('\n'));
      const { columns } = cli(['csv', 'propose', '--file', file]);
      const { id } = cli([
        'connection',
        'create',
        '--kind',
        'csv',
        '--config',
        JSON.stringify({ browserUpload: true, columns }),
      ]);
      const result = spawnSync(
        process.execPath,
        [CLI_BIN, 'csv', 'import', id, '--file', file, '--json'],
        {
          encoding: 'utf8',
          env: { ...process.env, DATABASE_URL: t.url, OCMGR_WORKSPACE: ws },
        },
      );
      expect(cli(['inbound', 'list', '--connection', id]).events).toEqual([]);
      expect(result.status, result.stderr).toBe(2);
      expect(JSON.parse(result.stderr).error).toMatchObject({
        code: 'USAGE',
        message: expect.stringContaining('2502'),
        hint: expect.stringContaining(hint),
      });
    },
  );

  it('reads a local proposal and labels rolled-back upload receipts', () => {
    const proposed = cli(['csv', 'propose', '--file', path]);
    expect(proposed.columns).toHaveLength(1);
    const source = cli([
      'connection',
      'create',
      '--kind',
      'csv',
      '--config',
      JSON.stringify({ browserUpload: true, columns: proposed.columns }),
      '--actor',
      'source-owner',
    ]);
    const result = cli(['csv', 'import', source.id, '--file', path, '--dry-run']);
    expect(result.dryRun).toBe(true);
    expect(result.receipts[0]).toMatchObject({ dryRun: true });
    expect(result.receipts[0]).not.toHaveProperty('inbound_event_id');
    expect(cli(['inbound', 'list', '--connection', source.id]).events).toEqual([]);
    const queued = cli(['csv', 'import', source.id, '--file', path, '--actor', 'file-uploader']);
    expect(queued.processing).toContain('running worker');
    expect(queued.receipts[0].inbound_event_id).toBeTypeOf('string');
    const retry = cli(['csv', 'import', source.id, '--file', path, '--actor', 'retry-operator']);
    expect(retry.receipts[0]).toMatchObject({
      duplicate: true,
      inbound_event_id: queued.receipts[0].inbound_event_id,
    });
    expect(cli(['audit', 'list', '--action', 'connection.created']).events).toContainEqual(
      expect.objectContaining({
        actor: { type: 'operator', id: 'source-owner' },
        subjects: expect.objectContaining({ connectionId: source.id }),
      }),
    );
    expect(cli(['audit', 'list', '--action', 'csv_upload.accepted']).events).toMatchObject([
      {
        id: queued.receipts[0].inbound_event_id,
        actor: { type: 'operator', id: 'file-uploader' },
        subjects: { connectionId: source.id },
      },
    ]);
  });
  it('attributes a Slack export to its first uploader and identifies a dry run', async () => {
    const source = cli([
      'connection',
      'create',
      '--kind',
      'slack-export',
      '--config',
      JSON.stringify({ browserUpload: true, teamId: 'TTEST' }),
    ]);
    const batch = join(dir, 'users.json');
    await writeFile(
      batch,
      JSON.stringify({
        batchId: 'a'.repeat(64),
        observedAt: '2026-01-01T00:00:00Z',
        kind: 'users',
        records: [{ id: 'UTEST', name: 'example', team_id: 'TTEST' }],
      }),
    );
    const upload = ['slack-export', 'import', source.id, '--batch', batch];
    const preview = cli([...upload, '--dry-run']);
    expect(cli(['inbound', 'list', '--connection', source.id]).events).toEqual([]);
    const receipt = cli([...upload, '--actor', 'slack-uploader']);
    expect(cli([...upload, '--actor', 'retry-operator'])).toMatchObject({
      duplicate: true,
      inbound_event_id: receipt.inbound_event_id,
    });
    expect(preview).toEqual({ dryRun: true, duplicate: false });
    expect(cli(['audit', 'list', '--action', 'slack_export.accepted']).events).toMatchObject([
      {
        id: receipt.inbound_event_id,
        actor: { type: 'operator', id: 'slack-uploader' },
        subjects: { connectionId: source.id },
      },
    ]);
  });
});
