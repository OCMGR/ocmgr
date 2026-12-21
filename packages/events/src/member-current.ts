import { type SQL, sql } from 'drizzle-orm';

/**
 * The member a stored member id refers to now, in SQL, for reads in packages
 * that cannot import @ocmgr/engine's `resolveMemberIds`. It follows the same
 * evidence: a tombstone's anchor account names its current holder, and a bare
 * `merged_into` redirect is trusted only until a split or a cache rebuild
 * touches the chain (then the reference is ambiguous and this yields null).
 * An anchor the engine could still recover from merge history also yields
 * null, so a caller may show less than the engine would, never someone else.
 *
 * `memberId` may reference the caller's own aliases, so every alias here is
 * prefixed to avoid shadowing them.
 */
export function currentMemberSql(memberId: SQL) {
  const step = sql`case when cur_m.status<>'active' then coalesce(nullif(cur_a.member_id,cur_m.id),cur_m.merged_into) end`;
  const guess = sql`(cur_m.status<>'active' and nullif(cur_a.member_id,cur_m.id) is null and cur_m.merged_into is not null)`;
  return sql`(with recursive cur_chain(id,next,guessed,hops) as (
 select cur_m.id,${step},${guess},0 from members cur_m
 left join identities cur_a on cur_a.id=cur_m.anchor_identity_id where cur_m.id=${memberId}
 union all
 select cur_m.id,${step},cur_c.guessed or ${guess},cur_c.hops+1 from cur_chain cur_c
 join members cur_m on cur_m.id=cur_c.next
 left join identities cur_a on cur_a.id=cur_m.anchor_identity_id where cur_c.hops<64)
 select cur_c.id from cur_chain cur_c where cur_c.next is null and (not cur_c.guessed or not exists(
 select 1 from audit_events cur_e where cur_e.action in ('member.split','identity.split','cache.rebuilt')
 and (cur_e.action='cache.rebuilt' or cur_e.subjects->>'from' in (select id::text from cur_chain))))
 limit 1)`;
}
