import { spawnSync } from 'node:child_process';
import { schema } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';

const BIN = new URL('../dist/bin.js', import.meta.url).pathname;
describe.skipIf(databaseUrl() === null)('CLI review batches', () => {
  let t: TestDatabase;
  let ws: string;
  let id: string;
  let connection: string;
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    id = await t.db.tenant(ws, async (tx) => {
      connection = await seedConnection(tx);
      const a = await seedIdentity(tx, connection);
      const b = await seedIdentity(tx, connection);
      const [x, y] = [a.id, b.id].sort() as [string, string];
      const [item] = await tx
        .insert(schema.reviewItems)
        .values({
          aIdentityId: x,
          bIdentityId: y,
          score: 0.9,
          logit: 2,
          breakdown: { tier: 'probabilistic', signals: [], anchors: [] },
        })
        .returning({ id: schema.reviewItems.id });
      return item?.id as string;
    });
  });
  afterAll(async () => {
    await t?.close();
  });
  const cli = (args: string[], status = 0) => {
    const result = spawnSync(process.execPath, [BIN, 'review', ...args, '--json'], {
      encoding: 'utf8',
      env: { ...process.env, DATABASE_URL: t.url, OCMGR_WORKSPACE: ws },
    });
    expect(result.status, result.stderr + result.stdout).toBe(status);
    return result.stdout ? JSON.parse(result.stdout) : undefined;
  };
  it('shares queue bounds and both preview/decision forms with the tool schema', () => {
    expect(cli(['list', '--connection', connection, '--max-score', '0.95'])).toMatchObject({
      total: 1,
      oldestOpenAt: expect.any(String),
      items: [{ id, createdAt: expect.any(String) }],
    });
    expect(cli(['list', '--max-score', '0.9'])).toMatchObject({ total: 0 });
    expect(cli(['decide', id, '--merge', '--dry-run'])).toMatchObject({
      dryRun: true,
      preview: { member: { sources: ['github'] } },
    });
    expect(cli(['decide', '--ids', id, '--merge', '--dry-run'])).toMatchObject({
      dryRun: true,
      decided: [{ reviewItemId: id }],
      preview: [{ id }],
    });
    expect(cli(['list'])).toMatchObject({ total: 1 });
    cli(['decide', id, '--ids', id, '--skip'], 2);
    cli(['decide', '--ids', `${id},${id}`, '--skip'], 2);
    cli(['decide', '--skip'], 2);
    expect(cli(['decide', '--ids', id, '--skip'])).toMatchObject({
      groupId: expect.any(String),
      decided: [{ reviewItemId: id, status: 'skipped' }],
    });
    expect(cli(['decide', '--ids', id, '--skip'])).toMatchObject({
      decided: [{ alreadyDecided: true }],
      auditIds: [],
    });
  });
});
