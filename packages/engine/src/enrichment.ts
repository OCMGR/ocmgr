import { randomUUID } from 'node:crypto';
import {
  anyEstimateDisproved,
  lockWorkspace as lockGraph,
  schema,
  type TenantDb,
  type TenantTx,
  type Tx,
} from '@ocmgr/db';
import { createApollo } from '@ocmgr/enrichment-apollo';
import {
  type EnrichmentAdapter,
  EnrichmentError,
  type EnrichmentKey,
  EnrichmentResult,
  ProviderId,
} from '@ocmgr/enrichment-core';
import { createMcp, McpConfig, mcpCacheNamespace } from '@ocmgr/enrichment-mcp';
import { createPdl } from '@ocmgr/enrichment-pdl';
import { lockWorkspace } from '@ocmgr/vault';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { storedConnectorSettings } from './connector-config.js';
import { readCredentials } from './credentials.js';
import { readEmailTrust, verifiedSightingSql } from './email-trust.js';
import { enrichmentMcpToken } from './enrichment-mcp-auth.js';
import {
  AUTOMATIC_ENRICHMENT_STOPPED_STATUSES,
  CACHE_MS,
  enrichmentCaps,
  hasEnrichmentActivity,
  keyHash,
  strongKeys,
  usableCachedResult,
  wasErased,
} from './enrichment-state.js';
import { erasedGuard } from './erasedGuard.js';
import { addIdentityFragments } from './fragments.js';
import { resolveMemberId } from './member-resolution.js';
import { recordOrganisationEnrichment } from './organisations.js';
import { previewTransaction } from './preview.js';

const {
  enrichmentCache: cache,
  enrichmentUsage: usage,
  enrichmentRequests: requests,
  connections,
} = schema;
export const EnrichInput = z.strictObject({ id: z.uuid(), dryRun: z.boolean().optional() });
export const EnrichBatchInput = z.strictObject({
  limit: z.int().min(1).max(10000),
  dryRun: z.boolean().optional(),
});
export const EnrichmentProjection = z.object({
  members: z.int(),
  projected: z.array(z.object({ provider: ProviderId, maxCalls: z.int() })),
});
export const EnrichResult = z.strictObject({
  memberId: z.uuid(),
  status: z.enum([
    'enriched',
    'miss',
    'off',
    'ineligible',
    'busy',
    'erased',
    'failed',
    'queued',
    'not_configured',
    'no_cap',
  ]),
  provider: ProviderId.optional(),
  cached: z.boolean().default(false),
  fragments: z.number().int().min(0).default(0),
  retryAfterSeconds: z.number().int().positive().optional(),
});
export type EnrichResult = z.infer<typeof EnrichResult>;
export const EnrichmentUsageResult = z.strictObject({
  month: z.string(),
  providers: z.array(
    z.strictObject({
      provider: ProviderId,
      connectionId: z.uuid().nullable(),
      /** A credential record is on file for this provider's connection. */
      hasKey: z.boolean(),
      calls: z.number().int(),
      cap: z.number().int(),
      remaining: z.number().int(),
    }),
  ),
});
export const defaultEnrichmentProviders = () => [createPdl(), createApollo()];
const namespace = (adapter: EnrichmentAdapter) => adapter.cacheNamespace ?? adapter.id;
/**
 * The cache namespace a stored MCP connection names, or `null` when no adapter
 * can be built from it at all. `connection create` validates the *shape* of an
 * MCP config but never resolves `mapping` against the catalogue, so a typo
 * there is stored happily and only fails when something tries to build the
 * adapter. That must be a provider that cannot run — the same answer as no
 * credential — and never an exception out of `enrichMember`, which would take
 * PDL and Apollo down with it and answer `INTERNAL` to a call that is merely
 * misconfigured. `connection verify` is where the operator is told.
 */
function mcpNamespaceOf(config: Record<string, unknown>): string | null {
  try {
    const { provider: _p, ...rest } = storedConnectorSettings(config);
    return mcpCacheNamespace(McpConfig.parse(rest));
  } catch {
    return null;
  }
}
const cacheWhere = (provider: string, key: EnrichmentKey) =>
  and(eq(cache.provider, provider), eq(cache.keyKind, key.kind), eq(cache.keyHash, keyHash(key)));
