import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fakeConfig as devConfig, fakeDev } from '../../connectors/dev/test/fake-dev.js';
import {
  fakeConfig as discordConfig,
  fakeDiscord,
} from '../../connectors/discord/test/fake-discord.js';
import {
  fakeMeetup,
  fakeConfig as meetupConfig,
} from '../../connectors/meetup/test/fake-meetup.js';
import {
  fakeStackoverflow,
  fakeConfig as stackoverflowConfig,
} from '../../connectors/stackoverflow/test/fake-stackoverflow.js';
import { CLI_BIN } from '../../db/test/cli-build.js';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';

const execute = promisify(execFile);
describe.skipIf(databaseUrl() === null)('native connector CLI lifecycle', () => {
  let db: TestDatabase;
  let workspace: string;
  beforeAll(async () => {
    db = await freshDatabase();
    workspace = await seedWorkspace(db.system);
  });
  afterAll(async () => {
    await db?.close();
  });
  it.each([
    ['verint', { baseUrl: 'https://community.example', version: '13' }],
    ['bettermode', { networkId: 'network' }],
    ['circle', { communityId: '123', monthlyRequestBudget: 4000 }],
    ['flarum', { baseUrl: 'https://forum.example', version: '1.8', userId: '9' }],
  ] as const)(
    '%s exposes setup and persists validated config through the binary',
    async (kind, config) => {
      const env = {
        ...process.env,
        DATABASE_URL: db.url,
        OCMGR_WORKSPACE: workspace,
        // Denying private destinations, the default, would make this test depend on DNS.
        OCMGR_EGRESS_PRIVATE: 'allow',
      };
      const setup = await execute(
        process.execPath,
        [CLI_BIN, 'connection', 'setup', kind, '--json'],
        { env, timeout: 30000 },
      );
      expect(JSON.parse(setup.stdout)).toBeTruthy();
      const result = await execute(
        process.execPath,
        [
          CLI_BIN,
          'connection',
          'create',
          '--kind',
          kind,
          '--config',
          JSON.stringify(config),
          '--json',
        ],
        { env, timeout: 30000 },
      );
      const created = JSON.parse(result.stdout) as { id: string };
      expect(created.id).toBeTruthy();
      const shown = await execute(
        process.execPath,
        [CLI_BIN, 'connection', 'show', created.id, '--json'],
        { env, timeout: 30000 },
      );
      expect(JSON.parse(shown.stdout)).toMatchObject({
        kind,
        config: expect.objectContaining(config),
      });
    },
  );
  const cases = [
    {
      kind: 'stackoverflow',
      fake: fakeStackoverflow,
      config: stackoverflowConfig,
      credential: 'STACKEXCHANGE_KEY',
    },
    { kind: 'dev', fake: fakeDev, config: devConfig, credential: 'DEV_API_KEY' },
    { kind: 'discord', fake: fakeDiscord, config: discordConfig, credential: 'DISCORD_BOT_TOKEN' },
    { kind: 'meetup', fake: fakeMeetup, config: meetupConfig, credential: 'MEETUP_ACCESS_TOKEN' },
  ];
  it.each(cases)(
    '$kind creates, verifies, ingests and reads members through the binary',
    async ({ kind, fake, config, credential }) => {
      const server = await fake();
      const env = {
        ...process.env,
        // The provider in this test is a loopback server.
        OCMGR_EGRESS_PRIVATE: 'allow',
        DATABASE_URL: db.url,
        OCMGR_WORKSPACE: workspace,
        [credential]: 'test-credential',
      };
      // Async child processes keep the fake HTTP server's event loop alive.
      async function cli<T>(args: string[]): Promise<T> {
        const result = await execute(process.execPath, [CLI_BIN, ...args, '--json'], {
          env,
          timeout: 90_000,
        });
        return JSON.parse(result.stdout) as T;
      }
      try {
        const connection = await cli<{ id: string }>([
          'connection',
          'create',
          '--kind',
          kind,
          '--config',
          JSON.stringify({ ...config, pageSize: 10, baseUrl: server.baseUrl }),
        ]);
        expect(connection.id).toBeTruthy();
        await expect(
          cli([
            'connection',
            'create',
            '--kind',
            kind,
            '--config',
            JSON.stringify({ ...config, baseURL: server.baseUrl }),
          ]),
        ).rejects.toMatchObject({ code: 2, stderr: expect.stringContaining('baseURL') });
        await expect(
          cli(['connection', 'update', connection.id, '--config', '{"connector":"other"}']),
        ).rejects.toMatchObject({ code: 2, stderr: expect.stringContaining('connector') });
        await expect(
          cli(['connection', 'update', connection.id, '--config', '{"pageSze":10}']),
        ).rejects.toMatchObject({ code: 2, stderr: expect.stringContaining('pageSze') });
        const updated = await cli<{ config: { connector: string } }>([
          'connection',
          'update',
          connection.id,
          '--config',
          '{"pageSize":10}',
        ]);
        expect(updated.config.connector).toBe(kind);
        await cli(['connection', 'discover', connection.id]);
        const verified = await cli<{ ok: boolean }>(['connection', 'verify', connection.id]);
        expect(verified.ok).toBe(true);
        await cli(['ingest', connection.id]);
        await cli(['profiles', 'rebuild']);
        const members = await cli<unknown>(['members', 'search', '--source', kind]);
        expect(JSON.stringify(members)).toContain('Ada Lovelace');
        const activity = await cli<unknown>(['activity', '--source', kind]);
        expect(JSON.stringify(activity)).not.toContain('PRIVATE MESSAGE TEXT');
        expect(server.requests.length).toBeGreaterThan(2);
      } finally {
        await server.close();
      }
    },
    120_000,
  );
});
