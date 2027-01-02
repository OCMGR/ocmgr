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
describe.skipIf(databaseUrl() === null)('organisation exclusions CLI', () => {
  let db: TestDatabase;
  beforeAll(async () => {
    db = await freshDatabase();
  });
  afterAll(async () => {
    await db?.close();
  });
  function organisations(ws: string) {
    return async (...args: string[]) =>
      JSON.parse(
        (
          await exec(process.execPath, [CLI_BIN, 'organisations', ...args, '--json'], {
            env: { ...process.env, DATABASE_URL: db.url, OCMGR_WORKSPACE: ws },
          })
        ).stdout,
      );
  }

  it('previews an alias before and after linking without reporting work twice', async () => {
    const ws = await seedWorkspace(db.system);
    const canonical = 'domain:primary.test',
      alias = 'domain:alternate.test';
    await db.db.tenant(ws, (tx) =>
      tx.insert(schema.organisations).values([
        { key: canonical, name: 'Primary', kind: 'email_domain' },
        { key: alias, name: 'Alternate', kind: 'email_domain' },
      ]),
    );
    const call = organisations(ws);
    const preview = () => call('alias', canonical, alias, '--dry-run');
    expect(await preview()).toMatchObject({
      changed: true,
      dryRun: true,
      effects: { eventTopics: ['organisation.dissolved', 'organisation.updated'] },
    });
    expect(await call('alias', canonical, alias)).toMatchObject({ changed: true });
    expect(await preview()).toMatchObject({
      changed: false,
      dryRun: true,
      effects: { sinks: [], eventTopics: [] },
    });
  });

  it('excludes, lists, shows and restores through JSON, rolling back both dry-run mutations', async () => {
    const ws = await seedWorkspace(db.system);
    await db.db.tenant(ws, (tx) =>
      tx
        .insert(schema.organisations)
        .values({ key: 'domain:personal.test', name: 'Personal', kind: 'email_domain' }),
    );
    const call = organisations(ws);
    expect(await call('exclude', 'domain:personal.test', '--dry-run')).toMatchObject({
      dissolved: true,
      dryRun: true,
    });
    expect((await call('exclusions')).exclusions).toEqual([]);
    expect(await db.db.tenant(ws, (tx) => tx.select().from(schema.outboundEvents))).toEqual([]);
    await call('exclude', 'domain:personal.test', '--reason', 'Personal domain');
    expect((await call('exclusions', '--limit', '1')).exclusions).toHaveLength(1);
    expect(await call('show', 'domain:personal.test')).toMatchObject({
      members: 0,
      exclusion: { reason: 'Personal domain' },
    });
    await expect(call('exclude', 'domain:personal.test')).rejects.toMatchObject({ code: 6 });
    expect(await call('restore', 'domain:personal.test', '--dry-run')).toMatchObject({
      restored: true,
      dryRun: true,
    });
    expect((await call('exclusions')).exclusions).toHaveLength(1);
    expect(await call('restore', 'domain:personal.test')).toMatchObject({ restored: true });
    expect(await call('restore', 'domain:personal.test')).toMatchObject({ restored: false });
    expect((await call('exclusions')).exclusions).toEqual([]);
    await expect(
      call('exclude', 'domain:personal.test', '--reason', 'x'.repeat(501)),
    ).rejects.toMatchObject({ code: 2 });
  });
});
