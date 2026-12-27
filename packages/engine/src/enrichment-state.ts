import { createHash } from 'node:crypto';
import { isRoleMailbox } from '@ocmgr/core';
import { anyEstimateDisproved, schema, type TenantTx } from '@ocmgr/db';
import { EnrichmentKey, linkedin, type ProviderId } from '@ocmgr/enrichment-core';
import { McpConfig, mcpCacheNamespace } from '@ocmgr/enrichment-mcp';
import { and, eq, inArray, isNull, notInArray, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { RECORDED_MILESTONE_SQL } from './analytics-contribution.js';
import { chunk } from './chunk.js';
import { storedConnectorSettings } from './connector-config.js';
import { emailTrustIsPlain, readEmailTrust, verifiedSightingSql } from './email-trust.js';
import { erasedGuard, notErasedActivitySql } from './erasedGuard.js';

const {
  observations,
  identities,
  connections,
  enrichmentRequests,
  enrichmentCache,
  workspaceSettings,
} = schema;
export const EnrichmentCaps = z.strictObject({
  pdl: z.number().int().min(0).max(1000000).default(0),
  mcp: z.number().int().min(0).max(1000000).default(0),
  apollo: z.number().int().min(0).max(1000000).default(0),
});
export const CACHE_MS = 90 * 86400000;
export const AUTOMATIC_ENRICHMENT_STOPPED_STATUSES = [
  'paused',
  'disconnected',
  'needs_reauth',
] as const;
export const keyHash = (key: EnrichmentKey) => createHash('sha256').update(key.value).digest('hex');
/**
 * What a stored cache answer may still contribute. A domain key names a
 * company, so only the headcount the provider matched to that very domain may
 * come from it — the rule `mapMcpResult` applies to a fresh lookup. A legacy
 * row may hold a person returned for the domain (a name, an address, a title).
 * The cache shares one row with every member of the organisation, so returning
 * those fields would stamp that stranger onto each of them for ninety days.
 * Nothing a domain row holds is rewritten; it is read through this, and an
 * answer with nothing left is a miss, as it is for a fresh lookup.
 */
export function usableCachedResult<
  R extends { fragments: { field: string }[]; organisationDomain?: string | undefined },
>(kind: string, result: R | null): R | null {
  if (!result || kind !== 'domain') return result;
  const fragments = result.organisationDomain
    ? result.fragments.filter((f) => f.field === 'employees').slice(0, 1)
    : [];
  return fragments.length ? { ...result, fragments } : null;
}
/** The enrichment key one observation contributes, if any: a verified email or a LinkedIn URL. */
function observationKey(row: {
  field: string;
  value: string | null;
  verified: boolean;
}): EnrichmentKey | null {
  if (!row.value) return null;
  const candidate =
    row.field === 'email' || row.field === 'commit_email'
      ? row.verified && !isRoleMailbox(row.value)
        ? { kind: 'email', value: row.value.toLowerCase() }
        : null
      : { kind: 'linkedin', value: linkedin(row.value) };
  const parsed = EnrichmentKey.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}
export async function strongKeys(tx: TenantTx, memberId: string): Promise<EnrichmentKey[]> {
  return (await strongKeysFor(tx, [memberId])).get(memberId) ?? [];
}
async function strongKeysFor(tx: TenantTx, memberIds: readonly string[]) {
  const byMember = new Map<string, EnrichmentKey[]>(memberIds.map((id) => [id, []]));
  const trust = await readEmailTrust(tx);
  const boundedKeys = await anyEstimateDisproved(tx, [
    { select: sql`select id from ${identities}`, label: 'enrichment_identities' },
    { select: sql`select id from ${observations}`, label: 'enrichment_observations' },
  ]);
  // Correlate workspace to the outer row as well as the id. A constant
  // workspace can leave a stale planner scanning its whole range per member.
  const rows = boundedKeys
    ? (
        await tx.execute<{
          memberId: string;
          field: string;
          value: string | null;
          verified: boolean;
        }>(sql`
      select i.member_id as "memberId", o.field, o.value_norm as value,
        ${emailTrustIsPlain(trust) ? sql`o.verified` : verifiedSightingSql(trust, sql`o`, sql`i.connection_id`, sql`o.verified`)} as verified
      from identities i cross join lateral (
        select o.* from observations o
        where o.workspace_id=i.workspace_id and o.identity_id=i.id
          and o.redacted_at is null and o.field in ('email','commit_email','url','profile_url')
        offset 0
      ) o
      where i.member_id = any(${sql.param(memberIds)}::uuid[]) order by o.observed_at
    `)
      ).rows
    : await tx
        .select({
          memberId: identities.memberId,
          field: observations.field,
          value: observations.valueNorm,
          // As the matcher reads it: a sighting from a connection
          // that has since withdrawn its trust is not a verified address.
          verified: emailTrustIsPlain(trust)
            ? observations.verified
            : sql<boolean>`${verifiedSightingSql(trust, sql`${observations}`, sql`${identities.connectionId}`, sql`${observations.verified}`)}`,
        })
        .from(observations)
        .innerJoin(identities, eq(identities.id, observations.identityId))
        .where(
          and(
            inArray(identities.memberId, [...memberIds]),
            isNull(observations.redactedAt),
            inArray(observations.field, ['email', 'commit_email', 'url', 'profile_url']),
          ),
        )
        .orderBy(observations.observedAt);
  for (const row of rows) {
    const keys = byMember.get(row.memberId);
    if (!keys) continue;
    const key = observationKey(row);
    if (key && !keys.some((k) => k.kind === key.kind && k.value === key.value)) keys.push(key);
  }
  const boundedDomains = await anyEstimateDisproved(tx, [
    { select: sql`select id from ${schema.organisations}`, label: 'enrichment_organisations' },
    {
      select: sql`select member_id from ${schema.organisationMembers}`,
      label: 'enrichment_organisation_members',
    },
  ]);
  const domains = boundedDomains
    ? (
        await tx.execute<{ memberId: string; domain: string | null }>(sql`
      select om.member_id as "memberId", o.domain from organisation_members om
      cross join lateral (select domain from organisations o
        where o.workspace_id=om.workspace_id and o.id=om.organisation_id offset 0) o
      where om.member_id=any(${sql.param(memberIds)}::uuid[]) and not om.erasure_pending
    `)
      ).rows
    : await tx
        .select({
          memberId: schema.organisationMembers.memberId,
          domain: schema.organisations.domain,
        })
        .from(schema.organisations)
        .innerJoin(
          schema.organisationMembers,
          eq(schema.organisationMembers.organisationId, schema.organisations.id),
        )
        .where(
          and(
            inArray(schema.organisationMembers.memberId, [...memberIds]),
            eq(schema.organisationMembers.erasurePending, false),
          ),
        );
  for (const { memberId, domain } of domains) {
    const keys = byMember.get(memberId);
    if (!keys) continue;
    const parsed = EnrichmentKey.safeParse({ kind: 'domain', value: domain });
    if (parsed.success && !keys.some((k) => k.kind === 'domain' && k.value === parsed.data.value))
      keys.push(parsed.data);
  }
  const priority = { email: 0, linkedin: 1, domain: 2 };
  for (const keys of byMember.values())
    keys.sort((a, b) => priority[a.kind] - priority[b.kind] || a.value.localeCompare(b.value));
  return byMember;
}
export async function wasErased(tx: TenantTx, memberId: string): Promise<boolean> {
  return (await erasedGuard(tx, [memberId], 'drop')).has(memberId);
}

export async function enrichmentCaps(tx: TenantTx) {
  const [row] = await tx
    .select({ caps: workspaceSettings.enrichmentCaps })
    .from(workspaceSettings)
    .limit(1);
  return EnrichmentCaps.parse(row?.caps ?? {});
}
/** Keep the bounded activity probe only for a witnessed stale relation (ADR 0039). */
async function enrichmentActivityJoin(tx: TenantTx, now: Date) {
  const bounded = await anyEstimateDisproved(tx, [
    { select: sql`select id from ${identities}`, label: 'enrichment_identities' },
    { select: sql`select id from ${schema.activityEvents}`, label: 'enrichment_activity' },
  ]);
  return bounded
    ? sql`cross join lateral (
        select a.id, a.identity_id, a.occurred_at from activity_events a
        where a.workspace_id=i.workspace_id and a.identity_id=i.id and a.type not in ${RECORDED_MILESTONE_SQL}
          and a.occurred_at >= ${new Date(now.getTime() - CACHE_MS).toISOString()}::timestamptz
          and a.occurred_at <= ${now.toISOString()}::timestamptz offset 0
      ) a`
    : sql`join activity_events a on a.identity_id = i.id and a.type not in ${RECORDED_MILESTONE_SQL}`;
}
export async function hasEnrichmentActivity(tx: TenantTx, memberId: string, now: Date) {
  const activityErasure = await notErasedActivitySql(tx);
  const activityJoin = await enrichmentActivityJoin(tx, now);
  const rows = (
    await tx.execute<{ id: string }>(sql`
    select a.id from identities i ${activityJoin}
    where i.member_id=${memberId}::uuid and ${activityErasure ?? sql`true`}
      and a.occurred_at >= ${new Date(now.getTime() - CACHE_MS).toISOString()}::timestamptz
      and a.occurred_at <= ${now.toISOString()}::timestamptz limit 3
  `)
  ).rows;
  return rows.length >= 3;
}
/** Called in the profile transaction. A recovery sweep sends committed intents. */
export async function requestEligibleEnrichment(
  tx: TenantTx,
  memberIds: readonly string[],
  now = new Date(),
) {
  const caps = await enrichmentCaps(tx);
  const providers = (Object.keys(caps) as ProviderId[]).filter((p) => caps[p] > 0);
  if (!providers.length) return;
  const configured = await tx
    .select({
      id: connections.id,
      config: connections.config,
      provider: sql<string>`${connections.config}->>'provider'`,
    })
    .from(connections)
    .where(
      and(
        eq(connections.kind, 'enrichment'),
        notInArray(connections.status, [...AUTOMATIC_ENRICHMENT_STOPPED_STATUSES]),
        sql`${connections.config}->>'connector'='enrichment'`,
        sql`(${connections.credentialsEnc} is not null
          or (${connections.config}->>'provider' = 'mcp' and ${connections.config}->>'auth' = 'none'))`,
        inArray(sql<string>`${connections.config}->>'provider'`, providers),
      ),
    );
  if (!configured.length) return;
  const waterfall = providers
    .flatMap<{ id: ProviderId; namespace: string; kinds: string[]; costRank: number }>((id) => {
      const row = configured.find((c) => c.provider === id);
      if (!row) return [];
      if (id !== 'mcp')
        return [
          {
            id,
            namespace: id as string,
            kinds: ['email', 'linkedin'] as string[],
            costRank: id === 'pdl' ? 10 : 20,
          },
        ];
      const { provider: _p, ...raw } = storedConnectorSettings(row.config);
      const parsed = McpConfig.safeParse(raw);
      if (!parsed.success) return [];
      const config = parsed.data;
      return [
        {
          id,
          namespace: mcpCacheNamespace(config),
          kinds: config.keyKinds,
          costRank: config.costRank,
        },
      ];
    })
    .sort((a, b) => a.costRank - b.costRank);
  const usage = new Map(
    (
      await tx
        .select({ provider: schema.enrichmentUsage.provider, calls: schema.enrichmentUsage.calls })
        .from(schema.enrichmentUsage)
        .where(
          and(
            inArray(schema.enrichmentUsage.provider, providers),
            eq(schema.enrichmentUsage.month, now.toISOString().slice(0, 7)),
          ),
        )
    ).map((r) => [r.provider, r.calls]),
  );
  const activityErasure = await notErasedActivitySql(tx);
  const activityJoin = await enrichmentActivityJoin(tx, now);
  for (const slice of chunk([...new Set(memberIds)])) {
    const eligible = (
      await tx.execute<{ member_id: string }>(sql`
      select wanted.member_id from unnest(${sql.param(slice)}::uuid[]) as wanted(member_id)
      cross join lateral (
        select count(*) as n from (
          select 1 from identities i ${activityJoin}
          where i.member_id = wanted.member_id
            and ${activityErasure ?? sql`true`}
            and a.occurred_at >= ${new Date(now.getTime() - CACHE_MS).toISOString()}::timestamptz
            and a.occurred_at <= ${now.toISOString()}::timestamptz
          limit 3
        ) recent
      ) activity
      where activity.n = 3 and not exists (
        select 1 from audit_events e where e.action = 'member.redacted'
          and e.subjects->>'memberId' = wanted.member_id::text
      )
    `)
    ).rows.map((r) => r.member_id);
    if (!eligible.length) continue;
    const keys = await strongKeysFor(tx, eligible);
    const cachedByProvider = new Map<string, Map<string, typeof enrichmentCache.$inferSelect>>();
    for (const provider of waterfall) {
      const hashes = [
        ...new Set(
          eligible.flatMap((id) => {
            const key = keys.get(id)?.find((k) => provider.kinds.includes(k.kind));
            return key ? [keyHash(key)] : [];
          }),
        ),
      ];
      if (!hashes.length) continue;
      const cached = await tx
        .select()
        .from(enrichmentCache)
        .where(
          and(
            eq(enrichmentCache.provider, provider.namespace),
            inArray(enrichmentCache.keyHash, hashes),
          ),
        );
      cachedByProvider.set(
        provider.namespace,
        new Map(cached.map((r) => [`${r.keyKind}:${r.keyHash}`, r])),
      );
    }
    const wanted: { memberId: string; nextAttemptAt: Date }[] = [];
    for (const memberId of eligible) {
      let needsLookup = false;
      for (const provider of waterfall) {
        const key = keys.get(memberId)?.find((k) => provider.kinds.includes(k.kind));
        if (!key) continue;
        const cached = cachedByProvider.get(provider.namespace)?.get(`${key.kind}:${keyHash(key)}`);
        if (cached?.fetchedAt && cached.fetchedAt.getTime() > now.getTime() - CACHE_MS) {
          if (usableCachedResult(key.kind, cached.result)) {
            needsLookup = false;
            break;
          }
          continue;
        }
        if ((usage.get(provider.id) ?? 0) < caps[provider.id]) {
          needsLookup = true;
          break;
        }
      }
      if (needsLookup) wanted.push({ memberId, nextAttemptAt: now });
    }
    if (wanted.length)
      await tx
        .insert(enrichmentRequests)
        .values(wanted)
        .onConflictDoUpdate({
          target: [enrichmentRequests.workspaceId, enrichmentRequests.memberId],
          set: { pending: true, nextAttemptAt: now, failures: 0, manual: false },
          setWhere: sql`${enrichmentRequests.pending}=false and (${enrichmentRequests.checkedAt} < ${new Date(now.getTime() - CACHE_MS)} or ${enrichmentRequests.lastStatus} in ('off','ineligible'))`,
        });
  }
}
/** Run before observation values disappear, under the same workspace lock as lookups. */
export async function eraseEnrichment(tx: TenantTx, memberId: string) {
  const keys = await strongKeys(tx, memberId);
  await eraseCachedKeys(tx, keys);
  await tx.delete(enrichmentRequests).where(eq(enrichmentRequests.memberId, memberId));
}

/** Every provider's answer to these exact keys, still inside the caller's erasure fence. */
async function eraseCachedKeys(tx: TenantTx, keys: readonly EnrichmentKey[]) {
  for (const slice of chunk(keys)) {
    const hashes = new Map<string, string[]>();
    for (const key of slice) {
      const values = hashes.get(key.kind) ?? [];
      values.push(keyHash(key));
      hashes.set(key.kind, values);
    }
    // Keep kind/hash pairs together. Separate IN lists would also erase a
    // different kind sharing a hash. Scalar arrays avoid a stale-statistics
    // join that scans the tenant cache once per key.
    await tx
      .delete(enrichmentCache)
      .where(
        or(
          ...[...hashes].map(([kind, values]) =>
            and(
              eq(enrichmentCache.keyKind, kind),
              sql`${enrichmentCache.keyHash} = any(${sql.param(values)}::text[])`,
            ),
          ),
        ),
      );
  }
}
/**
 * The cached answers looked up by these accounts' own addresses (a verified
 * email, a LinkedIn URL), for an erased person's account that sits on a live
 * member: that member's request stays, since it lives on, but a
 * provider's answer about this person's address is a copy of them. Run before
 * the observation values disappear, as `eraseEnrichment` is.
 */
export async function eraseEnrichmentKeysOf(tx: TenantTx, identityIds: readonly string[]) {
  const keys = new Map<string, EnrichmentKey>();
  for (const slice of chunk([...identityIds])) {
    const rows = await tx
      .select({
        field: observations.field,
        value: observations.valueNorm,
        verified: observations.verified,
      })
      .from(observations)
      .where(
        and(
          inArray(observations.identityId, slice),
          isNull(observations.redactedAt),
          inArray(observations.field, ['email', 'commit_email', 'url', 'profile_url']),
        ),
      );
    // The stored flag, deliberately not the current trust: this
    // finds cached answers to erase, and an address looked up while its source
    // was still trusted left an answer behind that is a copy of this person.
    for (const row of rows) {
      const key = observationKey(row);
      if (key) keys.set(`${key.kind}:${key.value}`, key);
    }
  }
  await eraseCachedKeys(tx, [...keys.values()]);
}
