/** Load identities with their observations as `@ocmgr/core` `Identity` values. */
import {
  type EmailTrustPolicy,
  effectiveEmailVerification,
  emailTrustPolicy,
  type Identity,
  type Observation,
} from '@ocmgr/core';
import { inSet, schema, type TenantTx } from '@ocmgr/db';
import { and, asc, getTableColumns, isNotNull, sql } from 'drizzle-orm';
import { chunk } from './chunk.js';
import { legacyGithubCommitObservations } from './github-commit-profile.js';
import { connectionReadsPerRegistration } from './match-registration.js';

const { connections, identities, observations } = schema;

export type IdentityScope = readonly string[] | 'all';

/**
 * The **population** a connection reads, when it is something other than the
 * connection itself (ADR 0006 amendment). `null` means "this connection is
 * its own population", which is the ordinary case.
 *
 * A population is the set of accounts one person usually holds one of — one
 * Slack workspace, one forum, one org — and it is what the same-source penalty
 * and the shared-mailbox cap are both counted over. Two connections are one
 * population when they name the same place, and the only place a connection can
 * name is a Slack team: the `slack` Web API connector takes `teamId` from
 * `verify`, and `slack-export` reads the same id out of the archive's
 * `users.json`. The pair AGENTS.md tells you to run together is then one
 * workspace read twice rather than two workspaces.
 *
 * Keyed by the connection's source kind as well as the id, because `teamId` is
 * a name in Slack's namespace and another source's identifier could collide
 * with it. Nothing else fills it in: a connector emits fragments and knows its
 * connection, and *which connections are one population* is a fact about how
 * this workspace was configured, which only the engine can see.
 */
export function populationKeyForConnection(row: {
  kind: string;
  config: Record<string, unknown> | null;
}): string | null {
  const teamId = row.config?.teamId;
  if (typeof teamId !== 'string' || teamId.trim() === '') return null;
  return `${row.kind}:${teamId.trim()}`;
}

/** `connection id → populationKey`, for the connections that name one. */
export async function populationKeys(tx: TenantTx): Promise<Map<string, string>> {
  return (await connectionReadings(tx)).populations;
}

/** What the loader reads off each connection's configuration, in one query. */
export async function connectionReadings(tx: TenantTx): Promise<{
  populations: Map<string, string>;
  emailTrust: Map<string, EmailTrustPolicy>;
  /** Connections whose reviewed mapping reads per-registration ids. */
  perRegistration: Set<string>;
}> {
  const rows = await tx
    .select({ id: connections.id, kind: connections.kind, config: connections.config })
    .from(connections);
  const populations = new Map<string, string>();
  const emailTrust = new Map<string, EmailTrustPolicy>();
  const perRegistration = new Set<string>();
  for (const r of rows) {
    const key = populationKeyForConnection(r);
    if (key !== null) populations.set(r.id, key);
    emailTrust.set(r.id, emailTrustPolicy(r.kind, r.config));
    if (connectionReadsPerRegistration(r.config)) perRegistration.add(r.id);
  }
  return { populations, emailTrust, perRegistration };
}

