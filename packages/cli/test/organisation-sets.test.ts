import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { schema } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CLI_BIN } from '../../db/test/cli-build.js';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';

const exec = promisify(execFile);
describe.skipIf(databaseUrl() === null)('organisation sets CLI', () => {
  let db: TestDatabase;
  beforeAll(async () => {
    db = await freshDatabase();
  });
  afterAll(async () => {
    await db?.close();
  });
  it('accepts warming on list and export and returns organisation metrics with --json', async () => {
    const ws = await seedWorkspace(db.system);
    await db.db.tenant(ws, (tx) =>
      tx.insert(schema.organisations).values({ key: 'github:b9', kind: 'github_org', name: 'B9' }),
    );
    const call = async (...args: string[]) =>
      JSON.parse(
        (
          await exec(process.execPath, [CLI_BIN, 'organisations', ...args, '--json'], {
            env: { ...process.env, DATABASE_URL: db.url, OCMGR_WORKSPACE: ws },
          })
        ).stdout,
      );
    expect(await call('list', '--sort', 'warming', '--min-members', '0')).toMatchObject({
      sort: 'warming',
      warmingCount: 0,
      organisations: [
        {
          activeMembers90d: 0,
          activeMembersPrev90d: 0,
          engagement: 'quiet',
          activeTrend12w: Array(12).fill(0),
        },
      ],
    });
    expect(await call('show', 'github:b9', '--no-team')).toMatchObject({
      teamExcluded: 0,
      activeMembers90d: 0,
    });
    expect(
      await call('export', '--sort', 'warming', '--format', 'json', '--min-members', '0'),
    ).toMatchObject({
      organisations: [{ key: 'github:b9', engagement: 'quiet' }],
    });
  });

  it('previews, dry-runs, saves, edits, refreshes and archives through JSON commands', async () => {
    const ws = await seedWorkspace(db.system);
    const call = async (...args: string[]) =>
      JSON.parse(
        (
          await exec(process.execPath, [CLI_BIN, 'organisations', 'sets', ...args, '--json'], {
            env: { ...process.env, DATABASE_URL: db.url, OCMGR_WORKSPACE: ws },
          })
        ).stdout,
      );
    const filter = JSON.stringify({ field: 'organisation.members', op: 'gte', value: 3 });
    expect(await call('preview', '--filter', filter)).toMatchObject({ count: 0 });
    await call('create', 'Dry', '--filter', filter, '--dry-run');
    expect((await call('list')).sets).toEqual([]);
    const created = await call('create', 'Growing', '--filter', filter);
    expect(await call('show', created.id)).toMatchObject({ set: { name: 'Growing' } });
    expect(await call('update', created.id, '--name', 'Renamed')).toMatchObject({
      name: 'Renamed',
    });
    expect(await call('refresh', created.id)).toMatchObject({ entered: 0, left: 0 });
    expect(await call('delete', created.id)).toEqual({ deleted: true });
    expect((await call('list')).sets).toEqual([]);
    const rows = await db.db.tenant(ws, (tx) => tx.select().from(schema.auditEvents));
    expect(
      rows
        .filter((r) => r.action.startsWith('organisation_set.'))
        .every((r) => r.actorType === 'operator' && typeof r.actorId === 'string'),
    ).toBe(true);
  });
});
