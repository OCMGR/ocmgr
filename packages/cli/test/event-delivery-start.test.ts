import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { schema } from '@ocmgr/db';
import { StartEventDeliveryOutput } from '@ocmgr/mcp';
import { describe, expect, it } from 'vitest';
import { CLI_BIN } from '../../db/test/cli-build.js';
import { databaseUrl, freshDatabase, seedWorkspace } from '../../db/test/harness.js';
import { fakeDeliveryServer } from '../../events/test/fake-server.js';

const exec = promisify(execFile);
describe.skipIf(databaseUrl() === null)('B14 CLI parity', () => {
  it('starts delivery without replay and exposes prefix, attempt since and ops fields as JSON', async () => {
    const t = await freshDatabase();
    const fake = await fakeDeliveryServer();
    try {
      const ws = await seedWorkspace(t.system);
      const env = {
        ...process.env,
        DATABASE_URL: t.url,
        OCMGR_WORKSPACE: ws,
        OUTPOST_URL: fake.url,
        OUTPOST_API_KEY: 'test-key',
      };
      const run = async (...args: string[]) =>
        JSON.parse((await exec(process.execPath, [CLI_BIN, ...args, '--json'], { env })).stdout);
      const [event] = await t.db.tenant(ws, (tx) =>
        tx
          .insert(schema.outboundEvents)
          .values({ topic: 'segment.member_entered', payload: {} })
          .returning({ id: schema.outboundEvents.id }),
      );
      if (!event) throw new Error('Missing test event');
      expect(await run('events', 'delivery', 'start', '--dry-run')).toMatchObject({ dryRun: true });
      expect(fake.calls).toEqual([]);
      const started = StartEventDeliveryOutput.parse(await run('events', 'delivery', 'start'));
      expect(started).toMatchObject({
        configured: true,
        ok: true,
        eventsDeliverySince: expect.any(String),
      });
      expect(await run('events', 'delivery', 'start')).toEqual(started);
      expect(fake.calls.some((call) => call.path === '/publish')).toBe(false);
      expect((await run('events', 'list', '--topic-prefix', 'segment.')).events).toHaveLength(1);
      await expect(
        run('events', 'list', '--topic', 'member.created', '--topic-prefix', 'segment.'),
      ).rejects.toMatchObject({ code: 2, stderr: expect.stringContaining('USAGE') });
      const since = '2026-10-01T00:00:00Z';
      for (const [id, time] of [
        ['new', since],
        ['old', '2026-09-01T00:00:00Z'],
      ])
        fake.attempts.push({
          id,
          tenant_id: ws,
          event_id: event.id,
          destination_id: 'dest',
          status: 'failed',
          time,
        });
      expect((await run('events', 'attempts', '--since', since)).attempts).toMatchObject([
        { id: 'new', topic: 'segment.member_entered' },
      ]);
      expect(await run('events', 'attempt', 'show', 'new')).toMatchObject({
        topic: 'segment.member_entered',
      });
      await expect(run('events', 'attempts', '--since', 'bad')).rejects.toMatchObject({ code: 2 });
      expect((await run('jobs', 'status')).events).toMatchObject({
        unpublished: 0,
        oldestWaitingSeconds: expect.any(Number),
      });
    } finally {
      await t.close();
      await fake.close();
    }
  }, 120_000);
});
