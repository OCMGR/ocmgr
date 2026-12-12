import { spawnSync } from 'node:child_process';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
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
describe.skipIf(databaseUrl() === null)('CLI named merge anchors', () => {
  let t: TestDatabase;
  let ws: string;
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
  });
  afterAll(async () => {
    await t?.close();
  });
  const cli = (args: string[]) => {
    const result = spawnSync(process.execPath, [BIN, ...args, '--json'], {
      encoding: 'utf8',
      env: { ...process.env, DATABASE_URL: t.url, OCMGR_WORKSPACE: ws },
    });
    expect(result.status).toBe(0);
    return JSON.parse(result.stdout) as {
      memberId: string;
      linkId: string;
      identities: { identityId: string }[];
    };
  };
  it('merges Cy with Bob’s old id, then undo keeps Cy off Ada', async () => {
    const { ada, bob, cy } = await t.db.tenant(ws, async (tx) => {
      const c = await seedConnection(tx);
      return {
        ada: await seedIdentity(tx, c, { activity: 3, id: '00000000-0000-4000-8000-000000000001' }),
        bob: await seedIdentity(tx, c, { id: '00000000-0000-4000-8000-000000000002' }),
        cy: await seedIdentity(tx, c, { id: '00000000-0000-4000-8000-000000000003' }),
      };
    });
    const first = cli(['members', 'merge', ada.memberId, bob.memberId, '--reason', 'Ada–Bob']);
    const second = cli(['members', 'merge', cy.memberId, bob.memberId, '--reason', 'Cy–Bob']);
    const [edge] = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.links).where(eq(schema.links.id, second.linkId)),
    );
    expect([edge?.aIdentityId, edge?.bIdentityId].sort()).toEqual([bob.id, cy.id].sort());
    expect(edge?.evidence).toMatchObject({ members: [cy.memberId, bob.memberId] });
    cli(['merge', 'undo', first.linkId, '--force', '--reason', 'Ada is not Bob']);
    const rows = await t.db.tenant(ws, (tx) => tx.select().from(schema.identities));
    expect(rows.find((i) => i.id === ada.id)?.memberId).toBe(ada.memberId);
    expect(rows.find((i) => i.id === cy.id)?.memberId).toBe(
      rows.find((i) => i.id === bob.id)?.memberId,
    );
  });
});
