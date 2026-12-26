import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { schema } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { configurePresence, pushPresence } from '../../engine/src/presence.js';

const BIN = join(import.meta.dirname, '../dist/bin.js');
describe.skipIf(databaseUrl() === null)('presence CLI', () => {
  let t: TestDatabase, ws: string, dir: string;
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    dir = await mkdtemp(join(tmpdir(), 'presence-cli-'));
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'generic');
      await seedIdentity(tx, connectionId, { externalId: 'visitor' });
      await configurePresence(tx, { connectionId, enabled: true });
      await pushPresence(tx, {
        connectionId,
        records: [
          { externalId: 'visitor', day: '2026-09-01', basis: 'daily_active' },
          { externalId: 'visitor', day: '2026-09-03', basis: 'daily_active' },
        ],
      });
    });
  });
  afterAll(async () => {
    await t?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });
  it('marks a configuration preview and keeps the source enabled', async () => {
    const sources = () => t.db.tenant(ws, (tx) => tx.select().from(schema.presenceSources));
    const [source] = await sources();
    if (!source) throw new Error('missing presence source');
    const result = spawnSync(
      process.execPath,
      [BIN, 'presence', 'configure', source.connectionId, '--disable', '--dry-run', '--json'],
      {
        encoding: 'utf8',
        env: { ...process.env, DATABASE_URL: t.url, OCMGR_WORKSPACE: ws },
      },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ enabled: false, dryRun: true });
    expect(await sources()).toEqual([source]);
  });
  const cli = (...args: string[]) =>
    spawnSync(
      process.execPath,
      [
        BIN,
        '--workspace',
        ws,
        '--json',
        'presence',
        ...args,
        '--from',
        '2026-09-01',
        '--to',
        '2026-09-05',
      ],
      { encoding: 'utf8', env: { ...process.env, DATABASE_URL: t.url } },
    );
  it('never streams a private CSV to stdout when the output path is empty', () => {
    const result = cli('export', '--out', '');
    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(JSON.parse(result.stderr)).toMatchObject({
      error: { code: 'USAGE', message: expect.stringContaining('--out') },
    });
  });
  it('counts a dry-run export without claiming a file was written', async () => {
    const path = join(dir, 'preview.csv');
    const preview = cli('export', '--out', path, '--dry-run');
    expect(preview.status, preview.stderr).toBe(0);
    expect(JSON.parse(preview.stdout)).toEqual({ path, rows: 1, dryRun: true });
    await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('exposes summary, complete person strips, sort and a JSON export receipt', async () => {
    const summary = cli('summary');
    expect(summary.status, summary.stderr).toBe(0);
    expect(JSON.parse(summary.stdout)).toMatchObject({ people: 1, averageDay: 1, stickiness: 1 });
    const people = cli('list', '--by', 'person', '--sort', 'days');
    expect(people.status, people.stderr).toBe(0);
    expect(JSON.parse(people.stdout)).toMatchObject({
      days: [],
      people: [{ daysVisited: 2, days: ['2026-09-01', '2026-09-03'] }],
    });
    const path = join(dir, 'presence.csv');
    const exported = cli('export', '--out', path);
    expect(exported.status, exported.stderr).toBe(0);
    expect(JSON.parse(exported.stdout)).toEqual({ path, rows: 1 });
    expect(await readFile(path, 'utf8')).toContain(',2,0,2026-09-01,2026-09-03');
    expect(cli('export', '--out', path).status).not.toBe(0);
  });
});
