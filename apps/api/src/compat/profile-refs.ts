import { linkedinProfileSlug } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';

const { identities, observations } = schema;

/** Public social handles shared by both Common Room contact projections. */
export async function contactProfileRefs(tx: TenantTx, profiles: Map<string, string[]>) {
  // Golden attributes retain the spelling but not the source of each claim.
  // Only ambiguous legacy values need their observations, in one bounded
  // batch for the selected profiles. Another account on the same member may
  // have independently asserted the same numeric login.
  const legacyClaims = [...profiles].flatMap(([memberId, refs]) =>
    refs
      .filter((ref) => /^github:\d+$/i.test(ref))
      .map((ref) => ({ memberId, ref: ref.toLowerCase() })),
  );
  const legacyGithub = new Map<string, Set<string>>();
  if (legacyClaims.length) {
    // Keep both existence checks correlated. With stale owner statistics a
    // flattened join scans the tenant's history to validate a single claim.
    const { rows } = await tx.execute<{ member_id: string; ref: string }>(sql`
      select c.member_id, c.ref
      from unnest(${sql.param(legacyClaims.map((c) => c.memberId))}::uuid[],
                  ${sql.param(legacyClaims.map((c) => c.ref))}::text[]) as c(member_id, ref)
      where exists (
        select 1 from ${identities} i
        where i.member_id = c.member_id and i.source_kind <> 'discourse'
          and exists (select 1 from ${observations} o
            where o.workspace_id = i.workspace_id and o.identity_id = i.id
              and o.field = 'xref' and lower(o.value) = c.ref offset 0)
        offset 0
      )
    `);
    for (const { member_id, ref } of rows) {
      const refs = legacyGithub.get(member_id) ?? new Set<string>();
      refs.add(ref);
      legacyGithub.set(member_id, refs);
    }
  }

  const result = new Map<string, string[]>();
  for (const [memberId, refs] of profiles) {
    const seenHandles = new Set<string>();
    const handles: string[] = [];
    for (const ref of refs) {
      if (/^github-id:/i.test(ref)) continue;
      if (/^linkedin:/i.test(ref)) {
        const slug = linkedinProfileSlug(ref.slice('linkedin:'.length));
        if (!slug) continue;
        const handle = `linkedin:in/${slug}`;
        if (!seenHandles.has(handle.toLowerCase())) handles.push(handle);
        seenHandles.add(handle.toLowerCase());
        continue;
      }
      const match = /^github(-login)?:(\d+)$/i.exec(ref);
      if (match) {
        if (!match[1] && !legacyGithub.get(memberId)?.has(ref.toLowerCase())) continue;
        const handle = `github:${match[2]}`;
        if (seenHandles.has(handle)) continue;
        seenHandles.add(handle);
        handles.push(handle);
      } else if (!/^github-login:/i.test(ref)) {
        handles.push(ref);
      }
    }
    result.set(memberId, handles);
  }
  return result;
}
