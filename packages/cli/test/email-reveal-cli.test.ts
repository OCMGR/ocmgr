import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { schema } from '@ocmgr/db';
import { listAudit } from '@ocmgr/engine';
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
describe.skipIf(databaseUrl() === null)('email reveal CLI parity', () => {
  let t: TestDatabase;
  let ws: string;
  let memberId: string;
  let otherMemberId: string;
  const call = async (...args: string[]) =>
    JSON.parse(
      (
        await exec(process.execPath, [CLI_BIN, ...args, '--json'], {
          env: { ...process.env, DATABASE_URL: t.url, OCMGR_WORKSPACE: ws },
        })
      ).stdout,
    );
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'github');
      const a = await seedIdentity(tx, connectionId, { externalId: 'ada@example.com' });
      const b = await seedIdentity(tx, connectionId, { externalId: 'ada.b@example.com' });
      memberId = a.memberId;
      otherMemberId = b.memberId;
      await tx.insert(schema.memberProfiles).values({
        memberId,
        attrs: { email: ['ada@example.com'] },
      });
      const [aIdentityId, bIdentityId] = [a.id, b.id].sort() as [string, string];
      await tx.insert(schema.reviewItems).values({
        aIdentityId,
        bIdentityId,
        score: 0.88,
        logit: 2,
        breakdown: {},
      });
    });
  });
  afterAll(async () => {
    await t?.close();
  });
  it('shares the masked schema and automatically audits both terminal reveal commands', async () => {
    const masked = await call('members', 'show', memberId, '--fields', 'emails_masked');
    expect(masked.emailsMasked).toEqual(['a***@example.com']);
    expect(masked.emails).toBeUndefined();
    expect((await t.db.tenant(ws, (tx) => listAudit(tx))).total).toBe(0);
    expect((await call('members', 'show', memberId, '--fields', 'emails')).emails).toEqual([
      'ada@example.com',
    ]);
    const queue = await call('review', 'list', '--unmask', 'emails');
    expect(JSON.stringify(queue)).toContain('ada.b@example.com');
    await call('review', 'list', '--unmask', 'emails');
    const audit = await t.db.tenant(ws, (tx) =>
      listAudit(tx, { action: 'member.emails_revealed' }),
    );
    expect(audit.total).toBe(2);
    expect(audit.events.map((event) => event.subjects.memberIds)).toEqual([
      [otherMemberId],
      [memberId],
    ]);
    for (const event of audit.events) {
      expect(event.actor).toMatchObject({ type: 'operator', id: expect.any(String) });
      expect(event.surface).toBe('cli');
    }
    await expect(call('review', 'list', '--unmask', 'everything')).rejects.toThrow();
  });
});