/** Identities (by id, or every one in the workspace) with non-redacted observations. */
export async function loadIdentities(tx: TenantTx, scope: IdentityScope): Promise<Identity[]> {
  // Sequentially, not `Promise.all`: a transaction is one pooled connection and
  // `pg` cannot run two queries on it at once. The chunks are round-trips
  // against the same connection either way, so nothing is lost.
  let rows: (typeof identities.$inferSelect)[];
  if (scope === 'all') {
    rows = await tx.select().from(identities);
  } else {
    rows = [];
    for (const ids of chunk([...new Set(scope)])) {
      rows.push(
        ...(await tx
          .select()
          .from(identities)
          .where(inSet(identities.id, ids, 'uuid'))),
      );
    }
  }
  // A workspace has a handful of connections; the join would cost more than the
  // round trip, and every caller of this function scores or profiles what it
  // gets back, so the population belongs on the identity rather than beside it.
  const { populations, emailTrust, perRegistration } = await connectionReadings(tx);
  const byId = new Map<string, Identity>();
  // Each row's `created_at`, the newest-sighting rule's tie-break.
  const sightingOrder = new Map<string, readonly [string, string]>();
  for (const r of rows) {
    const population = populations.get(r.connectionId);
    byId.set(r.id, {
      id: r.id,
      connectionId: r.connectionId,
      ...(population !== undefined ? { populationKey: population } : {}),
      ...(perRegistration.has(r.connectionId) ? { perRegistrationIds: true } : {}),
      sourceKind: r.sourceKind,
      externalId: r.externalId,
      memberId: r.memberId,
      ...(r.firstSeen !== null ? { firstSeen: r.firstSeen.toISOString() } : {}),
      ...(r.lastSeen !== null ? { lastSeen: r.lastSeen.toISOString() } : {}),
      observations: [],
    });
  }
  for (const slice of chunk([...byId.keys()])) {
    const obs = await tx
      .select({
        ...getTableColumns(observations),
        // To the microsecond, as text: the order `verifiedSightingSql`
        // compares in, which a `Date` cannot carry.
        observedUs: sql<string>`to_char(${observations.observedAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US')`,
        createdUs: sql<string>`to_char(${observations.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US')`,
      })
      .from(observations)
      .where(and(inSet(observations.identityId, slice, 'uuid'), isNotNull(observations.value)))
      .orderBy(asc(observations.observedAt), asc(observations.createdAt));
    for (const o of obs) {
      const identity = byId.get(o.identityId);
      if (identity === undefined || o.value === null) continue;
      const observation: Observation = {
        id: o.id,
        identityId: o.identityId,
        field: o.field,
        value: o.value,
        valueNorm: o.valueNorm ?? '',
        verified: o.verified,
        observedAt: o.observedUs.endsWith('000') ? o.observedAt.toISOString() : `${o.observedUs}Z`,
        ingestRunId: o.ingestRunId,
      };
      identity.observations.push(observation);
      sightingOrder.set(o.id, [o.observedUs, o.createdUs]);
    }
  }
  // A stored `verified: true` counts only while the connection that recorded
  // it would still say so. The rows are never rewritten.
  // `verifiedSightingSql` is the same rule in SQL.
  for (const identity of byId.values()) {
    const policy = emailTrust.get(identity.connectionId) ?? { trusted: true, newestDecides: false };
    if (policy.trusted && !policy.newestDecides) continue;
    const effective = effectiveEmailVerification(
      identity.observations.map((o) => {
        const order = sightingOrder.get(o.id ?? '');
        return order === undefined ? o : { ...o, order };
      }),
      policy,
    );
    identity.observations.forEach((o, i) => {
      o.verified = effective[i] as boolean;
    });
  }
  return [...byId.values()];
}

/** The stored observations remain available to the matcher and history reads. */
export async function loadProfileIdentities(
  tx: TenantTx,
  scope: IdentityScope,
): Promise<Identity[]> {
  return profileIdentities(tx, await loadIdentities(tx, scope));
}

/** Project an already-loaded matcher snapshot for profile display. */
export async function profileIdentities(tx: TenantTx, accounts: Identity[]): Promise<Identity[]> {
  const github = accounts.filter(
    (i) =>
      i.sourceKind === 'github' &&
      /^(?:\d+$|login:)/.test(i.externalId) &&
      i.observations.some((o) => o.field === 'xref' && /^github(-login)?:/i.test(o.value)),
  );
  const legacy = await legacyGithubCommitObservations(
    tx,
    github.map((i) => i.id),
  );
  if (legacy.length) {
    const hidden = new Set(legacy.map((row) => row.observation_id));
    const candidates = new Set(github);
    return accounts.map((i) =>
      candidates.has(i)
        ? { ...i, observations: i.observations.filter((o) => !o.id || !hidden.has(o.id)) }
        : i,
    );
  }
  return accounts;
}
