import { createHash } from 'node:crypto';
import { movementPaused, schema, type TenantDb, type TenantTx } from '@ocmgr/db';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  callbackUrl,
  McpEventError,
  validWebhookSecret,
  verifyMcpCallback,
} from './mcp-callback.js';
import {
  canonicalMcpArguments,
  MCP_EVENT_CATALOGUE,
  mcpArgumentsFilter,
  mcpEventVolume,
  mcpWorkspaceVolumes,
  UUID_FILTERS,
} from './mcp-catalogue.js';
import {
  mcpAcknowledgementSince,
  mcpHead,
  replayMcpEvents,
  validateMcpCursor,
} from './mcp-replay.js';
import { mcpAcknowledgements, mcpTenantId } from './mcp-tenant.js';
import type { EventsClient } from './outpost.js';
import type { TenantRunner } from './publish.js';

const t = schema.mcpSubscriptions;
export const MCP_TTL = { min: 60_000, default: 30 * 86_400_000, max: 30 * 86_400_000 };
export type McpEventPrincipal = {
  principal: string;
  clientId?: string;
  grantId?: string;
  grantGeneration?: number;
  resource?: string;
};
/** The same acting client owns creation, refresh and read-scope inspection. */
export function mcpSubscriptionClientId(principal: McpEventPrincipal): string | null {
  return (
    principal.clientId ?? (principal.principal.startsWith('api:') ? principal.principal : null)
  );
}
const identityParams = z
  .object({
    name: z.string(),
    arguments: z.record(z.string(), z.unknown()).default({}),
    delivery: z.object({
      mode: z.string().optional(),
      url: z.string().max(4096),
      secret: z.string().optional(),
    }),
    cursor: z.string().nullable().optional(),
    ttlMs: z.number().int().nonnegative().nullable().optional(),
    maxAgeMs: z.number().int().nonnegative().optional(),
    _meta: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object')
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, v]) => `${JSON.stringify(key)}:${canonicalJson(v)}`)
      .join(',')}}`;
  return JSON.stringify(value);
}
export function subscriptionId(
  workspaceId: string,
  principal: string,
  url: string,
  name: string,
  args: Record<string, unknown>,
) {
  return storedSubscriptionId(workspaceId, principal, url, name, canonicalMcpArguments(args));
}

function storedSubscriptionId(
  workspaceId: string,
  principal: string,
  url: string,
  name: string,
  args: Record<string, unknown>,
) {
  return `sub_${createHash('sha256')
    .update(
      canonicalJson({
        workspaceId: workspaceId.toLowerCase(),
        principal,
        url,
        name,
        // Keep existing IDs stable when descriptive metadata is added or changed.
        arguments: Object.fromEntries(Object.entries(args).filter(([key]) => key !== 'purpose')),
      }),
    )
    .digest('hex')}`;
}
export function grantTtlMs(ttl: number | null | undefined) {
  return Math.min(
    MCP_TTL.max,
    Math.max(MCP_TTL.min, ttl === null ? MCP_TTL.max : (ttl ?? MCP_TTL.default)),
  );
}
function parse(raw: unknown, subscribing: boolean) {
  const parsed = identityParams.safeParse(raw);
  if (!parsed.success) throw new McpEventError(-32602, 'Invalid event subscription parameters');
  const input = parsed.data;
  // SEP-3415 unsubscribe identifies delivery by URL alone. ChatGPT also
  // sends mode. Subscribe still requires an explicit webhook mode and secret.
  if (subscribing && input.delivery.mode === undefined)
    throw new McpEventError(-32602, 'Missing delivery mode');
  if (input.delivery.mode !== undefined && input.delivery.mode !== 'webhook')
    throw new McpEventError(-32014, 'Only webhook delivery is supported', {
      feature: 'deliveryMode',
      value: input.delivery.mode,
    });
  const entry = MCP_EVENT_CATALOGUE.find((e) => e.name === input.name);
  if (!entry) throw new McpEventError(-32011, 'Unknown event', { kind: 'event' });
  const args = entry.argumentsSchema.safeParse(input.arguments);
  if (!args.success)
    throw new McpEventError(-32602, 'Arguments do not match the event inputSchema');
  if (subscribing && !validWebhookSecret(input.delivery.secret ?? ''))
    throw new McpEventError(-32602, 'delivery.secret must encode 24–64 bytes with whsec_');
  return {
    ...input,
    arguments: args.data as Record<string, string | boolean>,
    url: callbackUrl(input.delivery.url),
  };
}

async function lock(tx: TenantTx, id: string) {
  // Serializes refresh, cancel and expiry, including across serving replicas.
  await tx.execute(
    sql`select pg_advisory_xact_lock(20261016, hashtext(${`${tx.workspaceId}:${id}`}))`,
  );
}
async function lockPrincipal(tx: TenantTx, principal: string) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(20261017, hashtext(${`${tx.workspaceId}:${principal}`}))`,
  );
}
async function touchPrincipal(tx: TenantTx, principal: string, now: Date) {
  await tx
    .insert(schema.mcpPrincipalTenants)
    .values({ principal, lastActiveAt: now })
    .onConflictDoUpdate({
      target: [schema.mcpPrincipalTenants.workspaceId, schema.mcpPrincipalTenants.principal],
      set: { lastActiveAt: now },
    });
}

