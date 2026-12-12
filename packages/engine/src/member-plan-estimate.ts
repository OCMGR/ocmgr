import {
  estimateDisproved,
  planRowEstimate,
  schema,
  type TenantTx,
  UNDERESTIMATE_FACTOR,
  witnessRows,
} from '@ocmgr/db';
import { sql } from 'drizzle-orm';

const { members } = schema;
/** The whole workspace's members, without cursor, filter or LIMIT selectivity (ADR 0039). */
const workspaceMembers = { select: sql`select id from ${members}`, label: 'workspace_sample' };

/** Inspect tenant cardinality without cursor, filter selectivity or LIMIT distortion. */
export async function workspaceMemberEstimate(tx: TenantTx): Promise<number | undefined> {
  return planRowEstimate(tx, workspaceMembers.select);
}

/** Called only for estimates below ten: at most 80 rows, under the same RLS. */
export async function workspaceMemberWitness(tx: TenantTx, estimated: number): Promise<number> {
  return witnessRows(
    tx,
    workspaceMembers.select,
    Math.ceil(estimated * UNDERESTIMATE_FACTOR),
    workspaceMembers.label,
  );
}

/** Recover only when a bounded witness disproves a near-empty tenant estimate. */
export async function needsBoundedMemberLookup(tx: TenantTx): Promise<boolean> {
  return estimateDisproved(tx, workspaceMembers);
}
