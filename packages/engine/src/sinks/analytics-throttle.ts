import { schema, type TenantTx } from '@ocmgr/db';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { deterministicId } from './shared.js';

// Connection-scoped cooldowns survive worker restarts. Hash user IDs: a
// cooldown's key must not become a second retained copy of an email address.
const throttleKey = (adapter: string, userId?: string, scope = 'project') =>
  userId === undefined
    ? `ocmgr:${adapter}:cooldown:${scope}`
    : `ocmgr:${adapter}:cooldown:${deterministicId(`${adapter}-user`, userId)}`;

export async function analyticsThrottleWait(
  tx: TenantTx,
  connectionId: string,
  adapter: string,
  userId: string | undefined,
  now: Date,
  scope: 'project' | 'privacy' = 'project',
): Promise<number> {
  const rows = await tx
    .select({ value: schema.pieceStore.value })
    .from(schema.pieceStore)
    .where(
      and(
        eq(schema.pieceStore.connectionId, connectionId),
        inArray(schema.pieceStore.key, [
          throttleKey(adapter, undefined, scope),
          ...(userId ? [throttleKey(adapter, userId)] : []),
        ]),
      ),
    );
  const until = Math.max(0, ...rows.map((row) => (typeof row.value === 'number' ? row.value : 0)));
  return Math.max(0, Math.ceil((until - now.getTime()) / 1000));
}

export async function rememberAnalyticsThrottle(
  tx: TenantTx,
  connectionId: string,
  adapter: string,
  userId: string | undefined,
  until: Date,
  scope: 'project' | 'privacy' = 'project',
): Promise<void> {
  await tx
    .insert(schema.pieceStore)
    .values({ connectionId, key: throttleKey(adapter, userId, scope), value: until.getTime() })
    .onConflictDoUpdate({
      target: [
        schema.pieceStore.workspaceId,
        schema.pieceStore.connectionId,
        schema.pieceStore.key,
      ],
      set: {
        value: sql`greatest(${schema.pieceStore.value}, to_jsonb(${until.getTime()}::bigint))`,
      },
    });
}

/** The quota retry count cannot live in delivery.attempts: paced waits refund
 * attempts. Persist one bounded counter per connection/adapter/API scope. */
export async function analyticsBackoffAttempt(
  tx: TenantTx,
  connectionId: string,
  adapter: string,
  scope: string,
): Promise<number> {
  const [row] = await tx
    .select({ value: schema.pieceStore.value })
    .from(schema.pieceStore)
    .where(
      and(
        eq(schema.pieceStore.connectionId, connectionId),
        eq(schema.pieceStore.key, `ocmgr:${adapter}:retry:${scope}`),
      ),
    );
  return Math.min(6, (typeof row?.value === 'number' ? row.value : 0) + 1);
}
export async function rememberAnalyticsBackoff(
  tx: TenantTx,
  connectionId: string,
  adapter: string,
  scope: string,
  success: boolean,
  attempt = 1,
): Promise<void> {
  const key = `ocmgr:${adapter}:retry:${scope}`;
  if (success) {
    await tx
      .update(schema.pieceStore)
      .set({ value: 0 })
      .where(and(eq(schema.pieceStore.connectionId, connectionId), eq(schema.pieceStore.key, key)));
    return;
  }
  await tx
    .insert(schema.pieceStore)
    .values({ connectionId, key, value: Math.min(6, attempt) })
    .onConflictDoUpdate({
      target: [
        schema.pieceStore.workspaceId,
        schema.pieceStore.connectionId,
        schema.pieceStore.key,
      ],
      set: {
        value: sql`to_jsonb(greatest(coalesce((${schema.pieceStore.value} #>> '{}')::int, 0), ${Math.min(6, attempt)}::int))`,
      },
    });
}
