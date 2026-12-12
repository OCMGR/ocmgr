import type { Actor } from '@ocmgr/core';
import type { TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { UUID } from './label-helpers.js';

/** Public creator attribution, shared by REST, MCP and CLI JSON. */
export const SegmentOwner = z.object({
  kind: z.enum(['user', 'api_key', 'agent', 'system', 'operator']),
  id: z.string(),
  name: z.string().describe('Display name or terminal label; never a signed-in user’s email.'),
});
export type SegmentOwner = z.infer<typeof SegmentOwner>;

export interface SegmentCreatorRow {
  id: string;
  created_by: Actor | null;
  owner?: SegmentOwner | null;
}

/** One bounded lookup for the page, with no auth-table privileges on the app role. */
export async function addSegmentOwners(tx: TenantTx, rows: SegmentCreatorRow[]): Promise<void> {
  const known = rows.filter(
    ({ created_by: actor }) =>
      actor?.id && (actor.type === 'user' || (actor.type === 'api' && UUID.test(actor.id))),
  );
  const names = known.length
    ? new Map(
        (
          await tx.execute<{ segment_id: string; name: string | null }>(sql`
            select segment_id, name from public.segment_owner_names(
              array[${sql.join(
                known.map((row) => sql`${row.id}::uuid`),
                sql`, `,
              )}]
            )
          `)
        ).rows.map((row) => [row.segment_id, row.name]),
      )
    : new Map<string, string | null>();
  for (const row of rows) {
    const actor = row.created_by;
    if (!actor) {
      row.owner = null;
      continue;
    }
    const kind =
      actor.type === 'operator'
        ? 'operator'
        : actor.type === 'user' && actor.id
          ? 'user'
          : actor.type === 'api'
            ? actor.id && UUID.test(actor.id)
              ? 'api_key'
              : 'agent'
            : 'system';
    const fallback =
      kind === 'operator'
        ? `${actor.id ?? 'Operator'} (terminal)`
        : kind === 'user'
          ? 'User'
          : kind === 'api_key'
            ? 'API key'
            : kind === 'agent'
              ? 'Agent'
              : actor.type === 'user'
                ? 'Terminal'
                : actor.type === 'import'
                  ? 'Import'
                  : 'System';
    const name = names.get(row.id)?.trim();
    row.owner = {
      kind,
      id: actor.id ?? (actor.type === 'user' ? 'cli' : actor.type),
      // Auth providers sometimes use an email as the name; key labels are free text too.
      name: name && !name.includes('@') ? name : fallback,
    };
  }
}
