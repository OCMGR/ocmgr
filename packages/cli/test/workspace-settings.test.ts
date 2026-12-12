import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CLI_BIN } from '../../db/test/cli-build.js';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';

const exec = promisify(execFile);
describe.skipIf(databaseUrl() === null)('workspace settings identity', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('returns the selected workspace name, id and canonical MCP URL', async () => {
    const first = await seedWorkspace(t.system, 'first', 'First community');
    const second = await seedWorkspace(t.system, 'second', 'Second community');
    for (const [id, name] of [
      [first, 'First community'],
      [second, 'Second community'],
    ] as const) {
      const result = await exec(
        process.execPath,
        [CLI_BIN, 'workspace', 'settings', 'show', '--json'],
        {
          env: {
            ...process.env,
            DATABASE_URL: t.url,
            OCMGR_WORKSPACE: id,
            OCMGR_PUBLIC_URL: 'https://ocmgr.example/',
          },
        },
      );
      expect(JSON.parse(result.stdout)).toMatchObject({
        workspaceId: id,
        workspaceName: name,
        mcpUrl: `https://ocmgr.example/mcp/${id}`,
      });
    }
  });
});
