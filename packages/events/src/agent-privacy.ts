/** Graph facts shared by tool projection and agent destinations; never used by sinks/Outpost. */
import {
  type AgentMember,
  MEMBER_REFERENCE_RE,
  maskEmail,
  stripTrailingCharacters,
} from '@ocmgr/core';
import type { TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';

/** `https://github.com/ada` also appears in evidence as `github.com/ada`. */
function urlForms(url: string): string[] {
  const bare = stripTrailingCharacters(url.replace(/^[a-z][a-z0-9+.-]*:\/\//i, ''), '/');
  return [url, bare, bare.replace(/^www\./i, '')];
}

/** A name, its words and the forms evidence prints it in. */
function nameParts(name: string): { whole: string[]; tokens: string[] } {
  const trimmed = name.trim().replace(/\s+/g, ' ');
  if (!trimmed) return { whole: [], tokens: [] };
  const tokens = trimmed.split(' ');
  // A one-word name is a first name: replacing it as a whole value would hand
  // another person's "Sam Smith" to this Sam. It is a token, never a reference.
  return tokens.length >= 2 ? { whole: [trimmed], tokens } : { whole: [], tokens };
}

/**
 * Everything the projection needs about the members a result names, in one
 * statement: the member set is a union of three indexed lookups (members by
 * id, identities by id, identities by connection and external id) rather than
 * one OR across a scan of `members`.
 */
export async function agentGraph(
  tx: TenantTx,
  memberIds: readonly string[],
  identityIds: readonly string[] = [],
  accounts: readonly { connectionId: string; externalId: string }[] = [],
) {
  const rows = await tx.execute<{
    id: string;
    attrs: Record<string, unknown>;
    accounts: {
      id: string;
      source: string;
      externalId: string;
      connectionId: string;
      handles: string[];
      names: string[];
      urls: string[];
      emails: string[];
    }[];
    custom: { key: string; value: string | null; visible: boolean }[];
    visible: string[];
  }>(sql`
    with wanted as (
      select wm.id from members wm where wm.id = any(${sql.param([...memberIds])}::uuid[])
      union
      select wi.member_id from identities wi where wi.id = any(${sql.param([...identityIds])}::uuid[])
      union
      select i.member_id from identities i join jsonb_to_recordset(${JSON.stringify(accounts)}::jsonb) as a("connectionId" uuid, "externalId" text) on i.connection_id=a."connectionId" and i.external_id=a."externalId"
    )
    select m.id, coalesce(p.attrs, '{}'::jsonb) as attrs,
      coalesce((select jsonb_agg(jsonb_build_object('id', i.id, 'connectionId', i.connection_id, 'source', i.source_kind, 'externalId', i.external_id,
        -- Observed and normalised: normaliseHandle strips separators, and evidence prints either form.
        'handles', array(select distinct v from observations o, unnest(array[o.value, o.value_norm]) v where o.identity_id=i.id and o.field='handle' and o.redacted_at is null and v is not null),
        'names', array(select distinct o.value from observations o where o.identity_id=i.id and o.field='name' and o.redacted_at is null and o.value is not null),
        'urls', array(select distinct v from observations o, unnest(array[o.value, o.value_norm]) v where o.identity_id=i.id and o.field in ('profile_url','url') and o.redacted_at is null and v is not null),
        'emails', array(select distinct o.value_norm from observations o where o.identity_id=i.id and o.field in ('email','commit_email') and o.redacted_at is null and o.value is not null and o.value_norm is not null)))
        from identities i where i.member_id=m.id), '[]'::jsonb) as accounts,
      coalesce((select jsonb_agg(jsonb_build_object('key', f.key, 'value', v.value, 'visible', f.agent_visible)) from member_custom_values v join custom_fields f on f.id=v.field_id where v.member_id=m.id), '[]'::jsonb) as custom,
      array(select key from custom_fields where agent_visible) as visible
    from members m join wanted w on w.id = m.id
    left join member_profiles p on p.member_id=m.id
  `);
  const members: AgentMember[] = rows.rows.map((row) => {
    const fields: string[] = [];
    const name = typeof row.attrs.name === 'string' ? row.attrs.name.trim() : '';
    const emails = row.accounts.flatMap((a) => a.emails);
    if (emails.length) fields.push('email', 'email_sha256', 'email_md5');
    if (name)
      fields.push('name', 'first_name', ...(name.split(/\s+/).length >= 2 ? ['last_name'] : []));
    for (const source of [...new Set(row.accounts.map((a) => a.source))].sort()) {
      const accounts = row.accounts.filter((a) => a.source === source);
      if (accounts.some((a) => a.handles.length)) fields.push(`handle.${source}`);
      if (accounts.some((a) => a.externalId)) fields.push(`external_id.${source}`);
    }
    for (const key of ['company', 'title']) if (row.attrs[key]) fields.push(key);
    // Only a field an admin made visible may be named: listing the rest would
    // say which private fields are set on this person.
    fields.push(
      ...row.custom
        .filter((c) => c.value !== null && c.visible)
        .map((c) => `custom.${c.key}`)
        .sort(),
    );
    // Every account's display name, not only the golden one: evidence prints `name "Ada L" ~ "Ada Lovelace"`.
    const names = [name, ...row.accounts.flatMap((a) => a.names)].map(nameParts);
    const handle = typeof row.attrs.handle === 'string' ? [row.attrs.handle] : [];
    return {
      id: row.id,
      identityIds: row.accounts.map((a) => a.id),
      accounts: row.accounts.map((a) => ({
        connectionId: a.connectionId,
        externalId: a.externalId,
      })),
      resolvable: fields.filter((field) =>
        MEMBER_REFERENCE_RE.test(`{{datum:${row.id}.${field}}}`),
      ),
      values: [
        ...new Set(
          [
            ...names.flatMap((n) => n.whole),
            ...handle,
            ...row.accounts.flatMap((a) => [
              a.externalId,
              ...a.handles,
              ...a.urls.flatMap(urlForms),
              ...a.emails,
              ...a.emails.map(maskEmail),
            ]),
          ].filter(Boolean),
        ),
      ],
      nameTokens: [...new Set(names.flatMap((n) => n.tokens))],
    };
  });
  // A custom-field-only result can have no member, but still needs the allowlist.
  const visible =
    rows.rows[0]?.visible ??
    (
      await tx.execute<{ key: string }>(sql`select key from custom_fields where agent_visible`)
    ).rows.map((r) => r.key);
  return { members, visible: new Set(visible) };
}