const usageWhere = (provider: string, month: string) =>
  and(eq(usage.provider, provider), eq(usage.month, month));
export async function getEnrichmentUsage(
  tx: TenantTx,
  now = new Date(),
): Promise<z.infer<typeof EnrichmentUsageResult>> {
  const month = now.toISOString().slice(0, 7),
    caps = await enrichmentCaps(tx);
  const rows = await tx.select().from(usage).where(eq(usage.month, month));
  // `hasKey` is answered from the ciphertext's presence, not from its contents.
  // Opening the vault on a plain `read`-scoped call would give the read path
  // more access than the question needs. A connection's credential record is its
  // provider key, so the column says everything the caller is owed.
  const conns = await tx
    .select({
      id: connections.id,
      config: connections.config,
      hasKey: sql<boolean>`${connections.credentialsEnc} is not null`,
    })
    .from(connections)
    .where(
      and(
        eq(connections.kind, 'enrichment'),
        sql`${connections.config}->>'connector'='enrichment'`,
      ),
    );
  return {
    month,
    providers: ProviderId.options.map((provider) => {
      const conn = conns.find((c) => c.config.provider === provider),
        calls = rows.find((r) => r.provider === provider)?.calls ?? 0;
      return {
        provider,
        connectionId: conn?.id ?? null,
        hasKey: conn?.hasKey === true || (provider === 'mcp' && conn?.config.auth === 'none'),
        calls,
        cap: caps[provider],
        remaining: Math.max(0, caps[provider] - calls),
      };
    }),
  };
}
export async function queueEnrichment(
  tx: TenantTx,
  id: string,
  now = new Date(),
): Promise<EnrichResult> {
  // Vault fence shared: only excludes erasure and rotation (ADR 0053).
  await lockWorkspace(tx, 'shared');
  await lockGraph(tx, 'exclusive', 'enrichment.queue');
  const memberId = await resolveMemberId(tx, id);
  await erasedGuard(tx, [memberId]);
  const { providers } = await getEnrichmentUsage(tx, now);
  const configured = providers.filter((provider) => provider.hasKey);
  const unavailable =
    configured.length === 0
      ? 'not_configured'
      : configured.every((provider) => provider.remaining === 0)
        ? 'no_cap'
        : null;
  if (unavailable) return { memberId, status: unavailable, cached: false, fragments: 0 };
  await tx
    .insert(requests)
    .values({ memberId, manual: true, nextAttemptAt: now })
    .onConflictDoUpdate({
      target: [requests.workspaceId, requests.memberId],
      set: { manual: true, pending: true, nextAttemptAt: now, failures: 0 },
    });
  return { memberId, status: 'queued', cached: false, fragments: 0 };
}
/**
 * Who `enrich --all --limit N` should spend its N on.
 *
 * Ordering active members by id would repeatedly pick the same slice, including
 * members with no lookup key. Successive runs could never work through a
 * community larger than one `--limit`.
 *
 * Only members carrying something `reserve` could turn into a key, only
 * members whose last attempt is older than the cache window (inside it a lookup
 * can only re-read the cache), and oldest attempt first so successive runs
 * advance. `reserve` still applies the real rule — role mailboxes, LinkedIn
 * canonicalisation, erasure, the cap — and a member this admits but it rejects
 * costs a `skip` and no provider call.
 */
