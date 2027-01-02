import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { schema } from '@ocmgr/db';
import { describe, expect, it } from 'vitest';
import { CLI_BIN } from '../../db/test/cli-build.js';
import { databaseUrl, freshDatabase, seedWorkspace } from '../../db/test/harness.js';

describe.skipIf(databaseUrl() === null)('db check', () => {
  it('counts wrong rows separately but only names the affected key kinds', async () => {
    const t = await freshDatabase();
    try {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, (tx) =>
        tx.insert(schema.identityKeyCounts).values([
          { kind: 'email', value: 'one@example.test', n: 1 },
          { kind: 'email', value: 'two@example.test', n: 2 },
          { kind: 'name_key', value: 'sample', n: 1 },
        ]),
      );
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [CLI_BIN, 'db', 'check', '--json'],
        {
          env: { ...process.env, DATABASE_URL: t.url, OCMGR_WORKSPACE: ws },
        },
      );
      expect(JSON.parse(stdout)).toMatchObject({
        ok: false,
        rules: expect.arrayContaining([
          expect.objectContaining({
            rule: 'key_counts_add_up',
            broken: 3,
            ids: ['email', 'name_key'],
          }),
        ]),
      });
      expect(stdout).not.toContain('example.test');
    } finally {
      await t.close();
    }
  });
});
