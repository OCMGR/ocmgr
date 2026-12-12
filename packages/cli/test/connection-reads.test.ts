import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { schema } from '@ocmgr/db';
import { ConnectionRunsOutput, ConnectionStatsOutput } from '@ocmgr/engine';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';

describe.skipIf(databaseUrl() === null)('connection reads in the CLI', () => {
  let t: TestDatabase;
  let ws: string;
  let id: string;
  const call = (...args: string[]) =>
    spawnSync(
      process.execPath,
      [join(import.meta.dirname, '../dist/bin.js'), 'connection', ...args, '--json'],
      {
        encoding: 'utf8',
        env: { ...process.env, DATABASE_URL: t.url, OCMGR_WORKSPACE: ws },
      },
    );
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    id = await t.db.tenant(ws, async (tx) => {
      const id = await seedConnection(tx);
      await seedIdentity(tx, id);
      await tx.insert(schema.ingestRuns).values([
        {
          connectionId: id,
          kind: 'push',
          status: 'failed',
          error:
            'https://synthetic-user:synthetic-password@provider.invalid?api_key=synthetic-api-key',
        },
        { connectionId: id, kind: 'import', status: 'succeeded' },
      ]);
      return id;
    });
  });
  afterAll(async () => {
    await t?.close();
  });

  it('updates compatibility source trust and status without losing its source ID', async () => {
    const compat = await t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .insert(schema.connections)
        .values({
          kind: 'generic',
          name: 'commonroom-compat:900',
          config: {
            connector: 'commonroom-compat',
            sourceId: '900',
            trusted: false,
            storeText: false,
          },
        })
        .returning();
      if (!row) throw new Error('missing test connection');
      return row.id;
    });
    const result = call('update', compat, '--config', '{"trusted":true}', '--status', 'paused');
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(call('list').stdout).connections).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: compat, kind: 'commonroom-compat', source: 'generic' }),
      ]),
    );
    expect(JSON.parse(call('show', compat).stdout)).toMatchObject({
      kind: 'commonroom-compat',
      source: 'generic',
    });
    expect(JSON.parse(result.stdout)).toMatchObject({
      status: 'paused',
      changed: expect.arrayContaining(['trusted', 'status']),
      config: { connector: 'commonroom-compat', sourceId: '900', trusted: true, storeText: false },
    });
  });

  it('never returns stored secrets in historical run errors', () => {
    const result = call('runs', id);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout + result.stderr).not.toMatch(/synthetic-|provider.invalid/);
    expect(
      JSON.parse(result.stdout).runs.find((r: { status: string }) => r.status === 'failed').error,
    ).toBe('The import failed. Verify the connection and retry the import.');
  });

  it('conceals failed-run diagnostics in the operator status command', async () => {
    await t.db.tenant(ws, async (tx) =>
      tx.insert(schema.ingestRuns).values({
        connectionId: await seedConnection(tx),
        kind: 'backfill',
        status: 'failed',
        error:
          'https://synthetic-user:synthetic-password@provider.invalid?api_key=synthetic-api-key',
      }),
    );
    const result = spawnSync(
      process.execPath,
      [join(import.meta.dirname, '../dist/bin.js'), 'jobs', 'status', '--json'],
      {
        encoding: 'utf8',
        env: { ...process.env, DATABASE_URL: t.url, OCMGR_WORKSPACE: ws },
      },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout + result.stderr).not.toMatch(/synthetic-|provider.invalid/);
    expect(result.stdout).toContain(
      'The import failed. Verify the connection and retry the import.',
    );
  });

  it('emits schema-valid JSON and follows the run cursor', () => {
    const stats = call('stats', id);
    expect(stats.status, stats.stderr).toBe(0);
    expect(ConnectionStatsOutput.parse(JSON.parse(stats.stdout))).toMatchObject({ accounts: 1 });
    const first = call('runs', id, '--limit', '1');
    expect(first.status, first.stderr).toBe(0);
    const page = ConnectionRunsOutput.parse(JSON.parse(first.stdout));
    expect(page.runs).toHaveLength(1);
    expect(page.nextCursor).toBeTypeOf('string');
    const second = call('runs', id, '--limit', '1', '--cursor', page.nextCursor ?? '');
    expect(second.status, second.stderr).toBe(0);
    const next = ConnectionRunsOutput.parse(JSON.parse(second.stdout));
    expect(next.runs[0]?.id).not.toBe(page.runs[0]?.id);
    expect(next.nextCursor).toBeUndefined();
    expect(call('runs', id, '--limit', '101').status).toBe(2);
  });
});
