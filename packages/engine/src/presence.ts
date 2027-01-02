import { GenericConfig, genericMapping } from '@ocmgr/connector-generic';
import {
  type Actor,
  CalendarDay,
  compareInstants,
  ImportedPresenceSignal,
  maskEmailsIn,
  microsecondBound,
  PresenceSignal,
} from '@ocmgr/core';
import {
  anyEstimateDisproved,
  requireGraphFence,
  schema,
  type TenantTx,
  withPlanRecovery,
} from '@ocmgr/db';
import { lockWorkspace } from '@ocmgr/vault';
import { and, eq, inArray, type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';
import { NON_CONTRIBUTION_SQL } from './analytics-contribution.js';
import { storedConnectorSettings } from './connector-config.js';
import { erasedGuard, erasedSourceIdentities, notErasedActivitySql } from './erasedGuard.js';
import { PresenceError } from './errors.js';
import { IdentityMembershipChanged, lockIdentityMembers } from './ingest-member-locks.js';
import { displayInstant } from './instant.js';
import { needsBoundedMemberLookup } from './member-plan-estimate.js';
import { resolveMemberId } from './member-resolution.js';
import { evaluateSegmentsFor } from './segment-membership.js';
import {
  getWorkspaceSettings,
  isOutsideCommunitySetSql,
  isOutsideCommunitySql,
  nonPersonMemberIdsSql,
} from './team-state.js';

const host = z
  .string()
  .trim()
  .toLowerCase()
  .min(1)
  .max(253)
  .regex(/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/);
export const ConfigurePresenceInput = z.strictObject({
  connectionId: z.uuid().describe('UUID of the configured source connection.'),
  enabled: z.boolean().describe('Enable collection, or pause it while retaining observations.'),
  host: host
    .optional()
    .describe('Exact community hostname required for PostHog, without a scheme or path.'),
});
export const PresenceSourceOutput = z.strictObject({
  connectionId: z.uuid().describe('UUID of the configured source connection.'),
  enabled: z.boolean(),
  mode: z.enum(['discourse', 'posthog', 'circle', 'push']),
  host: z.string().nullable(),
  lastSuccessAt: z.iso.datetime().nullable(),
  lastError: z.string().nullable(),
  coverage: z.literal('Observed days only; missing observations do not establish absence.'),
});
export const PushPresenceInput = z.strictObject({
  connectionId: z.uuid(),
  records: z
    .array(PresenceSignal)
    .max(1000)
    .describe(
      'Observed visits keyed by existing source account externalId; unknown accounts are not created.',
    ),
});
export const PushPresenceOutput = z.strictObject({
  received: z.number(),
  /** Distinct account/day/basis rows inserted or extended by this request. */
  changed: z.number(),
  unknown: z.number(),
  erased: z.number(),
  unknownIds: z
    .array(z.string())
    .max(20)
    .optional()
    .describe('Up to 20 externalId values, as pushed, that matched no account on this source.'),
  hint: z
    .string()
    .optional()
    .describe('What to change when some records matched no account on this source.'),
});
export const PresenceWindowInput = z.strictObject({
  connectionId: z.uuid().optional().describe('Limit visits to this source connection UUID.'),
  from: CalendarDay.optional().describe('First UTC day, inclusive (YYYY-MM-DD).'),
  to: CalendarDay.optional().describe('Last UTC day, inclusive (YYYY-MM-DD).'),
  includeTeam: z.boolean().default(false).describe('Include your own staff in visitor counts.'),
});
export const ListPresenceInput = z
  .strictObject({
    ...PresenceWindowInput.shape,
    memberId: z.uuid().optional().describe('Limit visits to this member UUID.'),
    quiet: z
      .boolean()
      .default(false)
      .describe('Only visitors with no recorded contributions in this community and period.'),
    minDays: z
      .number()
      .int()
      .min(1)
      .max(366)
      .default(1)
      .describe('Minimum observed visit days in the window.'),
    limit: z.number().int().min(1).max(100).default(25).describe('Maximum rows per page.'),
    cursor: z
      .string()
      .max(512)
      .optional()
      .describe('Opaque nextCursor from the previous page; retain the same filters.'),
    by: z
      .enum(['day', 'person'])
      .default('day')
      .describe(
        'Day rows, or complete member/community strips in people. Person cursors page whole strips.',
      ),
    sort: z
      .enum(['last_seen', 'days', 'contributions'])
      .default('last_seen')
      .describe(
        'Descending person order; connection and member IDs break ties. Day mode retains newest-day order.',
      ),
  })
  .superRefine((v, c) => {
    if (
      v.from &&
      v.to &&
      v.from > v.to &&
      CalendarDay.safeParse(v.from).success &&
      CalendarDay.safeParse(v.to).success
    )
      c.addIssue({ code: 'custom', message: 'from must precede to' });
  });
export const PresencePerson = z.strictObject({
  memberId: z.uuid(),
  connectionId: z.uuid(),
  name: z.string().nullable(),
  daysVisited: z.number().int(),
  contributions: z.number().int(),
  lastDay: z.iso.date(),
  days: z.array(z.iso.date()),
});
export const ListPresenceOutput = z.strictObject({
  from: z.iso.date(),
  to: z.iso.date(),
  sources: z.array(PresenceSourceOutput),
  people: z.array(PresencePerson).optional(),
  days: z.array(
    z.strictObject({
      day: z.iso.date(),
      connectionId: z.uuid(),
      memberId: z.uuid(),
      name: z.string().nullable(),
      firstAt: z.iso.datetime().nullable(),
      lastAt: z.iso.datetime().nullable(),
      bases: z.array(z.string()),
      daysVisited: z.number(),
      contributions: z.number(),
    }),
  ),
  /**
   * How many distinct people were present on each UTC day of the window, over
   * everything the filters select rather than over the page — the page is 25
   * rows of up to 366 days, so a chart drawn from it would be a chart of the
   * most recent few days and would change shape as somebody paged.
   *
   * Days with nobody on them are absent rather than zero: this is observed
   * presence, and a day with no observation is unknown, not empty (ADR 0030).
   * Whoever draws it decides what to do with a gap; the record does not invent
   * a zero to fill one.
   *
   * **First page only.** It is the same aggregate over the same window on every
   * page, so recomputing it for later pages would scan the whole window again
   * to produce bytes the caller already has — the web UI reads
   * `pages[0].perDay`. Absent when `cursor` is passed; ask without one to get it.
   */
  perDay: z.array(z.strictObject({ day: z.iso.date(), members: z.number() })).optional(),
  nextCursor: z.string().optional(),
});
const sourceView = (s: typeof schema.presenceSources.$inferSelect) =>
  PresenceSourceOutput.parse({
    connectionId: s.connectionId,
    enabled: s.enabled,
    mode: s.mode,
    host: s.host,
    lastSuccessAt: s.lastSuccessAt?.toISOString() ?? null,
    lastError: s.lastError,
    coverage: 'Observed days only; missing observations do not establish absence.',
  });
export async function configurePresence(
  tx: TenantTx,
  raw: z.input<typeof ConfigurePresenceInput>,
  actor: Actor = { type: 'system' },
) {
  const input = ConfigurePresenceInput.parse(raw);
  // Serialize source configuration with polls and connection writers without
  // blocking connection FK readers; neither this path nor a poll changes its key.
  const [connection] = await tx
    .select({ kind: schema.connections.kind, config: schema.connections.config })
    .from(schema.connections)
    .where(eq(schema.connections.id, input.connectionId))
    .for('no key update');
  if (!connection) throw new PresenceError('NOT_FOUND', 'Connection not found.');
  const [previous] = await tx
    .select()
    .from(schema.presenceSources)
    .where(eq(schema.presenceSources.connectionId, input.connectionId));
  const mode =
    connection.kind === 'circle'
      ? 'circle'
      : connection.kind === 'discourse'
        ? 'discourse'
        : connection.config.connector === 'piece:posthog'
          ? 'posthog'
          : 'push';
  const forumUrl = String(connection.config.baseUrl ?? '');
  if (mode === 'discourse' && !URL.canParse(forumUrl))
    throw new PresenceError('USAGE', 'Set this source’s baseUrl to its forum address first.');
  const communityHost =
    mode === 'discourse' ? new URL(forumUrl).hostname : (input.host ?? previous?.host ?? null);
  if (mode === 'posthog' && !communityHost)
    throw new PresenceError('USAGE', 'Set the exact community hostname for PostHog presence.');
  // Older Circle connections could opt into the generic push lane. Promotion
  // changes collection, not the pinned community or the retained observations.
  const circleUpgrade = mode === 'circle' && previous?.mode === 'push';
  if (previous && (previous.host !== communityHost || (previous.mode !== mode && !circleUpgrade)))
    throw new PresenceError(
      'CONFLICT',
      'Community and presence mode are fixed for this connection; create another connection for a different community.',
    );
  const values = {
    enabled: input.enabled,
    mode,
    host: communityHost,
    cursor: null,
    nextPollAt: mode === 'discourse' && input.enabled ? new Date() : null,
    // Switching collection off or on starts its failure history again.
    failingSince: null,
  };
  const [saved] = await tx
    .insert(schema.presenceSources)
    .values({ connectionId: input.connectionId, ...values })
    .onConflictDoUpdate({
      target: schema.presenceSources.connectionId,
      set: { ...values, revision: sql`presence_sources.revision + 1` },
    })
    .returning();
  if (mode !== 'push')
    await tx
      .update(schema.connections)
      .set({
        config: {
          ...connection.config,
          presenceEnabled: input.enabled,
          ...(mode === 'posthog' ? { presenceHost: communityHost } : {}),
        },
      })
      .where(eq(schema.connections.id, input.connectionId));
  await tx.insert(schema.auditEvents).values({
    action: 'presence.configured',
    actorType: actor.type,
    actorId: actor.id ?? null,
    subjects: { connectionId: input.connectionId },
    after: { enabled: input.enabled, mode, host: communityHost },
  });
  if (!saved) throw new Error('Presence source insert returned no row');
  return sourceView(saved);
}

// Keep the observed UTC day even when a finer fraction would round into tomorrow.
function visitTimestamp(at: string | null) {
  return at === null ? null : sql`${microsecondBound(at, 'floor')}::timestamptz`;
}

/** Known account IDs only. No observations, account creation, routing or enrichment. */
export async function recordPresence(
  tx: TenantTx,
  connectionId: string,
  records: readonly z.infer<typeof ImportedPresenceSignal>[],
  options: {
    required?: boolean;
    lockedMembers?: ReadonlySet<string>;
    historical?: boolean;
    /** A report's date-only `last_seen` (`ImportedPresenceSignal`); never a push. */
    dateOnlySnapshots?: boolean;
    /**
     * The caller reports unknown ids itself, in words, so they are not the
     * source's error. A Slack member analytics export routinely
     * names guests, deactivated accounts and bots the connection never held;
     * left as `last_error`, these IDs would keep the Presence screen showing
     * an error until an import names only known accounts.
     */
    unknownReported?: boolean;
    /** Collects the unknown ids as the caller sent them, for its own report. */
    unknownIds?: string[];
  } = {},
) {
  const parsed = z
      .array(options.dateOnlySnapshots ? ImportedPresenceSignal : PresenceSignal)
      .max(10000)
      .parse(records),
    now = new Date(),
    cutoff = now.toISOString();
  if (
    parsed.some(
      (r) =>
        r.day > cutoff.slice(0, 10) ||
        (r.lastAt && compareInstants(r.lastAt, cutoff) > 0) ||
        (r.firstAt && compareInstants(r.firstAt, cutoff) > 0),
    )
  )
    throw new PresenceError('USAGE', 'Presence must not be in the future.');
  // Vault fence shared: only excludes erasure and rotation (ADR 0053).
  await lockWorkspace(tx, 'shared'); // same fence as erasure
  await requireGraphFence(tx, 'presence.record'); // before presence rows and the eventual segment hook
  const memberOfIdentity = await lockIdentityMembers(
    tx,
    await presenceIdentityIds(tx, connectionId, parsed),
    undefined,
    options,
  );
  const [source] = await tx
    .select()
    .from(schema.presenceSources)
    .where(eq(schema.presenceSources.connectionId, connectionId));
  if (!source?.enabled) {
    if (options.required)
      throw new PresenceError('USAGE', 'Enable presence for this connection first.');
    return { received: parsed.length, changed: 0, unknown: parsed.length, erased: 0 };
  }
  const [connection] = await tx
    .select()
    .from(schema.connections)
    .where(eq(schema.connections.id, connectionId));
  if (
    (source.mode === 'discourse' &&
      new URL(String(connection?.config.baseUrl)).hostname !== source.host) ||
    (source.mode === 'posthog' && connection?.config.presenceHost !== source.host)
  )
    throw new PresenceError(
      'CONFLICT',
      'Presence community changed. Restore the source configuration or create another connection.',
    );
  if (!connection) throw new PresenceError('NOT_FOUND', 'Presence connection no longer exists.');
  const totals = { received: parsed.length, changed: 0, unknown: 0, erased: 0 };
  const affected = new Set<string>();
  // An interval inserted in one batch can be extended in another.
  const changedIds = new Set<string>();
  const prefixes = genericIdPrefixes(connection);
  for (let offset = 0; offset < parsed.length; offset += 500) {
    const pushed = parsed.slice(offset, offset + 500);
    const resolved = await resolveGenericIds(tx, connectionId, prefixes, pushed);
    const batch = resolved.size
      ? pushed.map((r) => ({ ...r, externalId: resolved.get(r.externalId) ?? r.externalId }))
      : pushed;
    const identities = await tx
      .select()
      .from(schema.identities)
      .where(
        and(
          eq(schema.identities.connectionId, connectionId),
          inArray(schema.identities.externalId, [...new Set(batch.map((r) => r.externalId))]),
        ),
      );
    const known = new Map(
      identities.map((identity) => {
        const memberId = memberOfIdentity.get(identity.id);
        if (memberId === undefined) throw new IdentityMembershipChanged();
        return [identity.externalId, { ...identity, memberId }];
      }),
    );
    const erased = await erasedGuard(
      tx,
      identities.map((i) => i.memberId),
      'drop',
    );
    const sourceErased = await erasedSourceIdentities(
      tx,
      connectionId,
      batch.map((r) => r.externalId),
    );
    // Fold repeated rows in memory, bounded by the page; avoid PostgreSQL duplicate conflict targets.
    const folded = new Map<
      string,
      {
        identityId: string;
        day: string;
        basis: string;
        firstAt: string | null;
        lastAt: string | null;
      }
    >();
    for (const r of batch) {
      const identity = known.get(r.externalId);
      if (sourceErased.has(r.externalId) || (identity && erased.has(identity.memberId))) {
        totals.erased++;
        continue;
      }
      if (!identity) {
        totals.unknown++;
        options.unknownIds?.push(r.externalId);
        continue;
      }
      affected.add(identity.memberId);
      const key = `${identity.id}:${r.day}:${r.basis}`;
      const row = folded.get(key) ?? {
        identityId: identity.id,
        day: r.day,
        basis: r.basis,
        firstAt: null,
        lastAt: null,
      };
      if (r.firstAt && (!row.firstAt || compareInstants(r.firstAt, row.firstAt) < 0))
        row.firstAt = r.firstAt;
      if (r.lastAt && (!row.lastAt || compareInstants(r.lastAt, row.lastAt) > 0))
        row.lastAt = r.lastAt;
      folded.set(key, row);
    }
    if (!folded.size) continue;
    const rows = await tx
      .insert(schema.presenceDays)
      .values(
        [...folded.values()].map((r) => ({
          ...r,
          connectionId,
          firstAt: visitTimestamp(r.firstAt),
          lastAt: visitTimestamp(r.lastAt),
        })),
      )
      .onConflictDoUpdate({
        target: [
          schema.presenceDays.workspaceId,
          schema.presenceDays.connectionId,
          schema.presenceDays.identityId,
          schema.presenceDays.day,
          schema.presenceDays.basis,
        ],
        set: {
          firstAt: sql`least(presence_days.first_at,excluded.first_at)`,
          lastAt: sql`greatest(presence_days.last_at,excluded.last_at)`,
        },
        setWhere: sql`presence_days.redacted_at is null and (least(presence_days.first_at,excluded.first_at) is distinct from presence_days.first_at or greatest(presence_days.last_at,excluded.last_at) is distinct from presence_days.last_at)`,
      })
      .returning({ id: schema.presenceDays.id });
    for (const row of rows) changedIds.add(row.id);
    const redactedRows = await tx
      .select({
        identityId: schema.presenceDays.identityId,
        day: schema.presenceDays.day,
        basis: schema.presenceDays.basis,
      })
      .from(schema.presenceDays)
      .where(
        and(
          eq(schema.presenceDays.connectionId, connectionId),
          inArray(
            schema.presenceDays.identityId,
            identities.map((i) => i.id),
          ),
          sql`redacted_at is not null`,
          inArray(schema.presenceDays.day, [...new Set(batch.map((r) => r.day))]),
        ),
      );
    const erasedKeys = new Set(redactedRows.map((r) => `${r.identityId}:${r.day}:${r.basis}`));
    // Source twins can remain on a live holder. They were already counted
    // above, even though their holder is not in the erased-member set.
    totals.erased += batch.filter(
      (r) =>
        !sourceErased.has(r.externalId) &&
        !erased.has(known.get(r.externalId)?.memberId ?? '') &&
        erasedKeys.has(`${known.get(r.externalId)?.id}:${r.day}:${r.basis}`),
    ).length;
  }
  totals.changed = changedIds.size;
  await tx
    .update(schema.presenceSources)
    .set({
      ...(totals.received > totals.unknown + totals.erased ? { lastSuccessAt: now } : {}),
      lastError:
        totals.unknown && !options.unknownReported
          ? 'Some visited accounts are unresolved; import known accounts and retry.'
          : null,
    })
    .where(eq(schema.presenceSources.connectionId, connectionId));
  if (!options.historical && totals.changed && affected.size)
    await evaluateSegmentsFor(tx, [...affected], { by: 'ingest' });
  return totals;
}
/** Resolve the whole page before any member or source row lock, including generic prefixes. */
export async function presenceIdentityIds(
  tx: TenantTx,
  connectionId: string,
  records: readonly { externalId: string }[],
): Promise<string[]> {
  if (!records.length) return [];
  const [connection] = await tx
    .select()
    .from(schema.connections)
    .where(eq(schema.connections.id, connectionId));
  if (!connection) return [];
  const resolved = await resolveGenericIds(
    tx,
    connectionId,
    genericIdPrefixes(connection),
    records,
  );
  const externalIds = records.map((row) => resolved.get(row.externalId) ?? row.externalId);
  const rows = await tx
    .select({ id: schema.identities.id })
    .from(schema.identities)
    .where(
      and(
        eq(schema.identities.connectionId, connectionId),
        inArray(schema.identities.externalId, externalIds),
      ),
    );
  return rows.map((row) => row.id);
}

/**
 * The account-ID prefixes a generic source stores. Its mapping
 * keys an account by the column it came from, `<column>:<value>`, so the
 * standard format's `"id": "app-101"` is held as `id:app-101` — and a presence
 * push naming `app-101`, the value its sender actually pushed, needs that prefix.
 * Users streams contribute `external_id.from`, activity streams `actor_from`,
 * in the mapping's order. Other kinds hold the provider's own ID unprefixed.
 */
function genericIdPrefixes(connection: typeof schema.connections.$inferSelect): string[] {
  if (connection.kind !== 'generic') return [];
  try {
    const mapping = genericMapping(GenericConfig.parse(storedConnectorSettings(connection.config)));
    const columns = Object.values(mapping.streams).flatMap((stream) =>
      stream.kind === 'activity' ? stream.actor_from : stream.external_id.from,
    );
    return [...new Set(columns)];
  } catch {
    // An unreadable mapping cannot say what it prefixes; exact IDs still work.
    return [];
  }
}

/**
 * Map each pushed ID that names no account exactly to the one prefixed account
 * it names (`app-101` → `id:app-101`). An exact ID always wins, and an ID two
 * prefixed accounts could claim (`id:x` and `email:x`) stays unknown rather
 * than guessed.
 */
async function resolveGenericIds(
  tx: TenantTx,
  connectionId: string,
  prefixes: readonly string[],
  records: readonly { externalId: string }[],
): Promise<Map<string, string>> {
  const resolved = new Map<string, string>();
  if (!prefixes.length) return resolved;
  const pushed = [...new Set(records.map((r) => r.externalId))];
  const candidates = (id: string) =>
    prefixes.filter((p) => !id.startsWith(`${p}:`)).map((p) => `${p}:${id}`);
  const lookup = [...new Set(pushed.flatMap((id) => [id, ...candidates(id)]))];
  const held = new Set<string>();
  for (let offset = 0; offset < lookup.length; offset += 1000) {
    const rows = await tx
      .select({ externalId: schema.identities.externalId })
      .from(schema.identities)
      .where(
        and(
          eq(schema.identities.connectionId, connectionId),
          inArray(schema.identities.externalId, lookup.slice(offset, offset + 1000)),
        ),
      );
    for (const row of rows) held.add(row.externalId);
  }
  for (const id of pushed) {
    if (held.has(id)) continue;
    const matches = candidates(id).filter((c) => held.has(c));
    if (matches.length === 1 && matches[0]) resolved.set(id, matches[0]);
  }
  return resolved;
}

const UNKNOWN_HINT =
  "Use each account's ID as this source holds it: for a generic source, the id you pushed for the person (app-101 or id:app-101); otherwise the ID in the member's Identity panel. Push the person before their presence.";

/**
 * A push answers its caller in words: which IDs matched nobody and what to
 * send instead. Some unknown IDs in an otherwise stored push are that answer,
 * not the source's error; a push in which nothing matched still marks the
 * source, because then nothing is being collected at all.
 */
export async function pushPresence(tx: TenantTx, raw: z.input<typeof PushPresenceInput>) {
  const input = PushPresenceInput.parse(raw);
  const unknownIds: string[] = [];
  const totals = await recordPresence(tx, input.connectionId, input.records, {
    required: true,
    unknownReported: true,
    unknownIds,
  });
  if (!totals.unknown) return totals;
  if (totals.unknown + totals.erased >= totals.received)
    await tx
      .update(schema.presenceSources)
      .set({
        lastError: `No pushed account matched this source (${totals.unknown} unknown). ${UNKNOWN_HINT}`,
      })
      .where(eq(schema.presenceSources.connectionId, input.connectionId));
  return PushPresenceOutput.parse({
    ...totals,
    unknownIds: [...new Set(unknownIds)].slice(0, 20),
    hint: UNKNOWN_HINT,
  });
}
function decodePresenceCursor(value: string | undefined) {
  if (!value) return undefined;
  try {
    return z
      .strictObject({ day: CalendarDay, connectionId: z.uuid(), memberId: z.uuid() })
      .parse(JSON.parse(Buffer.from(value, 'base64url').toString('utf8')));
  } catch {
    throw new PresenceError(
      'USAGE',
      'Invalid presence cursor. Use nextCursor from the preceding page.',
    );
  }
}
// Relation statistics refresh independently. A known member population does
// not protect either presence/contribution join from a near-empty estimate.
async function underestimatedPresenceRelation(tx: TenantTx): Promise<boolean> {
  // The same base relation and tenant scope, without member/date filters.
  return anyEstimateDisproved(
    tx,
    [schema.identities, schema.presenceDays, schema.activityEvents].map((relation) => ({
      select: sql`select id from ${relation}`,
      label: 'presence_relation_sample',
    })),
  );
}

// A default window or its comparison period can precede the first representable day.
export function presenceLookback(day: string, days: number): string {
  return new Date(Math.max(Date.parse('0001-01-01'), Date.parse(day) - days * 86400000))
    .toISOString()
    .slice(0, 10);
}

export async function presenceContext(tx: TenantTx, raw: z.input<typeof ListPresenceInput>) {
  const input = ListPresenceInput.parse(raw),
    now = new Date(),
    to = input.to ?? now.toISOString().slice(0, 10),
    from = input.from ?? presenceLookback(to, 29);
  if (Date.parse(to) - Date.parse(from) > 365 * 86400000)
    throw new PresenceError('USAGE', 'Read at most 366 days per request.');
  if (from > to) throw new PresenceError('USAGE', 'from must precede to');
  const memberId = input.memberId ? await resolveMemberId(tx, input.memberId) : undefined;
  const settings = await getWorkspaceSettings(tx);
  const sources = await tx
    .select()
    .from(schema.presenceSources)
    .where(
      input.connectionId ? eq(schema.presenceSources.connectionId, input.connectionId) : undefined,
    );
  const posthog = sources.filter((source) => source.mode === 'posthog');
  if (posthog.length) {
    const pieceHealth = await tx
      .select({
        connectionId: schema.pieceStates.connectionId,
        lastError: schema.pieceStates.lastError,
      })
      .from(schema.pieceStates)
      .where(
        sql`${schema.pieceStates.connectionId} = any(${sql.param(posthog.map((source) => source.connectionId))}::uuid[])`,
      );
    const errors = new Map(pieceHealth.map((s) => [s.connectionId, s.lastError]));
    for (const source of posthog)
      if (errors.get(source.connectionId))
        source.lastError = 'PostHog collection failed; verify the connection and installed piece.';
  }
  const recovery =
    (await needsBoundedMemberLookup(tx)) || (await underestimatedPresenceRelation(tx));
  const activityGuard = await notErasedActivitySql(tx, {
    memberId: sql`ai.member_id`,
    identityId: sql`a.identity_id`,
  });
  const presenceWindow = (
    start = from,
  ) => sql`d.redacted_at is null and d.day between ${start}::date and ${to}::date
    ${input.connectionId ? sql`and d.connection_id=${input.connectionId}::uuid` : sql``}`;
  const contributionWindow = sql`a.type not in ${NON_CONTRIBUTION_SQL}
    ${input.connectionId ? sql`and a.connection_id=${input.connectionId}::uuid` : sql``}
    and a.occurred_at>=(${from}::date::timestamp at time zone 'UTC')
    and a.occurred_at<((${to}::date+1)::timestamp at time zone 'UTC')`;
  return {
    input,
    from,
    to,
    memberId,
    sources: sources.map(sourceView),
    settings,
    recovery,
    activityGuard,
    presenceWindow,
    contributionWindow,
  };
}

export async function presenceRead(
  tx: TenantTx,
  raw: z.input<typeof ListPresenceInput>,
  withoutNonPersons = false,
) {
  const {
    input,
    from,
    to,
    memberId,
    sources,
    settings,
    recovery,
    activityGuard,
    presenceWindow,
    contributionWindow,
  } = await presenceContext(tx, raw);
  // A fixed member id can become a constant-filtered cross join before the
  // presence/identity join. Under a proven tiny estimate, correlate both keys
  // so each probe stays bounded. Broad and healthy reads retain their set join.
  const memberJoin =
    recovery && memberId !== undefined
      ? sql`join lateral (
          select m.* from members m
          where m.workspace_id = i.workspace_id and m.id = i.member_id offset 0
        ) m on true`
      : sql`join members m on m.id = i.member_id`;
  // A member selection must reach both histories before recovery materializes
  // the contribution set. The broad hash plan otherwise reads the workspace's
  // entire window even though only this member's accounts can contribute.
  const selectedRecovery = recovery && memberId !== undefined;
  const presenceFrom = selectedRecovery
    ? sql`identities i cross join lateral (
        select d.* from presence_days d
        where d.workspace_id=i.workspace_id and d.identity_id=i.id
          and ${presenceWindow()} offset 0
      ) d`
    : sql`presence_days d join identities i on i.id=d.identity_id`;
  const contributionFrom = selectedRecovery
    ? sql`identities ai cross join lateral (
        select a.* from activity_events a
        where a.workspace_id=ai.workspace_id and a.identity_id=ai.id
          and ${contributionWindow} offset 0
      ) a`
    : sql`activity_events a join identities ai on ai.id=a.identity_id`;
  // The first page and chart share the same summarized rows and snapshot.
  const matching = sql`
    with daily as (
      select d.day,d.connection_id,i.member_id,min(d.first_at) first_at,max(d.last_at) last_at,
        array_agg(distinct d.basis) bases
      from ${presenceFrom}
      ${memberJoin}
      where ${presenceWindow()}
      and m.status='active'
      ${memberId ? sql`and i.member_id=${memberId}::uuid` : sql``}
      ${input.includeTeam ? sql`` : sql`and not (${(memberId ? isOutsideCommunitySql : isOutsideCommunitySetSql)(settings)})`}
      ${withoutNonPersons ? sql`and i.member_id not in (${nonPersonMemberIdsSql(settings)})` : sql``}
      group by d.day,d.connection_id,i.member_id
    ), ${
      recovery
        ? sql`
    -- Join accounts to events before the daily semi-join. A stale activity
    -- estimate otherwise permits a connection-only intermediate containing
    -- every event multiplied by every present member on that connection.
    contribution_events as materialized (
      select ai.member_id,a.connection_id
      from ${contributionFrom}
      where ${contributionWindow}
      ${memberId ? sql`and ai.member_id=${memberId}::uuid` : sql``}
      ${activityGuard ? sql`and ${activityGuard}` : sql``}
    ), contributions as (
      select a.member_id,a.connection_id,count(*)::int n
      from contribution_events a
      where exists(select 1 from daily d where d.member_id=a.member_id and d.connection_id=a.connection_id)
      group by a.member_id,a.connection_id
    `
        : sql`contributions as (
      select ai.member_id,a.connection_id,count(*)::int n
      from activity_events a join identities ai on ai.id=a.identity_id
      where ${contributionWindow}
      ${activityGuard ? sql`and ${activityGuard}` : sql``}
      and exists(select 1 from daily d where d.member_id=ai.member_id and d.connection_id=a.connection_id)
      group by ai.member_id,a.connection_id
`
    }
    ), summarized as (
      select daily.*,count(*) over(partition by daily.connection_id,daily.member_id)::int days_visited,
        coalesce(c.n,0)::int contributions
      from daily left join contributions c on c.member_id=daily.member_id and c.connection_id=daily.connection_id
    )`;
  const filters = sql`where days_visited>=${input.minDays} ${input.quiet ? sql`and contributions=0` : sql``}`;
  return { input, from, to, sources, matching, filters, recovery };
}

// Send the chart once, even for 100-row pages. With no matches there
// is no carrier row and the first page's chart is empty.
function presenceChart(filters: SQL, firstPage: boolean) {
  return firstPage
    ? sql`, case when row_number() over () = 1 then (
    select jsonb_agg(t order by t.day) from (
      select day, count(distinct member_id)::int members
      from summarized ${filters} group by day
    ) t
  ) end as per_day`
    : sql``;
}

type ChartRow = { per_day?: { day: string; members: number }[] | null };

function presenceDays(rows: ChartRow[]) {
  return rows.find((row) => row.per_day)?.per_day ?? [];
}

export async function listPresence(tx: TenantTx, raw: z.input<typeof ListPresenceInput>) {
  const { input, from, to, sources, matching, filters, recovery } = await presenceRead(tx, raw);
  if (input.by === 'person')
    return listPresencePeople(tx, { input, from, to, sources, matching, filters, recovery });
  const cursor = decodePresenceCursor(input.cursor);
  // A disproven near-empty tenant estimate can repeatedly scan profiles,
  // accounts and activity here. Preserve ordinary plans for healthy tenants.
  const result = await withPlanRecovery(tx, recovery && 'joins', () =>
    tx.execute(sql`
      ${matching}
      , picked as materialized (
        select s.*, ${tx.workspaceId}::uuid as workspace_id from summarized s
        ${filters}
        ${cursor ? sql`and (s.day,s.connection_id,s.member_id)<(${cursor.day}::date,${cursor.connectionId}::uuid,${cursor.memberId}::uuid)` : sql``}
        order by day desc,connection_id desc,member_id desc limit ${input.limit + 1}
      )
      -- Names are display-only. Hydrate at most the validated 100-row page plus
      -- lookahead, retaining rows without a profile and the page's exact order.
      select s.day, s.connection_id, s.member_id, s.bases, s.days_visited, s.contributions,
        ${displayInstant(sql`s.first_at`)} first_at, ${displayInstant(sql`s.last_at`)} last_at,
        p.attrs->>'name' name ${presenceChart(filters, !cursor)} from picked s
      left join lateral (
        select p.attrs from member_profiles p
        where p.workspace_id=s.workspace_id and p.member_id=s.member_id offset 0
      ) p on true
      order by s.day desc,s.connection_id desc,s.member_id desc
    `),
  );
  const rows = result.rows as unknown as (ChartRow & {
    day: string;
    connection_id: string;
    member_id: string;
    first_at: string | null;
    last_at: string | null;
    bases: string[];
    days_visited: number;
    contributions: number;
    name: string | null;
  })[];
  const days = rows.slice(0, input.limit).map((r) => ({
    day: String(r.day).slice(0, 10),
    connectionId: r.connection_id,
    memberId: r.member_id,
    name: r.name === null ? null : maskEmailsIn(r.name),
    firstAt: r.first_at,
    lastAt: r.last_at,
    bases: r.bases,
    daysVisited: r.days_visited,
    contributions: r.contributions,
  }));
  const last = days.at(-1);
  return ListPresenceOutput.parse({
    from,
    to,
    sources,
    days,
    ...(!cursor ? { perDay: presenceDays(rows) } : {}),
    ...(rows.length > input.limit && last
      ? {
          nextCursor: Buffer.from(
            JSON.stringify({
              day: last.day,
              connectionId: last.connectionId,
              memberId: last.memberId,
            }),
          ).toString('base64url'),
        }
      : {}),
  });
}

export { PresenceError } from './errors.js';

async function listPresencePeople(tx: TenantTx, read: Awaited<ReturnType<typeof presenceRead>>) {
  const { input, from, to, sources, matching, filters, recovery } = read;
  // Bind person cursors to their complete query; day cursors keep their existing shape.
  const scope = JSON.stringify([
    from,
    to,
    input.connectionId,
    input.memberId,
    input.includeTeam,
    input.quiet,
    input.minDays,
    input.sort,
  ]);
  let cursor:
    | { scope: string; value: string | number; connectionId: string; memberId: string }
    | undefined;
  if (input.cursor) {
    try {
      cursor = z
        .strictObject({
          scope: z.string(),
          value: z.union([CalendarDay, z.number().int().nonnegative()]),
          connectionId: z.uuid(),
          memberId: z.uuid(),
        })
        .parse(JSON.parse(Buffer.from(input.cursor, 'base64url').toString()));
      if (
        cursor.scope !== scope ||
        (input.sort === 'last_seen') !== (typeof cursor.value === 'string')
      )
        throw new Error();
    } catch {
      throw new PresenceError(
        'USAGE',
        'Invalid presence cursor. Use nextCursor with the same filters and sort.',
      );
    }
  }
  const sort = sql.raw(
    input.sort === 'days'
      ? 'days_visited'
      : input.sort === 'contributions'
        ? 'contributions'
        : 'last_day',
  );
  return withPlanRecovery(tx, recovery && 'joins', async () => {
    const result = await tx.execute<
      ChartRow & {
        member_id: string;
        connection_id: string;
        name: string | null;
        days_visited: number;
        contributions: number;
        last_day: string;
        days: string[];
      }
    >(sql`${matching}, people as (
      select member_id,connection_id,max(day) last_day,max(days_visited)::int days_visited,
        max(contributions)::int contributions,array_agg(day::text order by day) days
      from summarized ${filters} group by member_id,connection_id
    ), picked as materialized (
      select * from people
      ${cursor ? sql`where (${sort},connection_id,member_id)<(${cursor.value},${cursor.connectionId}::uuid,${cursor.memberId}::uuid)` : sql``}
      order by ${sort} desc,connection_id desc,member_id desc limit ${input.limit + 1}
    ) select s.*,p.attrs->>'name' name ${presenceChart(filters, !cursor)} from picked s
      left join lateral (select attrs from member_profiles p
        where p.workspace_id=${tx.workspaceId}::uuid and p.member_id=s.member_id offset 0) p on true
      order by ${sort} desc,connection_id desc,member_id desc`);
    const people = result.rows.slice(0, input.limit).map((r) => ({
      memberId: r.member_id,
      connectionId: r.connection_id,
      name: r.name === null ? null : maskEmailsIn(r.name),
      daysVisited: r.days_visited,
      contributions: r.contributions,
      lastDay: String(r.last_day).slice(0, 10),
      days: r.days,
    }));
    const last = people.at(-1);
    return ListPresenceOutput.parse({
      from,
      to,
      sources,
      days: [],
      people,
      ...(!cursor ? { perDay: presenceDays(result.rows) } : {}),
      ...(result.rows.length > input.limit && last
        ? {
            nextCursor: Buffer.from(
              JSON.stringify({
                scope,
                value:
                  input.sort === 'days'
                    ? last.daysVisited
                    : input.sort === 'contributions'
                      ? last.contributions
                      : last.lastDay,
                connectionId: last.connectionId,
                memberId: last.memberId,
              }),
            ).toString('base64url'),
          }
        : {}),
    });
  });
}