export async function enrichmentCandidates(tx: TenantTx, limit: number, now = new Date()) {
  const trust = await readEmailTrust(tx);
  const boundedRequests = await anyEstimateDisproved(tx, [
    { select: sql`select id from ${schema.members}`, label: 'enrichment_candidate_members' },
    { select: sql`select member_id from ${requests}`, label: 'enrichment_candidate_requests' },
  ]);
  const boundedKeys = await anyEstimateDisproved(tx, [
    { select: sql`select id from ${schema.members}`, label: 'enrichment_candidate_members' },
    { select: sql`select id from ${schema.identities}`, label: 'enrichment_candidate_identities' },
    {
      select: sql`select id from ${schema.observations}`,
      label: 'enrichment_candidate_observations',
    },
  ]);
  if (boundedRequests || boundedKeys) {
    // Both joins can multiply tenant ranges independently. Preserve healthy
    // joins; recover only a relation whose estimate a bounded probe disproved.
    const requestJoin = boundedRequests
      ? sql`left join lateral (select checked_at from ${requests} r
          where r.workspace_id=m.workspace_id and r.member_id=m.id offset 0) r on true`
      : sql`left join ${requests} r on r.member_id=m.id`;
    const observationJoin = boundedKeys
      ? sql`cross join lateral (select o.* from ${schema.observations} o
          where o.workspace_id=i.workspace_id and o.identity_id=i.id offset 0) o`
      : sql`join ${schema.observations} o on o.identity_id=i.id`;
    const rows = await tx.execute<{ id: string }>(sql`
      select m.id from ${schema.members} m ${requestJoin}
      where m.status='active' and exists (
        select 1 from ${schema.identities} i ${observationJoin}
        where i.member_id=m.id
          ${boundedKeys ? sql`and i.workspace_id=m.workspace_id` : sql``}
          and o.redacted_at is null
          and ((o.field in ('email','commit_email') and ${verifiedSightingSql(trust, sql`o`, sql`i.connection_id`, sql`o.verified`)})
            or o.field in ('url','profile_url'))
        ${boundedKeys ? sql`offset 0` : sql``}
      ) and (r.checked_at is null or r.checked_at < ${new Date(now.getTime() - CACHE_MS)})
      order by r.checked_at asc nulls first, m.id
      limit ${Math.max(1, Math.min(limit, 10000))}
    `);
    return rows.rows.map((r) => r.id);
  }
  const rows = await tx
    .select({ id: schema.members.id })
    .from(schema.members)
    .leftJoin(requests, eq(requests.memberId, schema.members.id))
    .where(
      and(
        eq(schema.members.status, 'active'),
        sql`exists (
          select 1 from ${schema.identities} i
          join ${schema.observations} o on o.identity_id = i.id
          where i.member_id = ${schema.members.id}
            and o.redacted_at is null
            and ((o.field in ('email','commit_email') and ${verifiedSightingSql(trust, sql`o`, sql`i.connection_id`, sql`o.verified`)})
                 or o.field in ('url','profile_url'))
        )`,
        sql`(${requests.checkedAt} is null or ${requests.checkedAt} < ${new Date(now.getTime() - CACHE_MS)})`,
      ),
    )
    .orderBy(sql`${requests.checkedAt} asc nulls first`, schema.members.id)
    .limit(Math.max(1, Math.min(limit, 10000)));
  return rows.map((r) => r.id);
}
/**
 * What a terminal run leaves behind so the next one moves on. The queue writes
 * the same three columns from `enrich.member`; without this the CLI's own runs
 * would be invisible to `enrichmentCandidates`, which would repeat the members.
 */
export async function recordEnrichmentCheck(
  tx: TenantTx,
  memberId: string,
  status: EnrichResult['status'],
  now = new Date(),
) {
  await lockGraph(tx, 'exclusive', 'enrichment.check');
  if ((await erasedGuard(tx, [memberId], 'drop')).has(memberId)) return;
  await tx
    .insert(requests)
    .values({ memberId, manual: true, pending: false, lastStatus: status, checkedAt: now })
    .onConflictDoUpdate({
      target: [requests.workspaceId, requests.memberId],
      set: { pending: false, lastStatus: status, checkedAt: now, failures: 0 },
    });
}
type Reservation =
  | {
      kind: 'call';
      apiKey: string;
      token: string;
      key: EnrichmentKey;
      month: string;
      connectionId: string;
    }
  | {
      kind: 'cache';
      result: EnrichmentResult | null;
      fetchedAt: Date;
      key: EnrichmentKey;
      connectionId: string;
    }
  | {
      kind: 'skip';
      status: 'off' | 'busy' | 'ineligible' | 'erased';
      retryAfterSeconds?: number;
      /** The provider's connection is stopped: not an answer, ask again later. */
      stoppedConnectionId?: string;
    };