export async function mcpSubscriptionAuthorized(tx: TenantTx, id: string) {
  const result = await tx.execute<{ allowed: boolean }>(
    sql`select mcp_subscription_authorized(${id}) as allowed`,
  );
  return result.rows[0]?.allowed === true;
}

export function mcpSubscriptions(options: {
  run: TenantRunner;
  workspaceId: string;
  principal: McpEventPrincipal;
  client: EventsClient;
  verify?: typeof verifyMcpCallback;
  now?: () => Date;
  publicUrl?: string;
}) {
  const { run, workspaceId, principal, client } = options;
  const tenant = mcpTenantId(workspaceId, principal.principal);
  const clientId = mcpSubscriptionClientId(principal);
  const identity = clientId ? `${principal.principal}:${clientId}` : principal.principal;
  const now = options.now ?? (() => new Date());
  if (!/^(user|api):.+/.test(principal.principal))
    throw new McpEventError(-32012, 'An authenticated principal is required');
  // Before UUID filters were normalized, the same subscription could have a
  // mixed-case key. Reuse its destination and cursor. Prefer the exact old
  // spelling if several variants already exist, so each can still be canceled.
  async function resolveId(input: ReturnType<typeof parse>) {
    const { name, arguments: args, url } = input;
    const canonical = subscriptionId(workspaceId, identity, url.href, name, args);
    if (!UUID_FILTERS.some((key) => args[key] !== undefined)) return canonical;
    const exact = storedSubscriptionId(workspaceId, identity, url.href, name, args);
    const candidates = await run((tx) =>
      tx
        .select({ id: t.id, arguments: t.arguments })
        .from(t)
        .where(
          and(
            eq(t.principal, principal.principal),
            clientId === null ? isNull(t.clientId) : eq(t.clientId, clientId),
            eq(t.eventName, name),
            eq(t.callbackHash, createHash('sha256').update(url.href).digest('hex')),
          ),
        )
        .orderBy(asc(t.id)),
    );
    if (candidates.some((row) => row.id === exact)) return exact;
    if (candidates.some((row) => row.id === canonical)) return canonical;
    return (
      candidates.find(
        (row) => subscriptionId(workspaceId, identity, url.href, name, row.arguments) === canonical,
      )?.id ?? canonical
    );
  }

  return {
    async subscribe(raw: unknown) {
      const input = parse(raw, true);
      if (input.cursor != null) validateMcpCursor(input.cursor);
      const id = await resolveId(input);
      input.arguments = canonicalMcpArguments(input.arguments);
      if (!client.upsertMcpDestination)
        throw new McpEventError(-32014, 'MCP event delivery is not configured', {
          feature: 'deliveryMode',
        });
      await client.assertMcpDelivery?.();
      const verificationHash = createHash('sha256')
        .update(`${input.url.href}\0${input.delivery.secret}`)
        .digest('hex');
      const [previous] = await run((tx) => tx.select().from(t).where(eq(t.id, id)));
      const expiresAt = new Date(now().getTime() + grantTtlMs(input.ttlMs));
      if (
        !previous ||
        previous.expiresAt <= now() ||
        previous.verificationHash !== verificationHash
      )
        await (options.verify ?? verifyMcpCallback)(
          `${workspaceId}:${principal.principal}`,
          input.url,
          input.delivery.secret as string,
          id,
        );
      // Persist a cleanup record BEFORE remote creation. A crash or
      // lost response can leave an external destination; the sweep must know its id.
      await run(async (tx) => {
        await lockPrincipal(tx, principal.principal);
        await lock(tx, id);
        await touchPrincipal(tx, principal.principal, now());
        await tx
          .insert(t)
          .values({
            id,
            principal: principal.principal,
            clientId,
            grantId: principal.grantId ?? null,
            grantGeneration: principal.grantGeneration ?? null,
            resource: principal.resource ?? null,
            eventName: input.name,
            arguments: Object.fromEntries(
              Object.entries(input.arguments).filter(
                ([key, value]) => key !== 'purpose' || value !== '',
              ),
            ),
            callbackHash: createHash('sha256').update(input.url.href).digest('hex'),
            expiresAt: now(),
            replayCursor: input.cursor ?? (await mcpHead(tx)),
          })
          .onConflictDoUpdate({
            target: t.id,
            set: {
              grantId: principal.grantId ?? null,
              grantGeneration: principal.grantGeneration ?? null,
              resource: principal.resource ?? null,
            },
          });
        if (!(await mcpSubscriptionAuthorized(tx, id)))
          throw new McpEventError(-32012, 'Subscription access has ended');
      });
      const record = await run(async (tx) => {
        await lockPrincipal(tx, principal.principal);
        await lock(tx, id);
        const [record] = await tx.select().from(t).where(eq(t.id, id));
        if (
          !record ||
          record.principal !== principal.principal ||
          !(await mcpSubscriptionAuthorized(tx, id))
        )
          throw new McpEventError(-32012, 'Subscription access has ended');
        // A bounded Outpost request under this lock prevents a stale expiry from
        // deleting a concurrent refresh. Verification is outside the transaction.
        await client.upsertMcpDestination?.(tenant, {
          id,
          principal: principal.principal,
          name: input.name,
          url: input.url.href,
          secret: input.delivery.secret as string,
          filter: mcpArgumentsFilter(input.name, input.arguments, clientId ?? undefined),
          expiresAt,
        });
        // Omitted purpose keeps the last description; an explicit empty value clears it.
        const args = canonicalMcpArguments(record.arguments);
        if (input.arguments.purpose !== undefined) args.purpose = input.arguments.purpose;
        if (args.purpose === '') delete args.purpose;
        await tx
          .update(t)
          .set({
            expiresAt,
            verificationHash,
            arguments: args,
            clientId,
            grantId: principal.grantId ?? null,
            grantGeneration: principal.grantGeneration ?? null,
            resource: principal.resource ?? null,
          })
          .where(eq(t.id, id));
        return { ...record, arguments: args, expiresAt, clientId };
      });
      const replay =
        !previous && input.cursor == null
          ? { cursor: record.replayCursor ?? '0', truncated: false }
          : await replayMcpEvents(
              run,
              record,
              client,
              input.cursor ?? record.replayCursor ?? '0',
              options.publicUrl ?? 'http://localhost:3000',
              input.maxAgeMs,
              now(),
            );
      return {
        id,
        refreshBefore: expiresAt.toISOString(),
        ...mcpEventVolume(input.name, await mcpWorkspaceVolumes(run, workspaceId)),
        ...replay,
      };
    },
    async unsubscribe(raw: unknown, { requireExisting = false } = {}) {
      const input = parse(raw, false);
      const id = await resolveId(input);
      const { canceled } = await cancelMcpSubscription(
        run,
        workspaceId,
        client,
        id,
        principal.principal,
      );
      if (requireExisting && !canceled)
        throw new McpEventError(-32011, 'Unknown subscription', { kind: 'subscription' });
      return {};
    },
  };
}

