import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { listLinks } from '../src/unmerge.js';

describe.skipIf(databaseUrl() === null)(
  'member link inspection with large identity histories',
  () => {
    let t: TestDatabase;
    beforeAll(async () => {
      t = await freshDatabase();
    });
    afterAll(async () => {
      await t?.close();
    });

    it('can inspect retained links without binding each identity twice', async () => {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const connection = await seedConnection(tx);
        const member = randomUUID();
        await tx.insert(schema.members).values({ id: member });
        // A member can carry many per-registration identities, or need repair
        // after a historical oversized merge. Inspection must remain available.
        const ids = await tx.execute<{ id: string }>(sql`
        insert into identities(workspace_id,connection_id,member_id,source_kind,external_id)
        select ${ws}::uuid, ${connection}::uuid, ${member}::uuid, 'generic', 'registration-' || n
        from generate_series(1,32768) n returning id`);
        const ends = [ids.rows[0]?.id, ids.rows[ids.rows.length - 1]?.id].sort() as [
          string,
          string,
        ];
        const otherMember = randomUUID();
        await tx.insert(schema.members).values({ id: otherMember });
        const low = '00000000-0000-0000-0000-000000000001';
        const high = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
        await tx.insert(schema.identities).values(
          [low, high].map((id) => ({
            id,
            memberId: otherMember,
            connectionId: connection,
            sourceKind: 'generic' as const,
            externalId: id,
          })),
        );
        const removal = { removedAt: new Date(), removedByType: 'system' as const };
        const links = await tx
          .insert(schema.links)
          .values(
            [
              { aIdentityId: ends[0], bIdentityId: ends[1] },
              { aIdentityId: low, bIdentityId: ends[0], ...removal },
              { aIdentityId: ends[1], bIdentityId: high, ...removal },
              { aIdentityId: low, bIdentityId: high, ...removal },
            ].map((pair) => ({
              ...pair,
              confidence: 1,
              method: 'manual',
              createdByType: 'system' as const,
            })),
          )
          .returning({ id: schema.links.id });
        const result = await listLinks(tx, { memberId: member, includeRemoved: true }).catch(
          (error: unknown) => ({
            databaseError: (error as { cause?: { code?: string } }).cause?.code ?? 'query_failed',
          }),
        );
        expect(result).toMatchObject({ total: 3 });
        if ('links' in result) {
          expect(result.links.map((link) => link.linkId).sort()).toEqual(
            links
              .slice(0, 3)
              .map((link) => link.id)
              .sort(),
          );
        }
        expect(await listLinks(tx, { memberId: member })).toMatchObject({
          total: 1,
          links: [{ linkId: links[0]?.id }],
        });
      });
    });
  },
);
