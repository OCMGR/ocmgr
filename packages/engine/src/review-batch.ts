import { randomUUID } from 'node:crypto';
import { lockWorkspace, schema, type TenantTx } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { classifyError, RequestRefusedError } from './errors.js';
import {
  type ResolveReviewItemInput,
  type ResolveReviewItemResult,
  resolveReviewItem,
  reviewDryRunResult,
  reviewSavepoint,
} from './review-decide.js';

export interface ResolveReviewItemsInput
  extends Omit<ResolveReviewItemInput, 'reviewItemId' | 'groupId' | 'undoOf' | 'includePreview'> {
  ids: string[];
}
export interface ResolveReviewItemsResult {
  dryRun?: boolean;
  groupId?: string;
  decided: ResolveReviewItemResult[];
  refused: { id: string; code: 'CONFLICT' | 'NOT_FOUND'; message: string }[];
  memberIdsChanged: string[];
  auditIds: string[];
  profilesRebuilt: number;
  preview?: { id: string; preview: NonNullable<ResolveReviewItemResult['preview']> }[];
}

export async function resolveReviewItems(
  tx: TenantTx,
  input: ResolveReviewItemsInput,
): Promise<ResolveReviewItemsResult> {
  if (
    !input.ids.length ||
    input.ids.length > 500 ||
    new Set(input.ids.map((id) => id.toLowerCase())).size !== input.ids.length
  )
    throw new RequestRefusedError('USAGE', 'Provide 1–500 distinct review item ids.');
  // Acquire once outside the savepoints. The engine's reentrant guards retain
  // the same transaction lock; a refused item cannot release the batch fence.
  await lockWorkspace(tx, 'exclusive', 'review.batch');
  return reviewSavepoint(tx, input.dryRun === true, async (batch) => {
    const groupId = randomUUID();
    const result: ResolveReviewItemsResult = {
      decided: [],
      refused: [],
      memberIdsChanged: [],
      auditIds: [],
      profilesRebuilt: 0,
      ...(input.dryRun && input.decision === 'merge' ? { preview: [] } : {}),
    };
    const changed = new Set<string>();
    for (const id of input.ids) {
      try {
        const decided = await reviewSavepoint(batch, false, (nested) =>
          resolveReviewItem(nested, {
            ...input,
            reviewItemId: id,
            groupId,
            dryRun: false,
            includePreview: input.dryRun === true,
          }),
        );
        result.decided.push(decided);
        result.profilesRebuilt += decided.profilesRebuilt;
        if (decided.linkId)
          for (const memberId of [decided.a.memberId, decided.b.memberId, decided.memberId])
            if (memberId) changed.add(memberId);
        if (decided.preview) result.preview?.push({ id, preview: decided.preview });
      } catch (error) {
        const classified = classifyError(error);
        if (classified.code !== 'CONFLICT' && classified.code !== 'NOT_FOUND') throw error;
        result.refused.push({ id, code: classified.code, message: classified.message });
      }
    }
    // Includes audit rows from derived labels and automatic segment statuses.
    const audits = await batch
      .select({ id: schema.auditEvents.id })
      .from(schema.auditEvents)
      .where(eq(schema.auditEvents.groupId, groupId))
      .orderBy(schema.auditEvents.createdAt, schema.auditEvents.id);
    result.auditIds = audits.map((row) => row.id);
    result.memberIdsChanged = [...changed].sort();
    if (!input.dryRun && audits.length) result.groupId = groupId;
    if (input.dryRun) {
      result.dryRun = true;
      result.decided = result.decided.map(reviewDryRunResult);
      result.auditIds = [];
      result.memberIdsChanged = [];
      result.profilesRebuilt = 0;
    }
    return result;
  });
}
