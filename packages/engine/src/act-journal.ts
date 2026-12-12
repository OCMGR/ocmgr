import { createHash } from 'node:crypto';
import { lockWorkspace, schema, type TenantTx, type Tx } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { erasedGuard } from './erasedGuard.js';
import { RequestRefusedError } from './errors.js';

/** JSON keys sorted recursively; array order and unresolved references are significant. */
export function canonicalActJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalActJson).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.keys(value)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${canonicalActJson((value as Record<string, unknown>)[key])}`,
      )
      .join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}
export const actHash = (value: unknown) =>
  createHash('sha256').update(canonicalActJson(value)).digest('hex');
export function actCallKey(
  runKey: string,
  ordinal: number,
  server: string,
  tool: string,
  args: unknown,
) {
  return actHash([runKey, ordinal, server, tool, args]);
}
export async function readActJournal(tx: TenantTx, callKey: string, generation: number) {
  const [row] = await tx
    .select()
    .from(schema.actJournal)
    .where(eq(schema.actJournal.callKey, callKey));
  // Receipts without a recorded origin must keep their keys consumed:
  // falling through here could repeat an already-completed external write.
  if (row && row.serverGeneration !== generation)
    throw new RequestRefusedError(
      'CONFLICT',
      'Journal entry cannot be replayed under this gateway configuration.',
    );
  if (row?.result === null)
    throw new RequestRefusedError(
      'CONFLICT',
      'Journal result was erased; this call cannot be replayed.',
    );
  return row;
}
export async function writeActJournal(tx: TenantTx, entry: typeof schema.actJournal.$inferInsert) {
  // The erasure graph fence prevents a response arriving late from restoring erased data.
  await lockWorkspace(tx, 'exclusive', 'act.journal');
  let result = entry.result;
  try {
    await erasedGuard(tx, entry.memberIds);
  } catch (error) {
    if (!(error instanceof Error) || error.name !== 'MemberErasedError') throw error;
    result = null;
  }
  await tx
    .insert(schema.actJournal)
    .values({ ...entry, result })
    .onConflictDoNothing();
  return result !== null;
}
export const ACT_JOURNAL_SWEEP_BATCH_SIZE = 1000;

export async function sweepActJournal(tx: Tx): Promise<number> {
  const result = await tx.execute(sql`delete from act_journal where id in
    (select id from act_journal where created_at < now() - interval '30 days' order by created_at, id limit ${ACT_JOURNAL_SWEEP_BATCH_SIZE})
    returning id`);
  return result.rows.length;
}
