import { inSet, lockMembers, schema, type TenantTx } from '@ocmgr/db';

/** Read, lock in UUID order, then read again. Never use the pre-lock ownership
 * for labels, segment evaluation or events. The concurrent matcher
 * can move ownership while we wait; retry the transaction rather than taking a
 * second set of member locks out of order (ADR 0053 Phase 3). */
export class IdentityMembershipChanged extends Error {
  constructor() {
    super('Identity membership changed while acquiring member locks; retry the transaction');
    this.name = 'IdentityMembershipChanged';
  }
}
export async function lockIdentityMembers(
  tx: TenantTx,
  identityIds: readonly string[],
  ownership?: readonly { id: string; memberId: string }[],
  options: { noWait?: boolean; timeoutMs?: number; lockedMembers?: ReadonlySet<string> } = {},
) {
  const ids = [...new Set(identityIds)];
  const read = () =>
    tx
      .select({ id: schema.identities.id, memberId: schema.identities.memberId })
      .from(schema.identities)
      .where(inSet(schema.identities.id, ids, 'uuid'));
  if (!ids.length) return new Map<string, string>();
  if (options.lockedMembers) {
    // These members cannot move while our first set is held. Read once to catch
    // identities created after that set; never turn a late owner into a lock.
    const current = await read();
    assertIngestMembersLocked(
      options.lockedMembers,
      current.map((row) => row.memberId),
    );
    return new Map(current.map((row) => [row.id, row.memberId]));
  }
  const before = ownership ?? (await read());
  await lockMembers(
    tx,
    before.map((row) => row.memberId),
    'no key update',
    options,
  );
  const after = await read();
  const locked = new Set(before.map((row) => row.memberId));
  if (after.some((row) => !locked.has(row.memberId))) throw new IdentityMembershipChanged();
  return new Map(after.map((row) => [row.id, row.memberId]));
}

/** A later discovery must restart the transaction, never extend its row locks.
 * The only additions allowed by ingest are singleton rows it just INSERTed:
 * those are private until commit and cannot be held by another writer. */
export function assertIngestMembersLocked(locked: ReadonlySet<string>, ids: readonly string[]) {
  if (ids.some((id) => !locked.has(id))) throw new IdentityMembershipChanged();
}
