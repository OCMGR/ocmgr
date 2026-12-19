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

const execute = promisify(execFile);
describe.skipIf(databaseUrl() === null)('source health CLI parity', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('lists the shared fields and agrees with connection show health', async () => {
    const ws = await seedWorkspace(t.system);
    const id = await t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .insert(schema.connections)
        .values({
          kind: 'slack',
          name: 'Export',
          config: { connector: 'slack-export', path: '/not-opened.zip' },
        })
        .returning();
      if (!row) throw new Error('Missing fixture');
      return row.id;
    });
    const env = { ...process.env, DATABASE_URL: t.url, OCMGR_WORKSPACE: ws };
    const cli = async (args: string[]) =>
      JSON.parse(
        (await execute(process.execPath, [CLI_BIN, ...args, '--json'], { env, timeout: 30000 }))
          .stdout,
      );
    const list = await cli(['connection', 'list']);
    const show = await cli(['connection', 'show', id]);
    expect(list.connections).toEqual([
      expect.objectContaining({
        id,
        health: { state: 'never' },
        runs7d: {
          total: 0,
          failed: 0,
          days: Array.from({ length: 7 }, () => ({
            startedAt: expect.any(String),
            total: 0,
            failed: 0,
          })),
        },
        matching: { verifiedEmailAccounts: 0, share: null, reason: 'export_has_no_emails' },
      }),
    ]);
    expect(show.health).toEqual(list.connections[0].health);
    expect(list.connections[0]).not.toHaveProperty('config');
  });
});
