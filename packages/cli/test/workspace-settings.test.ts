import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  it('takes a logo from a file, shows it, and removes it', async () => {
    const ws = await seedWorkspace(t.system);
    const dir = await mkdtemp(join(tmpdir(), 'ocmgr-logo-'));
    try {
      const png = join(dir, 'logo.png');
      // A 1×1 PNG.
      await writeFile(
        png,
        Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
          'base64',
        ),
      );
      const initials = { logo: { source: null, foundFrom: null } };
      const uploaded = { logo: { source: 'upload', foundFrom: null } };
      expect(await settings(ws, ['--logo', png, '--dry-run'])).toMatchObject(uploaded);
      const show = async () =>
        JSON.parse(
          (
            await exec(process.execPath, [CLI_BIN, 'workspace', 'settings', 'show', '--json'], {
              env: { ...process.env, DATABASE_URL: t.url, OCMGR_WORKSPACE: ws },
            })
          ).stdout,
        );
      expect(await show()).toMatchObject(initials);
      expect(await settings(ws, ['--logo', png])).toMatchObject(uploaded);
      expect(await show()).toMatchObject(uploaded);
      const words = join(dir, 'words.png');
      await writeFile(words, 'hello');
      await expect(settings(ws, ['--logo', words])).rejects.toMatchObject({
        code: 2,
        stderr: expect.stringContaining('not an image Datum can read'),
      });
      await expect(settings(ws, ['--logo', join(dir, 'missing.png')])).rejects.toMatchObject({
        code: 2,
        stderr: expect.stringContaining('could not read'),
      });
      expect(await settings(ws, ['--no-logo'])).toMatchObject(initials);
      const refreshed = await exec(
        process.execPath,
        [CLI_BIN, 'workspace', 'refresh-logo', '--json'],
        { env: { ...process.env, DATABASE_URL: t.url, OCMGR_WORKSPACE: ws } },
      );
      expect(JSON.parse(refreshed.stdout)).toEqual({
        source: null,
        foundFrom: null,
        asked: 0,
        failed: [],
      });
    } finally {
      await rm(dir, { recursive: true });
    }
  }, 60_000);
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
