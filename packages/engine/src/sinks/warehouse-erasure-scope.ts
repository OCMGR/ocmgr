import { type ErasureScope, erasureSubjects, SKEW_MS, type TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';

/** A valueless twin may remain on a live holder after erasure. It can no
 * longer contribute metadata to new copies of that holder's activities. */
export async function warehouseErasureScope(tx: TenantTx, memberId: string, accounts?: string[]) {
  const scope = await erasureSubjects(tx, [memberId], accounts ? { accounts } : {});
  const ids = sql`${sql.param(scope.accounts)}::text[]`;
  const { rows } = await tx.execute<{
    subjects: { memberId: string; identityIds?: string[]; twinIdentityIds?: string[] };
    decided_at: string | Date;
  }>(sql`
    select e.subjects, coalesce((e.after->>'decidedAt')::timestamptz,
      (parent.after->>'decidedAt')::timestamptz, e.created_at) as decided_at
    from audit_events e left join audit_events parent on parent.id = (e.after->>'erasure')::uuid
    where e.action = 'member.redacted' and (e.subjects->>'memberId' = ${memberId}
      or e.subjects->'identityIds' ?| ${ids} or e.subjects->'twinIdentityIds' ?| ${ids})
    order by decided_at
  `);
  if (!rows.length) return scope;
  const firstDecision = new Map<string, number>();
  let legacyCutoff: number | undefined;
  for (const { subjects, decided_at } of rows) {
    const end = new Date(decided_at).getTime() + SKEW_MS;
    if (subjects.memberId === memberId) legacyCutoff ??= end;
    for (const id of [...(subjects.identityIds ?? []), ...(subjects.twinIdentityIds ?? [])]) {
      if (!firstDecision.has(id)) firstDecision.set(id, end);
    }
  }
  // Repeated erasure can add newly discovered twins. Only accounts first
  // erased together share a cutoff; a later audit must not reopen old spans.
  const groups = new Map<number | undefined, string[]>();
  for (const id of scope.accounts) {
    const cutoff = firstDecision.get(id) ?? legacyCutoff;
    const group = groups.get(cutoff) ?? [];
    group.push(id);
    groups.set(cutoff, group);
  }
  if (!groups.size) groups.set(legacyCutoff, []);
  const windows: ErasureScope['windows'] = [];
  for (const [cutoff, group] of groups) {
    const part =
      groups.size === 1 ? scope : await erasureSubjects(tx, [memberId], { accounts: group });
    for (const w of part.windows) {
      if (cutoff === undefined || (w.to && w.to.getTime() <= cutoff)) windows.push(w);
      else if (!w.from || w.from.getTime() <= cutoff) windows.push({ ...w, to: new Date(cutoff) });
    }
  }
  return { accounts: scope.accounts, windows };
}
