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
describe.skipIf(databaseUrl() === null)('workspace settings', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  const settings = async (ws: string, args: string[], env: NodeJS.ProcessEnv = {}) => {
    const result = await exec(
      process.execPath,
      [CLI_BIN, 'workspace', 'settings', 'set', ...args, '--json'],
      {
        env: { ...process.env, DATABASE_URL: t.url, OCMGR_WORKSPACE: ws, ...env },
      },
    );
    return JSON.parse(result.stdout);
  };
  it('honours the final privacy and authentication flags and leaves omitted settings alone', async () => {
    const ws = await seedWorkspace(t.system);
    const set = (...args: string[]) => settings(ws, args);
    const expected = {
      requireTwoFactor: false,
      judgmentEnabled: false,
      eventsIncludePersonalData: false,
    };
    expect(
      await set(
        '--require-two-factor',
        '--no-require-two-factor',
        '--judgment-enabled',
        '--no-judgment-enabled',
        '--events-include-personal-data',
        '--no-events-include-personal-data',
      ),
    ).toMatchObject(expected);
    expect(await set('--sso-default-role', 'viewer')).toMatchObject(expected);
  });
  it('refuses a blank usage cap without confusing it with an explicit zero', async () => {
    const ws = await seedWorkspace(t.system);
    const set = (cap: string) =>
      settings(ws, ['--usage-cap-events', cap], {
        OCMGR_BILLING: 'polar',
        POLAR_ACCESS_TOKEN: 'test',
        POLAR_WEBHOOK_SECRET: 'test',
        POLAR_PRODUCT_STARTER: 'starter',
        POLAR_PRODUCT_PRO: 'pro',
        POLAR_SERVER: 'sandbox',
      });
    await expect(set('  ')).rejects.toMatchObject({ stderr: expect.stringContaining('USAGE') });
    expect(await set('0')).toHaveProperty('usageCapEvents', 0);
    expect(await set('null')).toHaveProperty('usageCapEvents', null);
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
