import {
  type ErasureScope,
  type ErasureWindow,
  emptiedFactWindows,
  erasureSubjects,
  SKEW_MS,
  schema,
  type TenantTx,
  widenScope,
} from '@ocmgr/db';
import { sql } from 'drizzle-orm';

/**
 * Every member id under which a sink may hold a copy of the erased person, and
 * when: the erased member, each tombstone that died holding their accounts,
 * and each id that held their accounts for a while — the survivor of a merge
 * that was later undone, which keeps its id and its record over there.
 *
 * A merge preserves the old record key, so a person merged away has a record
 * over there under their old id too. Which ids are *theirs*, and over which
 * spans, is the rule `redactMember` itself erases by (`erasureSubjects`),
 * not `merged_into`: a split leaves the loser pointing at the other person,
 * and following it would redact that person's
 * copy and miss the erased one's. A windowed id's record is redacted when a
 * delivery reached it inside a window (`sinkHasCopy`); the record is one
 * record, so the other person's copy under that id is blanked with it, and
 * an upsert ordered after the redact writes it again (`rewriteOtherCopy`). `accounts` is the event's
 * `identity_ids`, the accounts the erasure was about, because the sweep may
 * run after a later merge has changed what the erased id holds.
 */
export async function memberCopyIds(
  tx: TenantTx,
  ids: readonly string[],
  accounts?: readonly string[],
): Promise<ErasureScope> {
  const scope = await erasureSubjects(tx, ids, accounts === undefined ? {} : { accounts });
  // The record of a member a fact of theirs was split off with is a copy too.
  // The erasure's audit rows name the identities it emptied one on.
  const erasures = await tx.execute<{ provenance: string[]; decided_at: string | Date }>(sql`
    select e.after->'provenance' as provenance,
      coalesce((e.after->>'decidedAt')::timestamptz, e.created_at) as decided_at
    from ${schema.auditEvents} e
    where e.action = 'member.redacted' and jsonb_typeof(e.after->'provenance') = 'array'
      and e.subjects->>'memberId' in (select jsonb_array_elements_text(${JSON.stringify([...ids])}::jsonb))
  `);
  const windows: ErasureWindow[] = [];
  for (const row of erasures.rows) {
    const until = new Date(new Date(row.decided_at).getTime() + SKEW_MS);
    for (const w of await emptiedFactWindows(tx, row.provenance))
      if (w.from === null || w.from <= until)
        windows.push(w.to === null || w.to > until ? { ...w, to: until } : w);
  }
  return widenScope(scope, windows);
}
