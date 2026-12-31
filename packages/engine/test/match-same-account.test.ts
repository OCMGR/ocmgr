/**
 * One Slack account that the live connection and an export of the same workspace
 * both hold is one person, whatever else about it has changed since the export.
 */
import { schema, type TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { matchIdentities, rebuildKeys, refreshKeyCounts, unmergeLink } from '../src/index.js';

describe.skipIf(databaseUrl() === null)('one Slack account read by two connections', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  const account = async (tx: TenantTx, team: string | null, externalId: string, name: string) => {
    const connectionId = await seedConnection(tx, 'slack');
    if (team !== null)
      await tx.execute(
        sql`update connections set config = ${JSON.stringify({ teamId: team })}::jsonb where id = ${connectionId}`,
      );
    const run = await seedIngestRun(tx, connectionId);
    const [member] = await tx.insert(schema.members).values({}).returning();
    const [identity] = await tx
      .insert(schema.identities)
      .values({ connectionId, sourceKind: 'slack', externalId, memberId: member?.id ?? '' })
      .returning();
    const identityId = identity?.id ?? '';
    await tx.insert(schema.observations).values({
      identityId,
      field: 'name',
      value: name,
      valueNorm: name.toLowerCase(),
      verified: false,
      observedAt: new Date(),
      ingestRunId: run,
    });
    return identityId;
  };
  const pair = (ws: string, second: { team: string | null; id: string }) =>
    t.db.tenant(ws, async (tx) => {
      const live = await account(tx, 'T0123ABCD', 'U0123ABCD', 'Ada Lovelace');
      const archived = await account(tx, second.team, second.id, 'Countess King');
      await rebuildKeys(tx, 'all');
      await refreshKeyCounts(tx);
      return [live, archived] as const;
    });
  const match = (ws: string, scope: 'all' | string[] = 'all') =>
    t.db.tenant(ws, async (tx) => (await matchIdentities(tx, scope)).links.byMethod);

  it.each(['all', 'live', 'archived'] as const)('links them (%s)', async (scope) => {
    const ws = await seedWorkspace(t.system);
    const [live, archived] = await pair(ws, { team: 'T0123ABCD', id: 'U0123ABCD' });
    const ids = scope === 'all' ? 'all' : [scope === 'live' ? live : archived];
    expect(await match(ws, ids)).toEqual({ 'deterministic:same_account': 1 });
  });

  it.each([
    ['another workspace', { team: 'T0999ABCD', id: 'U0123ABCD' }],
    ['a workspace nobody named', { team: null, id: 'U0123ABCD' }],
    ['another account', { team: 'T0123ABCD', id: 'U0999ABCD' }],
  ])('does not link %s', async (_name, second) => {
    const ws = await seedWorkspace(t.system);
    await pair(ws, second);
    expect(await match(ws)).toEqual({});
  });

  it('stays apart once a person has undone it', async () => {
    const ws = await seedWorkspace(t.system);
    await pair(ws, { team: 'T0123ABCD', id: 'U0123ABCD' });
    await match(ws);
    await t.db.tenant(ws, async (tx) => {
      const [link] = await tx.select({ id: schema.links.id }).from(schema.links);
      await unmergeLink(tx, link?.id ?? '', { by: { type: 'user', id: 'ada' } });
    });
    expect(await match(ws)).toEqual({});
  });
});
