import { teamsPermissions } from '@ocmgr/core';
import { lockWorkspace, schema, type TenantTx } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';

export const RoutingReadiness = z.object({
  connectionId: z.uuid(),
  name: z.string(),
  canPost: z.boolean(),
  canDm: z.boolean(),
  canReadMembers: z.boolean(),
  lostAt: z
    .object({ chatWrite: z.iso.datetime().optional(), imWrite: z.iso.datetime().optional() })
    .optional(),
  checkedAt: z.iso.datetime().nullable(),
  auth: z.enum(['manifest', 'token', 'oauth2']),
  ruleCount: z.int(),
});
export type RoutingReadiness = z.infer<typeof RoutingReadiness>;
const detailsSchema = z.object({
  details: z
    .object({
      auth: z.enum(['manifest', 'token', 'oauth2']).optional(),
      chatWrite: z.boolean().optional(),
      imWrite: z.boolean().optional(),
      scopes: z.array(z.string()).optional(),
    })
    .passthrough(),
});
export function verifyScopes(value: unknown) {
  const parsed = detailsSchema.safeParse(value);
  return parsed.success ? parsed.data.details : {};
}

/** Preserve the first observed loss, clear only when a verify confirms restoration. */
export function scopeLosses(
  previous: unknown,
  current: unknown,
  losses: { chatWrite?: string; imWrite?: string } | null,
  now: Date,
) {
  const before = verifyScopes(previous),
    after = verifyScopes(current);
  const next = { ...losses };
  for (const scope of ['chatWrite', 'imWrite'] as const) {
    if (after[scope] === true) delete next[scope];
    else if (after[scope] === false && before[scope] === true) next[scope] ??= now.toISOString();
  }
  return next;
}

export async function routingScopeGeneration(tx: TenantTx, id: string): Promise<number> {
  const [row] = await tx
    .select({ generation: schema.connections.routingScopeGeneration })
    .from(schema.connections)
    .where(eq(schema.connections.id, id));
  return row?.generation ?? 0;
}

/** Record the routing-only failure without changing ingest connection status. */
export async function recordRoutingScopeLoss(
  tx: TenantTx,
  id: string,
  scope: 'chatWrite' | 'imWrite',
  now: Date,
  generation?: number,
): Promise<boolean> {
  await lockWorkspace(tx, 'exclusive', 'routing.scope');
  const [row] = await tx
    .select({
      detail: schema.connections.lastVerifyDetail,
      losses: schema.connections.scopeLostAt,
      generation: schema.connections.routingScopeGeneration,
    })
    .from(schema.connections)
    .where(eq(schema.connections.id, id))
    .for('update');
  if (!row || (generation !== undefined && row.generation !== generation)) return false;
  const details = verifyScopes(row.detail);
  const next = { details: { ...details, [scope]: false } };
  await tx
    .update(schema.connections)
    .set({
      scopeLostAt: scopeLosses(row.detail, next, row.losses, now),
      lastVerifyDetail: {
        ...(typeof row.detail === 'object' && row.detail !== null ? row.detail : {}),
        ...next,
      },
    })
    .where(eq(schema.connections.id, id));
  return true;
}

export async function routingReadiness(tx: TenantTx): Promise<RoutingReadiness[]> {
  // Slack verification records manifest/token auth; no credential or profile read is needed.
  const rows = await tx
    .select({
      id: schema.connections.id,
      name: schema.connections.name,
      status: schema.connections.status,
      teams: sql<boolean>`${schema.connections.config}->>'connector' = 'teams'`,
      manifest: sql<boolean>`${schema.connections.config}->>'app_id' is not null`,
      detail: schema.connections.lastVerifyDetail,
      losses: schema.connections.scopeLostAt,
      checkedAt: schema.connections.lastVerifyAt,
      ruleCount: sql<number>`(select count(*)::int from routing_rules r where r.destination_connection_id = connections.id and r.deleted_at is null)`,
    })
    .from(schema.connections)
    .where(
      sql`(${schema.connections.kind} = 'slack' and coalesce(${schema.connections.config}->>'connector', 'slack') = 'slack') or ${schema.connections.config}->>'connector'='teams'`,
    )
    .orderBy(schema.connections.name, schema.connections.id);
  const result: RoutingReadiness[] = [];
  for (const row of rows) {
    const details = verifyScopes(row.detail);
    const stopped = row.status === 'needs_reauth' || row.status === 'disconnected';
    result.push({
      connectionId: row.id,
      name: row.name,
      canPost: !stopped && details.chatWrite === true && !row.losses?.chatWrite,
      canDm: !stopped && details.imWrite === true && !row.losses?.imWrite,
      canReadMembers: row.teams
        ? teamsPermissions(details.scopes ?? []).canReadMembers
        : (details.scopes?.includes('users:read') ?? false),
      ...(row.losses && Object.keys(row.losses).length ? { lostAt: row.losses } : {}),
      checkedAt: row.checkedAt?.toISOString() ?? null,
      auth: row.teams ? 'oauth2' : (details.auth ?? (row.manifest ? 'manifest' : 'token')),
      ruleCount: row.ruleCount,
    });
  }
  return result;
}
