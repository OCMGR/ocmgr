/**
 * Undoing a bulk undo asks, for every merge it puts back, whether somebody has
 * said since that the two are not the same. The engine asks before the insert
 * and the database's own trigger asks again. Neither may read the workspace's
 * other assertions, whatever the statistics say (ADR 0039).
 */
import { link } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  linkMeta,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  userActor,
} from '../../db/test/harness.js';
import { bulkUnmerge, undoGroup } from '../src/unmerge-bulk.js';

const population = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1' ? 8_000 : 800;

it.skipIf(databaseUrl() === null)(
  'puts merges back without reading every "not the same" on file',
  async () => {
    const t = await freshDatabase();
    try {
      await t.superuser.query(
        'alter table identities set(autovacuum_enabled=false);alter table negative_assertions set(autovacuum_enabled=false)',
      );
      const seed = async () => {
        const ws = await seedWorkspace(t.system);
        const group = await t.db.tenant(ws, async (tx) => {
          const c = await seedConnection(tx);
          const accounts: string[] = [];
          for (let n = 0; n < 6; n++) accounts.push((await seedIdentity(tx, c)).id);
          const [a, b, x, y, p, q] = accounts as [string, string, string, string, string, string];
          await link(tx, a, b, linkMeta());
          await link(tx, x, y, linkMeta());
          await link(tx, p, q, linkMeta());
          const undo = await bulkUnmerge(tx, {
            filter: { connectionId: c },
            by: userActor,
            reason: 'plan fixture',
            allowRelink: true,
          });
          if (!undo.groupId) throw Error('missing undo group');
          await tx.execute(sql`with m as (
            insert into members(id) select gen_random_uuid() from generate_series(1,${population}) returning id
          ) insert into identities(connection_id,source_kind,external_id,member_id)
            select ${c}::uuid,'github','other:'||id::text,id from m`);
          await tx.execute(sql`with other as (
            select id, lead(id) over (order by id) as next from identities where external_id like 'other:%'
          ) insert into negative_assertions(a_identity_id,b_identity_id,author_type,group_id)
            select id,next,'user',gen_random_uuid() from other where next is not null`);
          // One pair somebody has answered since, in each direction of the undone link.
          for (const [one, two] of [
            [a, b],
            [y, x],
          ] as const)
            await tx.execute(sql`insert into negative_assertions(a_identity_id,b_identity_id,author_type,group_id)
              values(least(${one}::uuid,${two}::uuid),greatest(${one}::uuid,${two}::uuid),'user',gen_random_uuid())`);
          return undo.groupId;
        });
        return { ws, group };
      };
      const healthy = await seed();
      await t.superuser.query('analyze identities;analyze negative_assertions');
      const unseen = await seed();
      for (const [label, f] of [
        ['healthy', healthy],
        ['stale', unseen],
      ] as const) {
        const { result, read } = await t.db.tenant(f.ws, async (tx) => {
          const result = await undoGroup(tx, f.group, { by: userActor });
          // Counts what the trigger read too, which no captured statement shows.
          const [row] = (
            await tx.execute<{ n: number }>(sql`
              select (coalesce(seq_tup_read,0)+coalesce(idx_tup_fetch,0))::int as n
              from pg_stat_xact_user_tables where relname='negative_assertions'`)
          ).rows;
          return { result, read: row?.n };
        });
        expect(result.relinked, label).toBe(1);
        expect(
          result.skipped.filter((row) => row.reason.includes('not the same person')),
          label,
        ).toHaveLength(2);
        // Revoking the undone batch's own assertions may read them all, once.
        expect(read, label).toBeLessThan(population * 1.5);
      }
    } finally {
      await t.close();
    }
  },
);