async function reserve(
  tx: TenantTx,
  memberId: string,
  adapter: EnrichmentAdapter,
  manual: boolean,
  now: Date,
): Promise<Reservation> {
  // The caller holds the vault and graph locks and has resolved the live member.
  // One read: a manual request is refused as a conflict, an automatic one skips.
  if ((await erasedGuard(tx, [memberId], manual ? 'refuse' : 'drop')).has(memberId))
    return { kind: 'skip', status: 'erased' };
  if (!manual && !(await hasEnrichmentActivity(tx, memberId, now)))
    return { kind: 'skip', status: 'ineligible' };
  const key = (await strongKeys(tx, memberId)).find((k) => adapter.supports(k.kind));
  if (!key) return { kind: 'skip', status: 'ineligible' };
  const cap = (await enrichmentCaps(tx))[adapter.id];
  if (cap === 0) return { kind: 'skip', status: 'off' };
  const [connection] = await tx
    .select({ id: connections.id, config: connections.config, status: connections.status })
    .from(connections)
    .where(
      and(
        eq(connections.kind, 'enrichment'),
        sql`${connections.config}->>'connector'='enrichment'`,
        sql`${connections.config}->>'provider'=${adapter.id}`,
      ),
    )
    .limit(1);
  if (!connection) return { kind: 'skip', status: 'off' };
  // A request can have been queued before the source stopped. Recheck before
  // opening credentials or reserving spend; explicit manual lookups may proceed.
  if (!manual && AUTOMATIC_ENRICHMENT_STOPPED_STATUSES.some((s) => s === connection.status))
    return { kind: 'skip', status: 'off', stoppedConnectionId: connection.id };
  if (adapter.id === 'mcp' && mcpNamespaceOf(connection.config) !== adapter.cacheNamespace)
    return { kind: 'skip', status: 'off' };
  const credentials = await readCredentials(tx, connection.id);
  const apiKey =
    adapter.id !== 'mcp'
      ? credentials.apiKey
      : connection.config.auth === 'none' ||
          (connection.config.auth === 'secret' ? credentials.apiKey : credentials.mcp_tokens)
        ? 'resolved-outside-transaction'
        : undefined;
  if (!apiKey) return { kind: 'skip', status: 'off' };
  const [old] = await tx
    .select()
    .from(cache)
    .where(cacheWhere(namespace(adapter), key));
  if (old?.fetchedAt && old.fetchedAt.getTime() > now.getTime() - CACHE_MS)
    return {
      kind: 'cache',
      connectionId: connection.id,
      result: usableCachedResult(
        key.kind,
        old.result === null ? null : EnrichmentResult.parse(old.result),
      ),
      fetchedAt: old.fetchedAt,
      key,
    };
  if (old?.leaseUntil && old.leaseUntil > now)
    return {
      kind: 'skip',
      status: 'busy',
      retryAfterSeconds: Math.max(1, Math.ceil((old.leaseUntil.getTime() - now.getTime()) / 1000)),
    };
  const month = now.toISOString().slice(0, 7);
  await tx.insert(usage).values({ provider: adapter.id, month, cap }).onConflictDoNothing();
  // Spend resets monthly. The provider's deadline can span that boundary,
  // including a 429 received after the month in which its call was reserved.
  const [budget] = await tx
    .select({
      calls: usage.calls,
      nextCallAt: sql<Date | null>`(select max(p.next_call_at) from enrichment_usage p
        where p.workspace_id = enrichment_usage.workspace_id
          and p.provider = enrichment_usage.provider)`.mapWith(usage.nextCallAt),
    })
    .from(usage)
    .where(usageWhere(adapter.id, month))
    .for('update');
  if (!budget || budget.calls >= cap) return { kind: 'skip', status: 'off' };
  if (budget.nextCallAt && budget.nextCallAt > now)
    return {
      kind: 'skip',
      status: 'busy',
      retryAfterSeconds: Math.max(
        1,
        Math.ceil((budget.nextCallAt.getTime() - now.getTime()) / 1000),
      ),
    };
  await tx
    .update(usage)
    .set({
      calls: budget.calls + 1,
      cap,
      nextCallAt: new Date(now.getTime() + Math.ceil(60000 / Math.max(1, adapter.rateLimit))),
    })
    .where(usageWhere(adapter.id, month));
  const token = randomUUID(),
    leaseUntil = new Date(now.getTime() + 60000);
  await tx
    .insert(cache)
    .values({
      provider: namespace(adapter),
      keyKind: key.kind,
      keyHash: keyHash(key),
      leaseToken: token,
      leaseUntil,
    })
    .onConflictDoUpdate({
      target: [cache.workspaceId, cache.provider, cache.keyKind, cache.keyHash],
      set: { leaseToken: token, leaseUntil },
    });
  return { kind: 'call', apiKey, token, key, month, connectionId: connection.id };
}
async function applyResult(
  tx: TenantTx,
  memberId: string,
  provider: ProviderId,
  result: EnrichmentResult | null,
  fetchedAt: Date,
): Promise<number> {
  if (!result) return 0;
  await addIdentityFragments(
    tx,
    result.fragments.map((fragment) => ({
      memberId,
      source: result.provenance
        ? `enrichment:mcp:${result.provenance.server}`
        : `enrichment:${provider}`,
      ...(result.provenance ? { enrichment: result.provenance } : {}),
      field: fragment.field,
      value: fragment.value,
      verified: false,
      observedAt: fetchedAt.toISOString(),
      now: fetchedAt,
      actor: { type: 'system' },
    })),
  );
  const employees = result.fragments.find((f) => f.field === 'employees');
  // Only this member's independently derived employer, never a guessed company.
  if (employees && result.organisationDomain)
    await recordOrganisationEnrichment(tx, {
      domain: result.organisationDomain,
      memberId,
      employees: employees.value,
    });
  return result.fragments.length;
}
/** Reserves in a short transaction, calls outside SQL, then stamps provenance atomically. */
export async function enrichMember(
  db: TenantDb,
  workspaceId: string,
  id: string,
  options: { providers?: readonly EnrichmentAdapter[]; manual?: boolean; now?: () => Date } = {},
): Promise<EnrichResult> {
  const { stoppedConnectionIds: _stopped, ...result } = await enrichMemberAttempt(
    db,
    workspaceId,
    id,
    options,
  );
  return result;
}

