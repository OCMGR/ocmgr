import { link, schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  linkMeta,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { directContext } from '../src/context.js';
import { split_identity } from '../src/tools/identity.js';

describe.skipIf(databaseUrl() === null)('split identity surface', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it('returns and relabels every separated component even when the selected account keeps its id', async () => {
    const workspaceId = await seedWorkspace(t.system);
    const centre = await t.db.tenant(workspaceId, async (tx) => {
      const connectionId = await seedConnection(tx);
      const centre = await seedIdentity(tx, connectionId, { activity: 3 });
      for (let n = 0; n < 2; n++) {
        const other = await seedIdentity(tx, connectionId);
        await link(tx, centre.id, other.id, linkMeta());
      }
      return centre;
    });
    const relabelled: string[][] = [];
    const ctx = directContext({
      db: t.db,
      workspaceId,
      writeEnabled: true,
      relabel: async (members) => {
        relabelled.push([...members]);
      },
    });
    const preview = await split_identity.handler(ctx, {
      member_id: centre.memberId,
      identity_id: centre.id,
      dry_run: true,
    });
    expect(preview).toMatchObject({ dryRun: true, linksRemoved: 2, auditIds: [] });
    expect(relabelled).toEqual([]);
    expect(
      await t.db.tenant(workspaceId, (tx) =>
        tx.select().from(schema.members).where(eq(schema.members.status, 'active')),
      ),
    ).toHaveLength(1);
    const result = split_identity.output.parse(
      await split_identity.handler(ctx, {
        member_id: centre.memberId,
        identity_id: centre.id,
      }),
    );
    const active = await t.db.tenant(workspaceId, (tx) =>
      tx
        .select({ id: schema.members.id })
        .from(schema.members)
        .where(eq(schema.members.status, 'active')),
    );
    const ids = active.map((member) => member.id).sort();
    expect(ids).toHaveLength(3);
    expect(result.toMemberId).toBe(centre.memberId);
    expect(result.members.sort()).toEqual(ids);
    expect(relabelled).toHaveLength(1);
    expect(relabelled[0]?.sort()).toEqual(ids);
  });
});
