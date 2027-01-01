/**
 * One Slack account that the live connection and an export of the same workspace
 * both hold is one person, whatever else about it has changed since the export.
 */
import { schema, type TenantTx } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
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
import { redactMember } from '../src/redact.js';

describe.skipIf(databaseUrl() === null)('one Slack account read by two connections', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  /** With no name, the account is known only from its messages. */
  const account = async (tx: TenantTx, team: string | null, externalId: string, name?: string) => {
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
    if (name !== undefined)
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
  const pair = (ws: string, second: { team: string | null; id: string; name?: string }) =>
    t.db.tenant(ws, async (tx) => {
      const live = await account(tx, 'T0123ABCD', 'U0123ABCD', 'Ada Lovelace');
      const archived = await account(tx, second.team, second.id, second.name);
      await rebuildKeys(tx, 'all');
      await refreshKeyCounts(tx);
      return [live, archived] as const;
    });
  const same = { team: 'T0123ABCD', id: 'U0123ABCD', name: 'Countess King' };
  const match = (ws: string, scope: 'all' | string[] = 'all') =>
    t.db.tenant(ws, async (tx) => (await matchIdentities(tx, scope)).links.byMethod);

  it.each(
    [same, { ...same, name: undefined }].flatMap((second) =>
      (['all', 'live', 'archived'] as const).map((scope) => [
        second.name === undefined ? 'known only from messages' : 'renamed since',
        scope,
        second,
      ]),
    ) as [string, 'all' | 'live' | 'archived', typeof same][],
  )('links an account %s (%s)', async (_name, scope, second) => {
    const ws = await seedWorkspace(t.system);
    const [live, archived] = await pair(ws, second);
    const ids = scope === 'all' ? 'all' : [scope === 'live' ? live : archived];
    expect(await match(ws, ids)).toEqual({ 'deterministic:same_account': 1 });
  });

  it.each([
    ['another workspace', { ...same, team: 'T0999ABCD' }],
    ['a workspace nobody named', { ...same, team: null }],
    ['another account', { ...same, id: 'U0999ABCD' }],
  ])('does not compare %s', async (_name, second) => {
    const ws = await seedWorkspace(t.system);
    const ids = await pair(ws, second);
    for (const scope of ['all', [...ids]] as const) {
      const report = await t.db.tenant(ws, (tx) => matchIdentities(tx, scope));
      expect(report).toMatchObject({ candidates: 0, links: { total: 0 } });
    }
  });

  it('links them when a workspace ID was saved with a space after it', async () => {
    const ws = await seedWorkspace(t.system);
    await pair(ws, { ...same, team: 'T0123ABCD ' });
    expect(await match(ws)).toEqual({ 'deterministic:same_account': 1 });
  });

  it('links them however many other workspaces hold the same ID', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      for (let n = 0; n < 12; n++) await account(tx, `T0999ABC${n}`, 'U0123ABCD', `Guest ${n}`);
    });
    await pair(ws, same);
    expect(await match(ws)).toEqual({ 'deterministic:same_account': 1 });
  });

  it('leaves an erased account alone', async () => {
    const ws = await seedWorkspace(t.system);
    const [live, archived] = await pair(ws, same);
    const memberId = await t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .select({ memberId: schema.identities.memberId })
        .from(schema.identities)
        .where(eq(schema.identities.id, archived));
      return row?.memberId ?? '';
    });
    await redactMember(t.db, ws, { memberId, reason: 'erasure request' });
    for (const scope of ['all', [live], [archived]] as const)
      expect(await match(ws, scope === 'all' ? 'all' : [...scope])).toEqual({});
  });

  it('stays apart once a person has undone it', async () => {
    const ws = await seedWorkspace(t.system);
    await pair(ws, same);
    await match(ws);
    await t.db.tenant(ws, async (tx) => {
      const [link] = await tx.select({ id: schema.links.id }).from(schema.links);
      await unmergeLink(tx, link?.id ?? '', { by: { type: 'user', id: 'ada' } });
    });
    expect(await match(ws)).toEqual({});
  });
});