/** Internal scheduling evidence; never returned through REST, CLI or MCP. */
export async function enrichMemberAttempt(
  db: TenantDb,
  workspaceId: string,
  id: string,
  options: { providers?: readonly EnrichmentAdapter[]; manual?: boolean; now?: () => Date } = {},
): Promise<EnrichResult & { stoppedConnectionIds?: string[] }> {
  const now = options.now ?? (() => new Date());
  let memberId = await db.tenant(workspaceId, (tx) => resolveMemberId(tx, id));
  const configured = options.providers
    ? []
    : await db.tenant(workspaceId, async (tx) => {
        const rows = await tx
          .select({ config: connections.config })
          .from(connections)
          .where(
            and(
              eq(connections.kind, 'enrichment'),
              sql`${connections.config}->>'connector'='enrichment'`,
              sql`${connections.config}->>'provider'='mcp'`,
            ),
          );
        return rows.flatMap(({ config }) => {
          const { provider: _p, ...rest } = storedConnectorSettings(config);
          try {
            return [createMcp(McpConfig.parse(rest))];
          } catch {
            // See `mcpNamespaceOf`: a stored config no adapter can be built
            // from is a provider that cannot run, not a failed enrichment.
            return [];
          }
        });
      });
  const providers = [
    ...(options.providers ?? [...defaultEnrichmentProviders(), ...configured]),
  ].sort((a, b) => a.costRank - b.costRank);
  let last: EnrichResult = { memberId, status: 'off', cached: false, fragments: 0 };
  /** A provider skipped only because its connection is stopped. */
  const stoppedConnectionIds: string[] = [];
  for (const adapter of providers) {
    const reservation = await db.tenant(workspaceId, async (tx) => {
      // Vault fence shared: only excludes erasure and rotation (ADR 0053).
      await lockWorkspace(tx, 'shared');
      await lockGraph(tx, 'exclusive', 'enrichment.prepare');
      memberId = await resolveMemberId(tx, memberId);
      return reserve(tx, memberId, adapter, options.manual ?? false, now());
    });
    if (reservation.kind === 'skip') {
      last = {
        memberId,
        status: reservation.status,
        cached: false,
        fragments: 0,
        ...(reservation.retryAfterSeconds
          ? { retryAfterSeconds: reservation.retryAfterSeconds }
          : {}),
      };
      if (reservation.status === 'erased' || reservation.status === 'busy') return last;
      if (reservation.stoppedConnectionId)
        stoppedConnectionIds.push(reservation.stoppedConnectionId);
      continue;
    }
    let result: EnrichmentResult | null, fetchedAt: Date;
    if (reservation.kind === 'cache') {
      result = reservation.result;
      fetchedAt = reservation.fetchedAt;
    } else {
      let lookupStarted = false;
      try {
        const credential =
          adapter.id === 'mcp'
            ? await enrichmentMcpToken(
                db,
                workspaceId,
                reservation.connectionId,
                undefined,
                false,
                adapter.cacheNamespace,
              )
            : reservation.apiKey;
        lookupStarted = true;
        const raw = await adapter.lookup(reservation.key, credential);
        result = raw === null ? null : EnrichmentResult.parse(raw);
        fetchedAt = now();
      } catch (error) {
        const failure =
          error instanceof EnrichmentError ? error : new EnrichmentError('invalid_response');
        await db.tenant(workspaceId, async (tx) => {
          // Vault fence shared: only excludes erasure and rotation (ADR 0053).
          await lockWorkspace(tx, 'shared');
          const released = await tx
            .update(cache)
            .set({ leaseToken: null, leaseUntil: null })
            .where(
              and(
                cacheWhere(namespace(adapter), reservation.key),
                eq(cache.leaseToken, reservation.token),
              ),
            )
            .returning({ key: cache.keyHash });
          // OAuth failure before lookup sends no tool call. Otherwise only a network failure is refundable; erasure and uncertain crashes retain spend.
          if (
            (!lookupStarted || failure.beforeLookup || failure.kind === 'network') &&
            released.length
          )
            await tx
              .update(usage)
              .set({ calls: sql`greatest(0,${usage.calls}-1)` })
              .where(usageWhere(adapter.id, reservation.month));
          if (failure.kind === 'rate_limit') {
            const retryAt = new Date(now().getTime() + (failure.retryAfterSeconds ?? 60) * 1000);
            await tx
              .update(usage)
              .set({
                nextCallAt: sql`greatest(${usage.nextCallAt}, ${retryAt.toISOString()}::timestamptz)`,
              })
              .where(usageWhere(adapter.id, reservation.month));
          }
        });
        if (failure.kind === 'network') throw failure;
        return { memberId, status: 'failed', provider: adapter.id, cached: false, fragments: 0 };
      }
    }
    const completed = await db.tenant(workspaceId, async (tx) => {
      // Vault fence shared: only excludes erasure and rotation (ADR 0053).
      await lockWorkspace(tx, 'shared');
      await lockGraph(tx, 'exclusive', 'enrichment.commit');
      if (await wasErased(tx, memberId)) return null;
      // A merge during provider I/O moves the lookup evidence to its survivor.
      // Resolve under the graph lock, then recheck both erasure and the reserved
      // key below: a split or trust withdrawal must still discard the answer.
      memberId = await resolveMemberId(tx, memberId);
      if (await wasErased(tx, memberId)) return null;
      const [connection] = await tx
        .select({ status: connections.status })
        .from(connections)
        .where(eq(connections.id, reservation.connectionId))
        .for('share');
      if (
        !options.manual &&
        (!connection ||
          AUTOMATIC_ENRICHMENT_STOPPED_STATUSES.some((status) => status === connection.status))
      ) {
        // The provider call was spent, but a stopped source must not apply or
        // cache its in-flight response. Release only this reservation's lease.
        if (reservation.kind === 'call')
          await tx
            .update(cache)
            .set({ leaseToken: null, leaseUntil: null })
            .where(
              and(
                cacheWhere(namespace(adapter), reservation.key),
                eq(cache.leaseToken, reservation.token),
              ),
            );
        return -2;
      }

      if (adapter.id === 'mcp') {
        const [current] = await tx
          .select({ config: connections.config })
          .from(connections)
          .where(
            and(
              eq(connections.kind, 'enrichment'),
              sql`${connections.config}->>'connector'='enrichment'`,
              sql`${connections.config}->>'provider'='mcp'`,
            ),
          );
        if (!current || mcpNamespaceOf(current.config) !== adapter.cacheNamespace) return -1;
      }
      const keys = await strongKeys(tx, memberId);
      // Asked about an address that a split has since taken away, or an answer
      // somebody else's erasure removed: this person has not been looked up yet.
      if (!keys.some((k) => k.kind === reservation.key.kind && k.value === reservation.key.value))
        return -3;
      if (reservation.kind === 'call') {
        const stored = await tx
          .update(cache)
          .set({ result, fetchedAt, leaseToken: null, leaseUntil: null })
          .where(
            and(
              cacheWhere(namespace(adapter), reservation.key),
              eq(cache.leaseToken, reservation.token),
            ),
          )
          .returning({ key: cache.keyHash });
        if (!stored.length) return -3;
      } else {
        // The cache may have been erased after reservation but before this transaction.
        const [present] = await tx
          .select({ fetchedAt: cache.fetchedAt })
          .from(cache)
          .where(cacheWhere(namespace(adapter), reservation.key));
        if (present?.fetchedAt?.getTime() !== fetchedAt.getTime()) return -3;
      }
      return applyResult(tx, memberId, adapter.id, result, fetchedAt);
    });
    if (completed === -2) {
      stoppedConnectionIds.push(reservation.connectionId);
      last = { memberId, status: 'off', cached: false, fragments: 0 };
      // A provider stopped in flight must not park work another provider in
      // the waterfall can still answer, just as a stop before reserve does not.
      continue;
    }
    if (completed === -1)
      return { memberId, status: 'failed', provider: adapter.id, cached: false, fragments: 0 };
    if (completed === -3)
      return { memberId, status: 'busy', cached: false, fragments: 0, retryAfterSeconds: 1 };
    if (completed === null) return { memberId, status: 'erased', cached: false, fragments: 0 };
    last = {
      memberId,
      status: result ? 'enriched' : 'miss',
      provider: adapter.id,
      cached: reservation.kind === 'cache',
      fragments: completed,
    };
    if (result) return last;
  }
  // A stopped provider is not an answer, and a miss or unsupported key from
  // another provider cannot complete its lookup. Every hit returned above.
  // Keep the remaining intent until activation, irrespective of provider order.
  if (stoppedConnectionIds.length > 0)
    return {
      memberId,
      status: 'busy',
      cached: false,
      fragments: 0,
      retryAfterSeconds: 3600,
      stoppedConnectionIds,
    };
  return last;
}
export async function pendingEnrichment(tx: Tx, now = new Date()) {
  return tx
    .select({ workspaceId: requests.workspaceId, memberId: requests.memberId })
    .from(requests)
    .where(and(eq(requests.pending, true), sql`${requests.nextAttemptAt} <= ${now}`))
    .orderBy(requests.nextAttemptAt)
    .limit(500);
}

