import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CLI_BIN } from '../../db/test/cli-build.js';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';

describe.skipIf(databaseUrl() === null)('compiled CLI empty workspace rotation', () => {
  let h: TestDatabase;
  let ws: string;
  const masterKeys = `test:${randomBytes(32).toString('base64')}`;
  beforeAll(async () => {
    h = await freshDatabase();
    ws = await seedWorkspace(h.system);
  });
  afterAll(async () => h?.close());
  const run = (id: string, dryRun: boolean) =>
    spawnSync(
      process.execPath,
      [CLI_BIN, 'keys', 'rotate-workspace', id, '--json', ...(dryRun ? ['--dry-run'] : [])],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          DATABASE_URL: h.url,
          OCMGR_WORKSPACE: ws,
          OCMGR_MASTER_KEYS: masterKeys,
        },
      },
    );
  it.each([false, true])(
    'returns NOT_FOUND/exit 3 for an unknown workspace (dryRun=%s)',
    (dryRun) => {
      const id = randomUUID();
      const result = run(id, dryRun);
      expect(result.status, result.stderr).toBe(3);
      expect(result.stdout).toBe('');
      expect(JSON.parse(result.stderr)).toMatchObject({
        error: {
          code: 'NOT_FOUND',
          message: `no workspace ${id}`,
        },
      });
      expect(result.stderr).not.toContain(masterKeys);
    },
  );
  it.each([false, true])('preserves the existing empty workspace no-op (dryRun=%s)', (dryRun) => {
    const result = run(ws, dryRun);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      workspaceId: ws,
      active: 'test',
      values: 0,
      ...(dryRun ? { dryRun: true, current: null } : {}),
    });
  });
});
