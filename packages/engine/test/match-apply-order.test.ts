/**
 * Which rule a link is credited to must not depend on random identity ids.
 * Every deterministic rule scores the same `p`; in a redundant cluster, the
 * first pairs applied get the credit. Ties therefore use source, external
 * id and population before the random uuid.
 *
 * The same three accounts are seeded twice with ids in opposite orders:
 * Discourse and Slack share a verified address, and GitHub commits as it.
 * All three pairs are deterministic, and any two make the same member.
 */
import type { TenantTx } from '@ocmgr/db';
import { schema } from '@ocmgr/db';
import { isNull, sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { rebuildKeys, refreshKeyCounts } from '../src/index.js';
import { matchIdentities } from '../src/match.js';
import { spikeSummary } from '../src/spike.js';

let t: TestDatabase;
beforeAll(async () => {
  t = await freshDatabase();
});
afterAll(async () => t?.close());

const ACCOUNTS = [
  { sourceKind: 'discourse', externalId: 'd-1', field: 'email' },
  { sourceKind: 'github', externalId: 'g-1', field: 'commit_email' },
  { sourceKind: 'slack', externalId: 'U1', field: 'email' },
] as const;

/** Seed the three accounts with these ids, in ACCOUNTS order. */
async function seed(tx: TenantTx, ids: readonly string[]): Promise<void> {
  for (const [i, account] of ACCOUNTS.entries()) {
    const connection = await seedConnection(tx, account.sourceKind);
    const run = await seedIngestRun(tx, connection);
    const [member] = (
      await tx.execute<{ id: string }>(sql`insert into members default values returning id`)
    ).rows;
    await tx.insert(schema.identities).values({
      id: ids[i] as string,
      connectionId: connection,
      sourceKind: account.sourceKind,
      externalId: account.externalId,
      memberId: member?.id as string,
    });
    await tx.insert(schema.observations).values({
      identityId: ids[i] as string,
      ingestRunId: run,
      field: account.field,
      value: 'ada@lovelace.example',
      valueNorm: 'ada@lovelace.example',
      verified: account.field === 'email',
      observedAt: new Date('2026-09-01T00:00:00Z'),
    });
  }
  await rebuildKeys(tx, 'all');
  await refreshKeyCounts(tx);
}

it.skipIf(databaseUrl() === null)(
  'credits the same rules whichever way round the identity ids fall',
  async () => {
    const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
    const outcomes = [];
    // Ids are unique across workspaces: 1 < 2 < 3 in one, 6 > 5 > 4 in the other.
    for (const ids of [
      [id(1), id(2), id(3)],
      [id(6), id(5), id(4)],
    ]) {
      const ws = await seedWorkspace(t.system);
      outcomes.push(
        await t.db.tenant(ws, async (tx) => {
          await seed(tx, ids);
          const report = await matchIdentities(tx, 'all');
          const account = new Map(
            ids.map((id, i) => [id, `${ACCOUNTS[i]?.sourceKind}:${ACCOUNTS[i]?.externalId}`]),
          );
          const links = await tx
            .select({
              a: schema.links.aIdentityId,
              b: schema.links.bIdentityId,
              method: schema.links.method,
            })
            .from(schema.links)
            .where(isNull(schema.links.removedAt));
          const members = await tx
            .selectDistinct({ id: schema.identities.memberId })
            .from(schema.identities);
          return {
            members: members.length,
            byMethod: report.links.byMethod,
            redundant: report.links.redundant,
            links: links
              .map((l) => `${[account.get(l.a), account.get(l.b)].sort().join(' ~ ')} ${l.method}`)
              .sort(),
          };
        }),
      );
    }
    const [first, second] = outcomes;
    // Either ordering must produce one member.
    expect(first?.members).toBe(1);
    expect(second).toEqual(first);
    // Discourse sorts first, so its two pairs are applied before GitHub~Slack.
    expect(first?.links).toEqual([
      'discourse:d-1 ~ github:g-1 deterministic:commit_email',
      'discourse:d-1 ~ slack:U1 deterministic:verified_email',
    ]);
    expect(first?.redundant).toBe(1);
  },
);

/**
 * The spike summary breaks ties between signal variants with equal totals
 * by their content, so the result does not depend on review-row order.
 */
it.skipIf(databaseUrl() === null)(
  'summarises signals in the same order whatever order their rows were written in',
  async () => {
    const id = (n: number) => `00000000-0000-4000-8000-0000000000${n}`;
    const summaries: string[] = [];
    for (const [ids, variants] of [
      [
        [id(11), id(12), id(13)],
        ['exact', 'initial'],
      ],
      [
        [id(21), id(22), id(23)],
        ['initial', 'exact'],
      ],
    ] as const) {
      const ws = await seedWorkspace(t.system);
      summaries.push(
        await t.db.tenant(ws, async (tx) => {
          await seed(tx, ids);
          for (const [i, variant] of variants.entries()) {
            await tx.insert(schema.reviewItems).values({
              aIdentityId: ids[0],
              bIdentityId: ids[i + 1] as string,
              score: 0.7,
              logit: 0.85,
              breakdown: { signals: [{ signal: 'name', variant, outcome: 'agree', weight: 1 }] },
            });
          }
          return JSON.stringify(await spikeSummary(tx));
        }),
      );
    }
    expect(summaries[1]).toBe(summaries[0]);
    expect(JSON.parse(summaries[0] as string).top_signals).toEqual([
      { signal: 'name', variant: 'exact', links: 0, review: 1 },
      { signal: 'name', variant: 'initial', links: 0, review: 1 },
    ]);
  },
);
