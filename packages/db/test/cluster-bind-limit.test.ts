/**
 * The cluster reads and writes past Postgres's bind-parameter limit.
 *
 * The wire protocol counts a statement's parameters in an Int16, so an `IN`
 * list built from more than 65,535 ids is refused before it runs. The nightly
 * rebuild (and `restore --decisions`, which ends in one) reads the activity of
 * *every* identity in the workspace, so those reads must be batched. Otherwise
 * a restore would fail after its links had committed, leaving
 * `identities.member_id` stale for a re-run with nothing left to restore.
 */
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rebuildMemberCache } from '../src/cluster.js';
import { activityByIdentity } from '../src/cluster-persist.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from './harness.js';

const PAST_THE_LIMIT = 66_000;

describe.skipIf(databaseUrl() === null)('cluster past the bind-parameter limit', () => {
  let t: TestDatabase;

  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it('activityByIdentity counts across more ids than one statement may bind', async () => {
    const ws = await seedWorkspace(t.system);
    const connectionId = await t.db.tenant(ws, (tx) => seedConnection(tx));
    const real = await t.db.tenant(ws, (tx) => seedIdentity(tx, connectionId, { activity: 3 }));
    const ids: string[] = Array.from({ length: PAST_THE_LIMIT }, () => randomUUID());
    ids.push(real.id);
    const activity = await t.db.tenant(ws, (tx) => activityByIdentity(tx, ids));
    expect([...activity]).toEqual([[real.id, 3]]);
  });

  it('rebuildMemberCache reads a workspace with more identities than one statement may bind', async () => {
    const ws = await seedWorkspace(t.system);
    const connectionId = await t.db.tenant(ws, (tx) => seedConnection(tx));
    await t.db.tenant(ws, (tx) =>
      tx.execute(sql`
        with m as (
          insert into members select from generate_series(1, ${PAST_THE_LIMIT}) returning id
        )
        insert into identities (connection_id, source_kind, external_id, member_id)
        select ${connectionId}::uuid, 'github', 'bulk-' || row_number() over (), id from m
      `),
    );
    const result = await t.db.tenant(ws, (tx) => rebuildMemberCache(tx, ws));
    expect(result.diffs).toEqual([]);
  }, 120_000);
});
