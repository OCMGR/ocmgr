import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { recordEvent } from '@ocmgr/events';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CLI_BIN } from '../../db/test/cli-build.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';

const exec = promisify(execFile);
describe.skipIf(databaseUrl() === null)('CLI idempotency keys', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('replays a note and validates key length through the common schema', async () => {
    const ws = await seedWorkspace(t.system);
    const member = await t.db.tenant(ws, async (tx) => seedIdentity(tx, await seedConnection(tx)));
    const event = await t.db.tenant(ws, (tx) =>
      recordEvent(tx, {
        topic: 'member.created',
        data: { member_id: member.memberId, sources: [] },
      }),
    );
    const args = [
      CLI_BIN,
      'notes',
      'add',
      'member',
      member.memberId,
      '--event-id',
      event.id,
      '--body',
      'Follow up',
      '--request-id',
      'cli-note',
      '--json',
      '--idempotency-key',
    ];
    const env = { ...process.env, DATABASE_URL: t.url, OCMGR_WORKSPACE: ws };
    const call = async (key: string) =>
      JSON.parse((await exec(process.execPath, [...args, key], { env })).stdout);
    const first = await call('event:cli');
    expect(first.idempotency_replayed).toBe(false);
    expect(await call('event:cli')).toEqual({
      ...first,
      replayed: true,
      idempotency_replayed: true,
    });
    const regenerated = JSON.parse(
      (
        await exec(
          process.execPath,
          [...args.map((a) => (a === 'Follow up' ? 'Regenerated note' : a)), 'event:cli'],
          { env },
        )
      ).stdout,
    );
    expect(regenerated).toMatchObject({ id: first.id, replayed: true, input_differed: true });
    await expect(call('x'.repeat(201))).rejects.toMatchObject({ code: 2 });
  }, 60_000);
});
