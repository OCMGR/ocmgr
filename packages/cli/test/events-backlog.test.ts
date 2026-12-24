import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { schema } from '@ocmgr/db';
import { ListEventsOutput } from '@ocmgr/mcp';
import { describe, expect, it } from 'vitest';
import { CLI_BIN } from '../../db/test/cli-build.js';
import { databaseUrl, freshDatabase, seedWorkspace } from '../../db/test/harness.js';

const exec = promisify(execFile);
describe.skipIf(databaseUrl() === null)('events list --summary', () => {
  it('prints the shared shape and keeps the default read minimal', async () => {
    const t = await freshDatabase();
    try {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, (tx) =>
        tx.insert(schema.outboundEvents).values({ topic: 'member.created', payload: {} }),
      );
      for (const configured of [false, true]) {
        const env = {
          ...process.env,
          DATABASE_URL: t.url,
          OCMGR_WORKSPACE: ws,
          OUTPOST_URL: configured ? 'https://unused.example' : '',
          OUTPOST_API_KEY: configured ? 'test' : '',
        };
        const run = async (flags: string[]) =>
          JSON.parse(
            (
              await exec(
                process.execPath,
                [CLI_BIN, 'events', 'list', '--json', '--limit', '1', ...flags],
                { env },
              )
            ).stdout,
          );
        expect(await run([])).not.toHaveProperty('summary');
        const result = ListEventsOutput.parse(await run(['--summary']));
        expect(result.summary).toEqual({
          configured,
          pending: 1,
          failedRetrying: 0,
          stopped: 0,
          unpublished: 0,
          oldestPendingSeconds: expect.any(Number),
        });
      }
    } finally {
      await t.close();
    }
  });
});

it.skipIf(databaseUrl() === null)(
  'explains an unactivated backlog and handles absent event resources',
  async () => {
    const t = await freshDatabase();
    try {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, (tx) =>
        tx.insert(schema.outboundEvents).values({ topic: 'member.created', payload: {} }),
      );
      const env = {
        ...process.env,
        DATABASE_URL: t.url,
        OCMGR_WORKSPACE: ws,
        OUTPOST_URL: '',
        OUTPOST_API_KEY: '',
      };
      const run = (args: string[]) =>
        exec(process.execPath, [CLI_BIN, 'events', ...args, '--json'], { env });
      expect(JSON.parse((await run(['destination', 'types'])).stdout)).toMatchObject({
        configured: false,
        types: [
          { type: 'claude_routine' },
          { type: 'chatgpt_workspace_agent' },
          { type: 'n8n' },
          { type: 'zapier' },
          { type: 'discourse_workflows' },
        ],
      });
      const preview = JSON.parse((await run(['publish', '--dry-run'])).stdout);
      expect(preview).toMatchObject({ matched: 0, pendingRemaining: 1, dryRun: true });
      expect(preview.hint).toContain('ocmgr events delivery start');
      expect(preview.hint).toContain('--since');
      expect(
        JSON.parse((await run(['subscriptions', 'cancel', `sub_${'a'.repeat(64)}`])).stdout),
      ).toEqual({ canceled: false });
      expect(JSON.parse((await run(['attempts'])).stdout)).toMatchObject({ attempts: [] });
      for (const [args, exit, code] of [
        [['show', '00000000-0000-0000-0000-000000000000'], 3, 'NOT_FOUND'],
        [['show', 'notauuid'], 2, 'USAGE'],
        [['attempt', 'show', 'missing'], 3, 'NOT_FOUND'],
        [['list', '--topic', 'member.tagd'], 2, 'USAGE'],
        [['list', '--status', 'sent'], 2, 'USAGE'],
        [['list', '--cursor', 'bogus'], 2, 'USAGE'],
      ] as const) {
        const failure = await run([...args]).catch((e) => e);
        expect(failure.code).toBe(exit);
        const error = JSON.parse(failure.stderr).error;
        expect(error.code).toBe(code);
        expect(error.hint).toBeTruthy();
        if (args.some((arg) => arg === 'bogus')) expect(error.message).toContain('--cursor');
      }
    } finally {
      await t.close();
    }
  },
);
