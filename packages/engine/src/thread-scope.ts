import { connectionIdNamespace, connectionInstance } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';

/** Thread ids belong to a source instance, even when its account ids are global. */
export async function threadScope(tx: TenantTx): Promise<(left: SQL, right: SQL) => SQL> {
  const rows = await tx
    .select({
      id: schema.connections.id,
      kind: schema.connections.kind,
      config: schema.connections.config,
    })
    .from(schema.connections);
  const groups = new Map<string, string[]>();
  for (const row of rows) {
    const namespace = connectionIdNamespace(row);
    const team = row.config.teamId;
    const instance = connectionInstance(row);
    const key =
      namespace === 'slack'
        ? typeof team === 'string' && team.trim() !== ''
          ? `slack:${team.trim()}`
          : row.id
        : instance
          ? JSON.stringify([instance.selector, instance.values])
          : (namespace ?? row.id);
    const ids = groups.get(key) ?? [];
    ids.push(row.id);
    groups.set(key, ids);
  }
  const shared = [...groups.values()].filter((ids) => ids.length > 1).map((ids) => ({ ids }));
  if (shared.length === 0) return (left, right) => sql`(${left} = ${right})`;
  // Filters can repeat this scope across hundreds of expanded leaves. Bind
  // every group together, retaining instance boundaries without allocating
  // parameters per connection or per group.
  const packed = JSON.stringify(shared);
  return (left, right) => sql`(${left} = ${right} or exists (
    select 1 from jsonb_to_recordset(${packed}::jsonb) as thread_groups(ids uuid[])
    where ${left} = any(thread_groups.ids) and ${right} = any(thread_groups.ids)
  ))`;
}
