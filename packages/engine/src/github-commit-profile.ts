import type { TenantTx } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';
import { chunk } from './chunk.js';

/**
 * Legacy native GitHub observations pair a handle and self-reference for
 * an unattached noreply author. Keep standalone handles, explicitly verified
 * references, other connections' records and logins supported by an own page.
 * Numeric login references can have either spelling.
 */
export function legacyGithubCommitLoginSql(identity: SQL, observation: SQL): SQL {
  const login = sql`(case when ${observation}.field = 'handle' then lower(${observation}.value)
    else split_part(lower(${observation}.value), ':', 2) end)`;
  return sql`(${identity}.source_kind = 'github'
    and ${identity}.external_id ~ '^([0-9]+$|login:)'
    and not ${observation}.verified
    and ((${observation}.field = 'handle' and lower(${observation}.value) ~ '^[a-z0-9-]+$')
      or (${observation}.field = 'xref' and lower(${observation}.value) ~ '^github(-login)?:[a-z0-9-]+$'))
    and exists (select 1 from connections native where native.id = ${identity}.connection_id and native.kind = 'github')
    and exists (select 1 from observations paired where paired.identity_id = ${identity}.id
      and not paired.verified and (
        (${observation}.field = 'handle' and paired.field = 'xref' and lower(paired.value) in ('github:' || ${login}, 'github-login:' || ${login}))
        or (${observation}.field = 'xref' and paired.field = 'handle' and lower(paired.value) = ${login})))
    and not exists (select 1 from observations page where page.identity_id = ${identity}.id
      and page.field = 'profile_url' and page.value is not null
      and lower(page.value_norm) = 'github.com/' || ${login}))`;
}

export async function legacyGithubCommitObservations(tx: TenantTx, ids: readonly string[]) {
  const result: { observation_id: string; member_id: string }[] = [];
  for (const slice of chunk(ids)) {
    const rows = await tx.execute<{ observation_id: string; member_id: string }>(sql`
      select o.id as observation_id, i.member_id from identities i
      join observations o on o.identity_id = i.id
      where i.id = any(${sql.param(slice)}::uuid[]) and o.field in ('handle','xref')
        and o.value is not null and ${legacyGithubCommitLoginSql(sql`i`, sql`o`)}`);
    for (const row of rows.rows) result.push(row);
  }
  return result;
}