/** Upper bound shared by terminal and queued enrichment; cached results use no calls. */
export async function enrichmentProjection(tx: TenantTx, ids: readonly string[]) {
  for (const id of ids) {
    const resolved = await resolveMemberId(tx, id);
    await erasedGuard(tx, [resolved]);
  }
  const usage = await getEnrichmentUsage(tx);
  return {
    members: ids.length,
    projected: usage.providers.map((p) => ({
      provider: p.provider,
      maxCalls: p.hasKey ? Math.min(ids.length, p.remaining) : 0,
    })),
  };
}
export async function requestEnrichment(
  run: <T>(fn: (tx: TenantTx) => Promise<T>) => Promise<T>,
  input: { id?: string | undefined; limit?: number | undefined; dryRun?: boolean | undefined },
) {
  const execute = async (tx: TenantTx) => {
    const ids = input.id
      ? [input.id]
      : await enrichmentCandidates(tx, EnrichBatchInput.parse({ limit: input.limit }).limit);
    const projection = await enrichmentProjection(tx, ids);
    const results = [];
    for (const id of ids) results.push(await queueEnrichment(tx, id));
    return { ...projection, results, dryRun: input.dryRun === true };
  };
  return input.dryRun ? previewTransaction(run, execute) : run(execute);
}
export const EnrichmentRequestResult = EnrichmentProjection.extend({
  results: z.array(EnrichResult),
  dryRun: z.boolean(),
});
