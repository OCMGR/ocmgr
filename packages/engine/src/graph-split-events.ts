import { schema, type TenantTx } from '@ocmgr/db';
import { inArray } from 'drizzle-orm';
import { chunk } from './chunk.js';
import { recordMemberSplit } from './events-hooks.js';
import { followJourneyAccounts } from './journey-progress.js';
import { ensureSplitAnchors } from './member-anchor.js';

/** Capture under the graph fence, anchoring legacy members before any removals. */
export async function captureSplitMembership(tx: TenantTx, memberIds: Iterable<string>) {
  const unique = [...new Set(memberIds)];
  await ensureSplitAnchors(tx, unique);
  const before = new Map<string, string>();
  for (const ids of chunk(unique)) {
    const rows = await tx
      .select({ id: schema.identities.id, memberId: schema.identities.memberId })
      .from(schema.identities)
      .where(inArray(schema.identities.memberId, ids));
    for (const row of rows) before.set(row.id, row.memberId);
  }
  return before;
}

/** All accounts transferred off each source, including non-endpoints of removed links. */
export async function recordFinalSplits(
  tx: TenantTx,
  before: ReadonlyMap<string, string>,
  assertedNotSame: boolean,
  now: Date,
) {
  const splits = new Map<string, { members: Set<string>; identities: string[] }>();
  for (const ids of chunk([...before.keys()])) {
    const rows = await tx
      .select({ id: schema.identities.id, memberId: schema.identities.memberId })
      .from(schema.identities)
      .where(inArray(schema.identities.id, ids));
    for (const row of rows) {
      const source = before.get(row.id);
      if (source === undefined || source === row.memberId) continue;
      const split: { members: Set<string>; identities: string[] } = splits.get(source) ?? {
        members: new Set<string>(),
        identities: [],
      };
      split.members.add(row.memberId);
      split.identities.push(row.id);
      splits.set(source, split);
    }
  }
  if (splits.size) await followJourneyAccounts(tx, [...before.keys()]);
  for (const [memberId, split] of splits)
    await recordMemberSplit(tx, {
      memberId,
      newMemberIds: [...split.members].sort(),
      identityIds: split.identities.sort(),
      assertedNotSame,
      now,
    });
}
