/** Build retained pre-upgrade history using the old activity-based ID choice. */
import { ClusterIndex } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { loadMembers } from '../../db/src/cluster-persist.js';

export async function legacySplitAnchor(tx: TenantTx, linkId: string) {
  await tx.update(schema.members).set({ anchorIdentityId: null });
  const [edge] = await tx.select().from(schema.links).where(eq(schema.links.id, linkId));
  if (!edge) throw new Error('missing legacy link');
  const [account] = await tx
    .select()
    .from(schema.identities)
    .where(eq(schema.identities.id, edge.aIdentityId));
  if (!account) throw new Error('missing legacy account');
  const state = await loadMembers(tx, [account.memberId]);
  const delta = ClusterIndex.from(state).unlink(linkId, { type: 'user' });
  const split = delta.audit.find((row) => row.action === 'member.split');
  if (split?.action === 'member.split' && split.kept[0])
    await tx
      .update(schema.members)
      .set({ anchorIdentityId: split.kept[0] })
      .where(eq(schema.members.id, account.memberId));
}