export async function listMcpSubscriptions(
  tx: TenantTx,
  principal?: string,
  clientId?: string | null,
) {
  const rows = await tx
    .select()
    .from(t)
    .where(
      and(
        principal ? eq(t.principal, principal) : undefined,
        clientId === undefined
          ? undefined
          : clientId === null
            ? isNull(t.clientId)
            : eq(t.clientId, clientId),
      ),
    )
    .orderBy(asc(t.createdAt), asc(t.id));
  return rows.map(
    ({
      callbackHash: _hash,
      grantGeneration: _generation,
      resource: _resource,
      replayCursor: _cursor,
      verificationHash: _verification,
      ...row
    }) => ({
      ...row,
      purpose: typeof row.arguments.purpose === 'string' ? row.arguments.purpose : null,
      expiresAt: row.expiresAt.toISOString(),
      createdAt: row.createdAt.toISOString(),
      recommended: MCP_EVENT_CATALOGUE.some((e) => e.name === row.eventName && e.recommended),
    }),
  );
}
export async function cancelMcpSubscription(
  run: TenantRunner,
  workspaceId: string,
  client: EventsClient,
  id: string,
  principal?: string,
) {
  return run(async (tx) => {
    const [candidate] = await tx.select().from(t).where(eq(t.id, id));
    if (!candidate || (principal && candidate.principal !== principal)) return { canceled: false };
    await lockPrincipal(tx, candidate.principal);
    await lock(tx, id);
    const [row] = await tx.select().from(t).where(eq(t.id, id));
    if (!row || (principal && row.principal !== principal)) return { canceled: false };
    if (!client.deleteMcpDestination)
      throw new McpEventError(-32014, 'MCP event delivery is not configured');
    await client.deleteMcpDestination(mcpTenantId(workspaceId, row.principal), id);
    await tx.delete(t).where(eq(t.id, id));
    await touchPrincipal(tx, row.principal, new Date());
    return { canceled: true };
  });
}

