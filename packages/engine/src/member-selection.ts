import type { Actor } from '@ocmgr/core';
import { lockWorkspace, type TenantTx } from '@ocmgr/db';
import { chunk } from './chunk.js';
import { BulkLimitError, RequestRefusedError } from './errors.js';
import { tagMembers } from './labels.js';
import { resolveMemberIds } from './member-resolution.js';
import { type ListMembersOptions, listMemberIds } from './members-list.js';
import { reviewSavepoint } from './review-decide.js';
import { addToSegment } from './segments.js';

export const MEMBER_SELECTION_LIMIT = 10_000;
export interface MemberSelection {
  memberIds?: readonly string[];
  filter?: ListMembersOptions;
  all?: boolean;
}

/** Resolve the complete selection under the graph lock before making any change. */
export async function selectMembers(tx: TenantTx, input: MemberSelection): Promise<string[]> {
  if (
    [input.memberIds !== undefined, input.filter !== undefined, input.all === true].filter(Boolean)
      .length !== 1
  )
    throw new RequestRefusedError('USAGE', 'Give member_ids, filter, or all:true, exactly one.');
  await lockWorkspace(tx, 'exclusive', 'members.select');
  const ids =
    input.memberIds === undefined
      ? await listMemberIds(
          tx,
          input.filter ?? { team: false },
          undefined,
          MEMBER_SELECTION_LIMIT + 1,
        )
      : [...new Set((await resolveMemberIds(tx, input.memberIds)).values())];
  if (ids.length > MEMBER_SELECTION_LIMIT)
    throw new BulkLimitError(ids.length, MEMBER_SELECTION_LIMIT, 'member selection');
  return ids;
}

export async function tagSelectedMembers(
  tx: TenantTx,
  input: MemberSelection & {
    tag: string;
    remove?: boolean;
    dryRun?: boolean;
    actor?: Actor;
    admin?: boolean;
  },
) {
  return reviewSavepoint(tx, input.dryRun === true, async (nested) => {
    const ids = await selectMembers(nested, input);
    const result = await tagMembers(nested, { ...input, memberIds: ids.slice(0, 500) });
    for (const batch of chunk(ids.slice(500), 500)) {
      const next = await tagMembers(nested, { ...input, memberIds: batch });
      result.changed += next.changed;
      result.unchanged += next.unchanged;
      result.memberIds.push(...next.memberIds);
      result.auditIds.push(...next.auditIds);
    }
    return {
      ...result,
      selected: ids.length,
      ...(input.dryRun ? { dryRun: true, auditIds: [] } : {}),
    };
  });
}

export async function addSelectedToSegment(
  tx: TenantTx,
  input: MemberSelection & { segment: string; dryRun?: boolean; actor?: Actor },
) {
  return reviewSavepoint(tx, input.dryRun === true, async (nested) => {
    const ids = await selectMembers(nested, input);
    const result = await addToSegment(nested, { ...input, memberIds: ids });
    return { ...result, selected: ids.length, ...(input.dryRun ? { dryRun: true } : {}) };
  });
}
