import { createHash, randomUUID } from 'node:crypto';
import type { Actor } from '@ocmgr/core';
import { schema, type TenantTx, type Tx } from '@ocmgr/db';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { RequestRefusedError } from './errors.js';

export const IdempotencyKey = z
  .string()
  .min(1)
  .max(200)
  .optional()
  .describe(
    'Optional retry key (1–200 characters). Prefer event_id for event-driven actions; add this key only to distinguish workflows acting on the same event. Completed retries return the first result even if input changes, with replayed: true and input_differed: true when different. Retained for 30 days.',
  );
export const IdempotencyEventId = z
  .uuid()
  .optional()
  .describe(
    'Pass the event’s data.event_id on any action taken in response to an MCP event. Datum derives the retry key from workspace, tool, principal and event; add idempotency_key only to separate workflows. Unknown, foreign or erased events return NOT_FOUND.',
  );
export const IdempotencyReplay = z
  .boolean()
  .optional()
  .describe('True when returning a completed retry receipt without acting again.');
export const IdempotencyResult = {
  replayed: IdempotencyReplay,
  input_differed: z
    .boolean()
    .optional()
    .describe('True when a replay returns the first result despite different normalized input.'),
  idempotency_replayed: IdempotencyReplay.describe('Compatibility alias for replayed.'),
};
export interface IdempotencyResultFlags {
  replayed?: boolean;
  input_differed?: boolean;
  idempotency_replayed?: boolean;
}
type Runner = <T>(fn: (tx: TenantTx) => Promise<T>) => Promise<T>;
// Own two-integer advisory namespace; never share pg-boss/backup's bigint locks.
const TOOL_IDEMPOTENCY_LOCK_CLASS = 20261018;
const table = schema.toolIdempotency;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .filter(([k, v]) => k !== 'idempotency_key' && k !== 'event_id' && v !== undefined)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, canonical(v)]),
    );
  return value;
}
export function idempotencyPrincipal(actor: Actor): string {
  return `${actor.type}:${actor.id ?? 'local-operator'}`;
}
interface Request {
  tool: string;
  actor: Actor;
  key?: string | undefined;
  eventId?: string | undefined;
  input: unknown;
}
function identity(tx: TenantTx, request: Request) {
  const key = IdempotencyKey.parse(request.key);
  const eventId = IdempotencyEventId.parse(request.eventId)?.toLowerCase();
  if (key === undefined && eventId === undefined) throw new Error('Missing retry key');
  return {
    workspaceId: tx.workspaceId,
    tool: request.tool,
    principal:
      eventId === undefined
        ? idempotencyPrincipal(request.actor)
        : JSON.stringify([idempotencyPrincipal(request.actor), request.actor.clientId ?? null]),
    // Separate the namespace from legacy key-only hashes, preserving existing receipts.
    keyHash:
      eventId === undefined
        ? hash(key as string)
        : `event:${hash(JSON.stringify([eventId, key ?? null]))}`,
  };
}
function predicate(id: ReturnType<typeof identity>) {
  return and(
    eq(table.workspaceId, id.workspaceId),
    eq(table.tool, id.tool),
    eq(table.principal, id.principal),
    eq(table.keyHash, id.keyHash),
  );
}
async function reserve(tx: TenantTx, request: Request) {
  const id = identity(tx, request);
  if (request.eventId !== undefined) {
    // All authenticated read/write principals can read this workspace’s retained
    // events (get_event_context). RLS and the erasure gate apply on every retry.
    const [event] = await tx
      .select({ id: schema.outboundEvents.id })
      .from(schema.outboundEvents)
      .where(
        and(
          eq(schema.outboundEvents.id, request.eventId),
          isNull(schema.outboundEvents.redactedAt),
        ),
      )
      .limit(1);
    if (!event) throw new RequestRefusedError('NOT_FOUND', 'Event context is unavailable.');
  }
  // Serialize only this principal/tool/key, including first calls and expiry reuse.
  await tx.execute(
    sql`select pg_advisory_xact_lock(${TOOL_IDEMPOTENCY_LOCK_CLASS}, hashtext(${JSON.stringify(id)}))`,
  );
  const inputHash = hash(JSON.stringify(canonical(request.input)));
  const [row] = await tx.select().from(table).where(predicate(id));
  const now = new Date();
  if (row && row.expiresAt > now) {
    if (row.completedAt) {
      if (!row.result)
        throw new RequestRefusedError(
          'CONFLICT',
          'The recorded result was erased; this action cannot be replayed.',
        );
      return { id, replay: row.result, inputDiffered: row.inputHash !== inputHash, token: null };
    }
    if (row.leaseUntil && row.leaseUntil > now)
      throw new RequestRefusedError(
        'CONFLICT',
        'This action is still in progress. Retry the same key after its five-minute lease expires.',
      );
  }
  const token = randomUUID();
  const pending = row && row.expiresAt > now ? row.result : null;
  const values = {
    ...id,
    // Resuming durable work still executes its original normalized input.
    inputHash: pending && row ? row.inputHash : inputHash,
    result: pending,
    completedAt: null,
    leaseToken: token,
    leaseUntil: new Date(now.getTime() + 300_000),
    expiresAt:
      row && row.expiresAt > now ? row.expiresAt : new Date(now.getTime() + 30 * 86400_000),
  };
  await tx
    .insert(table)
    .values(values)
    .onConflictDoUpdate({
      target: [table.workspaceId, table.tool, table.principal, table.keyHash],
      set: values,
    });
  return { id, replay: null, pending, inputDiffered: false, token };
}
async function complete(
  tx: TenantTx,
  receipt: Awaited<ReturnType<typeof reserve>>,
  result: Record<string, unknown>,
) {
  await tx
    .update(table)
    .set({ result, completedAt: new Date(), leaseUntil: null })
    .where(
      and(
        predicate(receipt.id),
        eq(table.leaseToken, receipt.token as string),
        isNull(table.completedAt),
      ),
    );
}
/** Local receipt and write share the caller's transaction. Optional projections keep note text out. */
export async function idempotentWrite<T extends object>(
  tx: TenantTx,
  request: Request,
  write: () => Promise<T>,
  storage?: {
    save(value: T): Record<string, unknown>;
    load(value: Record<string, unknown>): Promise<T>;
  },
): Promise<T & IdempotencyResultFlags> {
  if (request.key === undefined && request.eventId === undefined) return write();
  const receipt = await reserve(tx, request);
  if (receipt.replay)
    return {
      ...(storage ? await storage.load(receipt.replay) : (receipt.replay as T)),
      replayed: true,
      idempotency_replayed: true,
      ...(receipt.inputDiffered ? { input_differed: true } : {}),
    };
  const result = await write();
  await complete(tx, receipt, storage ? storage.save(result) : (result as Record<string, unknown>));
  return { ...result, replayed: false, idempotency_replayed: false };
}
export interface PostOutcomePolicy<T> {
  outcome(result: T): 'complete' | 'retry';
  /** Resume durable work (such as a sink delivery) with its existing backoff. */
  resume?(previous: T): Promise<T>;
}
async function releasePost(
  tx: TenantTx,
  receipt: Awaited<ReturnType<typeof reserve>>,
  pending?: Record<string, unknown>,
) {
  await tx
    .update(table)
    .set({
      leaseUntil: new Date(0),
      ...(pending === undefined ? {} : { result: pending }),
    })
    .where(
      and(
        predicate(receipt.id),
        eq(table.leaseToken, receipt.token as string),
        isNull(table.completedAt),
      ),
    );
}
/** Reserve/commit before I/O, complete after. A crash can duplicate, never silently suppress. */
export async function idempotentPost<T extends object>(
  run: Runner,
  request: Request,
  post: () => Promise<T>,
  policy?: PostOutcomePolicy<T>,
): Promise<T & IdempotencyResultFlags> {
  if (request.key === undefined && request.eventId === undefined) return post();
  const receipt = await run((tx) => reserve(tx, request));
  if (receipt.replay)
    return {
      ...(receipt.replay as T),
      replayed: true,
      idempotency_replayed: true,
      ...(receipt.inputDiffered ? { input_differed: true } : {}),
    };
  try {
    const result =
      receipt.pending && policy?.resume ? await policy.resume(receipt.pending as T) : await post();
    if (policy?.outcome(result) === 'retry') {
      await run((tx) =>
        releasePost(tx, receipt, policy.resume ? (result as Record<string, unknown>) : undefined),
      );
    } else {
      await run((tx) => complete(tx, receipt, result as Record<string, unknown>));
    }
    return { ...result, replayed: false, idempotency_replayed: false };
  } catch (error) {
    await run((tx) => releasePost(tx, receipt)).catch(() => {});
    throw error;
  }
}
/** Only db.sweeper() has DELETE; its RLS policy independently enforces expiry. */
export async function sweepToolIdempotency(tx: Tx): Promise<number> {
  const result = await tx.execute(
    sql`delete from tool_idempotency where (workspace_id, tool, principal, key_hash) in (select workspace_id, tool, principal, key_hash from tool_idempotency where expires_at < now() order by expires_at limit 1000) returning key_hash`,
  );
  return result.rows.length;
}