// Outpost destinations have neither TTL nor knowledge of OCMGR's live access grants.
export async function reconcileMcpSubscriptions(
  run: TenantRunner,
  workspaceId: string,
  client: EventsClient,
  now = new Date(),
  publicUrl = 'http://localhost:3000',
  dispatchSettledReplay = false,
  hosted = false,
) {
  const rows = await run((tx) => tx.select().from(t).orderBy(asc(t.id)));
  // Remove legacy agent destinations in the workspace tenant only.
  // Customer destinations are never mutated.
  for (const id of (await client.mcpDestinationIds?.(workspaceId)) ?? [])
    await client.deleteMcpDestination?.(workspaceId, id);
  const ids = new Map(rows.map((row) => [row.id, row.principal]));
  for (const principal of new Set(rows.map((row) => row.principal)))
    for (const id of (await client.mcpDestinationIds?.(mcpTenantId(workspaceId, principal))) ?? [])
      ids.set(id, principal);
  let removed = 0;
  let failed: unknown;
  for (const [id, principal] of ids) {
    try {
      await run(async (tx) => {
        await lockPrincipal(tx, principal);
        await lock(tx, id);
        const [row] = await tx.select().from(t).where(eq(t.id, id));
        if (row && row.expiresAt > now && (await mcpSubscriptionAuthorized(tx, id))) return;
        if (!client.deleteMcpDestination) throw new Error('MCP destination cleanup is unavailable');
        await client.deleteMcpDestination(mcpTenantId(workspaceId, principal), id);
        await tx.delete(t).where(eq(t.id, id));
        await touchPrincipal(tx, principal, now);
        removed++;
      });
    } catch (error) {
      failed ??= error;
    }
  }
  // Once per principal per sweep, independent of event volume. Never read attempts
  // for revoked/cancelled subscriptions, and never let one grant block another.
  const { active, dispatch } = await run(async (tx) => {
    // Reconcile acknowledgements before they expire, even when replay is paused.
    const dispatch = dispatchSettledReplay && !(await movementPaused(tx, hosted, now));
    const candidates = await tx.select().from(t);
    const allowed = [];
    for (const row of candidates)
      if (row.expiresAt > now && (await mcpSubscriptionAuthorized(tx, row.id))) allowed.push(row);
    return { active: allowed, dispatch };
  });
  for (const principal of new Set(active.map((s) => s.principal))) {
    try {
      const acknowledgements = await mcpAcknowledgements(
        client,
        mcpTenantId(workspaceId, principal),
        undefined,
        await mcpAcknowledgementSince(
          run,
          active.filter((s) => s.principal === principal).map((s) => s.replayCursor ?? '0'),
          now,
        ),
      );
      for (const row of active.filter((s) => s.principal === principal))
        await replayMcpEvents(
          run,
          row,
          client,
          row.replayCursor ?? '0',
          publicUrl,
          undefined,
          now,
          acknowledgements,
          dispatch ? 'settled-replay' : false,
        );
    } catch (error) {
      failed ??= error;
    }
  }
  const tenants = await run((tx) => tx.select().from(schema.mcpPrincipalTenants));
  for (const tenant of tenants) {
    try {
      await run(async (tx) => {
        await lockPrincipal(tx, tenant.principal);
        const eligible = await tx.execute<{ principal: string }>(sql`
          select p.principal from mcp_principal_tenants p
          where p.principal = ${tenant.principal} and p.last_active_at < ${new Date(now.getTime() - 30 * 86400_000)}
            and not exists (select 1 from mcp_subscriptions s where s.principal = p.principal)
            and not exists (select 1 from mcp_event_deliveries d where d.principal = p.principal and
              (coalesce(d.published_at, d.failed_at) is null or coalesce(d.published_at, d.failed_at) >= ${new Date(now.getTime() - 30 * 86400_000)}))`);
        if (!eligible.rows.length || !client.deleteMcpTenant) return;
        await client.deleteMcpTenant(mcpTenantId(workspaceId, tenant.principal));
        await tx
          .delete(schema.mcpPrincipalTenants)
          .where(eq(schema.mcpPrincipalTenants.principal, tenant.principal));
      });
    } catch (error) {
      failed ??= error;
    }
  }
  if (failed) throw failed;
  return removed;
}
export async function sweepMcpSubscriptions(
  db: TenantDb,
  client: EventsClient,
  after?: string,
  onFailure?: (workspaceId: string) => void,
  publicUrl = 'http://localhost:3000',
  hosted = false,
) {
  const deadline = Date.now() + 20_000;
  const rows = await db.sweeper(
    async (tx) =>
      (
        await tx.execute<{ id: string }>(
          sql`select distinct workspace_id as id from (select workspace_id from mcp_subscriptions union select workspace_id from mcp_principal_tenants) p
        where (${after ?? null}::uuid is null or workspace_id > ${after ?? null}::uuid)
        order by workspace_id limit 100`,
        )
      ).rows,
  );
  let last = after;
  for (const row of rows) {
    try {
      await reconcileMcpSubscriptions(
        (fn) => db.tenant(row.id, fn),
        row.id,
        client,
        new Date(),
        publicUrl,
        true,
        hosted,
      );
    } catch {
      onFailure?.(row.id);
    }
    last = row.id;
    if (Date.now() >= deadline) return last;
  }
  return rows.length === 100 ? last : undefined;
}
