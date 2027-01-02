/**
 * Matching against the database: the persistent twin of the fixture harness.
 *
 * Scope is either every identity in the workspace (`match.full`) or a set of
 * identities plus their blocking neighbourhood (`match.identity`). The run loads
 * identities with observations, their keys and the global key counts, active
 * negative assertions and per-source email counts, then hands everything to
 * core: `candidatePairs` → `scorePair` per pair → deterministic and probabilistic
 * auto-links applied in confidence order through `@ocmgr/db`'s `link`
 * (advisory lock, survivor selection, audit), re-scored under the cluster-size
 * gate as members grow → review items upserted through core's `upsertReviewItem`.
 *
 * Negative assertions are honoured three times over: at candidate generation
 * (member level, using the members as the database has them — including
 * identities outside the loaded neighbourhood), before each link against the
 * members as they stand mid-run, and by the database trigger, which a
 * savepoint turns into a counted skip.
 *
 * ADR 0008 is enforced here as well as in core: a pair with a CSV side, or a
 * generic-source side without a verified email, is never auto-linked
 * probabilistically whatever core decided.
 */
import {
  type ActivityShape,
  type Actor,
  activityShape,
  BLOCKING_CAPS,
  ClusterIndex,
  candidatePairs,
  compareStrings,
  DEFAULT_SCORING,
  emailSourceCounts,
  emailSourceKey,
  heldAccounts,
  type Identity,
  type IdentityKey,
  joinWindowShares,
  keyId,
  type LinkMethod,
  type NegativeAssertion,
  type ReviewItem,
  registrantAccount,
  registrationNamesAgree,
  type ScoreBreakdown,
  type ScoringConfig,
  type ScoringContext,
  scorePair,
  slackAccountKeys,
  slackAccountRef,
  upsertReviewItem,
  urlKey,
  xrefKey,
} from '@ocmgr/core';
import {
  clockNow,
  estimateDisproved,
  inSet,
  link,
  lockMatcher,
  lockMembers,
  type MergedSegmentChange,
  type MergedTagChange,
  schema,
  type TenantTx,
  tryLockMatcher,
} from '@ocmgr/db';
import { tracingEnabled, withSpan } from '@ocmgr/telemetry';
import { and, eq, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { activityWindow } from './activity-window.js';
import { RECORDED_MILESTONE_SQL } from './analytics-contribution.js';
import { carrierConnectionIds } from './carriers.js';
import { chunk, pairKey } from './chunk.js';
import { readEmployerDomains } from './employer-counts.js';
import { erasedTwinIdentities } from './erasedGuard.js';
import {
  type ReviewCreatedEventInput,
  recordMembersMerged,
  recordMergedSegmentChanges,
  recordMergedTagChanges,
  recordReviewItemsCreated,
} from './events-hooks.js';
import { erasedGraphMembers } from './graph-erasure.js';
import { judgmentEnabled, type ShadowJudgmentReport, type ShadowPair } from './judgment.js';
import { assertKeysCurrent, repairScopedKeyless, scopedKeylessIds } from './key-version.js';
import { rebuildKeys } from './keys.js';
import { connectionReadings, type IdentityScope, loadIdentities, populationKeys } from './load.js';
import { MatchTimer, type MatchTiming } from './match-timing.js';
import { MatcherBusyError } from './matcher-busy.js';
import { evaluateMatchedFollowUps } from './segment-membership.js';
import { mergeFollowUps } from './segment-statuses.js';

const {
  activityEvents,
  identities,
  identityKeyCounts,
  identityKeys,
  negativeAssertions,
  observations,
  reviewItems,
} = schema;

export interface MatchOptions {
  /** Queue workers step aside on contention; terminal callers still wait.
   * A MatcherBusyError must escape the tenant transaction before retrying. */
  tryMatcherLock?: boolean;
  /** One structured timing record per pass, including empty passes. Milliseconds. */
  onTiming?(timing: MatchTiming, report: MatchReport | undefined): void;
  scoring?: ScoringConfig;
  actor?: Actor;
  now?: Date;
  /** Days of activity that count towards review priority. Default 90. */
  activityWindowDays?: number;
  /**
   * Handed the pairs Phase B would ask a judgment provider about (ADR 0035),
   * inside the transaction and before it commits.
   *
   * It is a callback rather than a provider call because **this transaction
   * must not be held open across a network round trip**: it holds
   * the workspace's graph fence and one of four pooled connections, and a
   * provider having a bad afternoon would hold both for as long as it liked.
   * The caller runs `runShadowJudgments` with these pairs *after* the commit,
   * in short transactions of its own, and attaches the result to `judgments`.
   *
   * Called at most once, only when the workspace has a provider switched on and
   * a cap left to spend, with every such pair, best-first. The per-run budget
   * (`MAX_JUDGMENT_PAIRS_PER_RUN`) is applied by `runShadowJudgments` *after*
   * the pairs whose stored answer is still current have been set aside, so a
   * grey area larger than the budget advances from one run to the next rather
   * than re-reaching the same pairs. A caller that does not pass
   * it costs the workspace not even a settings read.
   */
  onJudgmentPairs?(pairs: ShadowPair[]): void;
  /**
   * Score keys that are not at `BLOCKING_KEY_VERSION` instead of refusing.
   * Only for a run whose writes are rolled back (`ocmgr match --dry-run`),
   * which reports that it did so.
   */
  allowStaleKeys?: boolean;
  /**
   * The caller has already asked `keysBehind` in this transaction and found
   * the keys current (`match.identity`), so it is not asked twice.
   * Asking again under the graph fence would not make the answer safer:
   * the walk only ever moves rows to the current version,
   * and the one writer that can move them back (an older release during a
   * rollback) can write right after either check.
   */
  keysChecked?: boolean;
}

export interface MatchReport {
  scope: 'all' | 'identities';
  /** Identities named by the caller (equals `identities` for `all`). */
  scoped: number;
  /** Identities loaded, neighbourhood included. */
  identities: number;
  candidates: number;
  /** Candidate pairs removed because their members carry an active negative assertion. */
  negated: number;
  dropped: number;
  droppedByKind: Record<string, number>;
  scored: { auto: number; review: number; ignore: number };
  links: {
    total: number;
    byMethod: Record<string, number>;
    redundant: number;
    forcedToReview: number;
    blockedByNegative: number;
  };
  review: {
    created: number;
    updated: number;
    reopened: number;
    kept: number;
    linked: number;
    stale: number;
  };
  /**
   * Every member this pass merged — survivors and losers both, deduplicated.
   *
   * Reported rather than counted because two things downstream need the *ids*:
   * a merged member's golden record has to be recomputed, and the cards already
   * posted about them now name an account the graph has changed its mind about
   * (`route.relabel`). It is the same list `recordMembersMerged` is given, so
   * it costs no read; a caller running `match --all` may safely ignore it,
   * which is what the CLI does.
   */
  mergedMembers: string[];
  /**
   * What the instance judgment provider was asked about this run's pairs,
   * and what came back (ADR 0035, Phase B).
   *
   * **Absent unless the workspace has one switched on**, which is the point:
   * with no instance key, a zero cap or a workspace opt-out —
   * this key is not in the report at all, nothing is assembled, nothing is sent
   * and nothing is stored. Nothing reads a judgment back into a score, a gate
   * or a decision either; the rows exist to be measured.
   *
   * `matchIdentities` never sets it: the pass that fills it runs after this
   * transaction commits, so the *caller* attaches it (`onJudgmentPairs`, then
   * `runShadowJudgments`).
   */
  judgments?: ShadowJudgmentReport;
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

// Job-sized scopes must probe even in large tenants (ADR 0039, 2026-12-07 amendment).
// Decide on distinct values before chunking: only very broad reads scan.
const SCOPED_VALUE_PROBE_LIMIT = 5_000;
const SCOPED_VALUE_PROBE_BATCH = 1_000;

function* scopedKeyRows(
  table: typeof identityKeys | typeof identityKeyCounts,
  exactKeys: readonly string[],
  workspaceId: string,
) {
  const uniqueKeys = new Set(exactKeys);
  const byValue = new Map<string, string[]>();
  for (const key of uniqueKeys) {
    const value = key.slice(key.indexOf(':') + 1);
    const keys = byValue.get(value);
    if (keys) keys.push(key);
    else {
      // Once the scope needs scans, stop building per-value probe state.
      if (byValue.size === SCOPED_VALUE_PROBE_LIMIT) {
        for (const batch of chunk([...uniqueKeys], KEY_ARRAY)) yield { source: table, keys: batch };
        return;
      }
      byValue.set(value, [key]);
    }
  }
  for (const entries of chunk([...byValue], SCOPED_VALUE_PROBE_BATCH)) {
    const values = entries.map(([value]) => value);
    // The enum equality cannot cross RLS, but text value equality can. A value-
    // first tenant index and a real outer workspace correlation keep each probe
    // bounded even before ANALYZE. All kinds of a value stay in the same batch;
    // callers retain exact kind:value equality, including colons in the value.
    yield {
      source: sql`unnest(${sql.param(values)}::text[], ${sql.param(values.map(() => workspaceId))}::uuid[])
        wanted(probe_value, probe_workspace)
        cross join lateral (
          select k.* from ${table} k
          where k.workspace_id=wanted.probe_workspace and k.value=wanted.probe_value
          offset 0
        ) ${table}`,
      keys: entries.flatMap(([, keys]) => keys),
    };
  }
}

/**
 * Identities sharing any blocking key value with the given ones — any value
 * that is *under its cap*.
 *
 * `candidatePairs` drops a key value held by more identities than
 * `BLOCKING_CAPS` allows for its kind, so an identity reachable only through
 * such a value never becomes a candidate. Loading it anyway is not harmless:
 * every identity holding the value is loaded, keyed, counted and scored for
 * nothing, and one over-cap value shared by a whole community makes each
 * `match.identity` job cost the whole community. The cap is applied here from
 * the same counts blocking reads (`identity_key_counts`), so the two agree —
 * a value with no count row yet is treated as under its cap, which is the
 * safe direction.
 *
 * Exported for `match-neighbourhood-equivalence.test.ts`; not part of the
 * package's API.
 */
export async function neighbourhood(tx: TenantTx, ids: readonly string[]): Promise<Set<string>> {
  const out = new Set<string>(ids);
  // `kind:value`. No kind contains a colon, so the first one splits it.
  const exactKey = sql`(${identityKeys.kind}::text || ':' || ${identityKeys.value})`;
  for (const slice of chunk(ids)) {
    // Three read stages, with bounded value-first probes for the two key lookups
    // (ADR 0039). Exact-key membership preserves the kind boundary:
    //   1. the slice's own values, by the primary key's identity prefix;
    //   2. their counts, by value with exact `kind:value` membership;
    //   3. the holders of the values under their cap, the same way.
    // Narrow reads visit only requested values; broad reads use bounded scans.
    //
    // `blocking_key_kind`'s equality is not leakproof, so under RLS an index
    // on (workspace_id, kind, value) cannot be probed past workspace_id.
    // A self-join can therefore multiply whole-workspace ranges before the
    // cap applies. Separate reads apply the cap before loading holders.
    const seeds = await tx
      .selectDistinct({ kind: identityKeys.kind, value: identityKeys.value })
      .from(identityKeys)
      .where(inSet(identityKeys.identityId, slice, 'uuid'));
    if (seeds.length === 0) continue;
    const keys = seeds.map(({ kind, value }) => `${kind}:${value}`);
    const counted = new Map<string, number>();
    for (const { source, keys: batch } of scopedKeyRows(identityKeyCounts, keys, tx.workspaceId)) {
      const counts = await tx
        .select({
          kind: sql<IdentityKey['kind']>`${identityKeyCounts.kind}`,
          value: sql<string>`${identityKeyCounts.value}`,
          n: sql<number>`${identityKeyCounts.n}`,
        })
        .from(source)
        .where(
          sql`(${identityKeyCounts.kind}::text || ':' || ${identityKeyCounts.value}) = any(${sql.param(batch)}::text[])`,
        );
      for (const { kind, value, n } of counts) counted.set(`${kind}:${value}`, n);
    }
    const under = seeds
      .filter(({ kind, value }) => {
        const n = counted.get(`${kind}:${value}`);
        return n === undefined || n <= BLOCKING_CAPS[kind];
      })
      .map(({ kind, value }) => `${kind}:${value}`);
    if (under.length === 0) continue;
    for (const { source, keys: batch } of scopedKeyRows(identityKeys, under, tx.workspaceId)) {
      const rows = await tx
        .selectDistinct({ id: sql<string>`${identityKeys.identityId}` })
        .from(source)
        .where(sql`${exactKey} = any(${sql.param(batch)}::text[])`);
      for (const r of rows) out.add(r.id);
    }
  }
  return out;
}

/**
 * The same Slack accounts as the given ones, read by another connection to the same
 * workspace. They need not share a blocking key: an account known only from its
 * messages has none.
 */
async function sameSlackAccounts(tx: TenantTx, ids: readonly string[]): Promise<string[]> {
  const populations = await populationKeys(tx);
  const out: string[] = [];
  for (const slice of chunk(ids)) {
    const seeds = await tx
      .select({ externalId: identities.externalId, connectionId: identities.connectionId })
      .from(identities)
      .where(and(inSet(identities.id, slice, 'uuid'), eq(identities.sourceKind, 'slack')));
    const ref = (row: (typeof seeds)[number]) =>
      slackAccountRef({
        sourceKind: 'slack',
        externalId: row.externalId,
        populationKey: populations.get(row.connectionId),
      });
    const wanted = new Set(seeds.flatMap((seed) => ref(seed) ?? []));
    const workspaces = new Set(
      seeds.flatMap((seed) => (ref(seed) ? (populations.get(seed.connectionId) ?? []) : [])),
    );
    const connections = [...populations].flatMap(([id, key]) => (workspaces.has(key) ? id : []));
    if (connections.length < 2) continue;
    const rows = await tx
      .select({
        id: identities.id,
        externalId: identities.externalId,
        connectionId: identities.connectionId,
      })
      .from(identities)
      .where(
        and(
          inSet(identities.connectionId, connections, 'uuid'),
          inSet(identities.externalId, [...new Set(seeds.map((s) => s.externalId))], 'text'),
        ),
      );
    for (const row of rows) if (wanted.has(ref(row) ?? '')) out.push(row.id);
  }
  return out;
}

/** Every blocking key the given identities hold. Exported for the count equivalence tests. */
export async function loadKeys(tx: TenantTx, ids: readonly string[]): Promise<IdentityKey[]> {
  const out: IdentityKey[] = [];
  for (const slice of chunk(ids)) {
    const rows = await tx
      .select({
        identityId: identityKeys.identityId,
        kind: identityKeys.kind,
        value: identityKeys.value,
      })
      .from(identityKeys)
      .where(inSet(identityKeys.identityId, slice, 'uuid'));
    out.push(...rows);
  }
  return out;
}

/**
 * Bound exact-key arrays on the broad scan path independently of the
 * 500-identity slices; 20,000 keys is an array of a megabyte or so. Probe
 * batches are bounded separately by distinct value, keeping kinds together.
 */
const KEY_ARRAY = 20_000;

/** `kind:value`, the exact-key text the hashed reads compare. No kind contains a colon. */
const exactKeyOf = (kind: string, value: string): string => `${kind}:${value}`;

/**
 * The global key counts blocking and scoring read: every count row on a full
 * run, and on a scoped one the rows for exactly the keys the run loaded.
 *
 * Narrow scoped reads probe the tenant/value index per distinct value; broad
 * arrays retain the scan with exact `kind:value` membership. This is the
 * same bounded lookup as `neighbourhood` (ADR 0039). The enum equality is
 * not leakproof, so under RLS a kind/value subquery can become a nested loop
 * over whole-workspace ranges when statistics underestimate the tenant.
 * `loadKeys` already supplies those keys from the same transaction.
 *
 * Exported for `match-counts-equivalence.test.ts`; not part of the package's API.
 */
export async function loadCounts(
  tx: TenantTx,
  scope: 'all' | readonly Pick<IdentityKey, 'kind' | 'value'>[],
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (scope === 'all') {
    const rows = await tx.select().from(identityKeyCounts);
    for (const r of rows) counts.set(keyId(r.kind, r.value), r.n);
    return counts;
  }
  const wanted = scope.map(({ kind, value }) => exactKeyOf(kind, value));
  for (const { source, keys: slice } of scopedKeyRows(identityKeyCounts, wanted, tx.workspaceId)) {
    const rows = await tx
      .select({
        kind: sql<IdentityKey['kind']>`${identityKeyCounts.kind}`,
        value: sql<string>`${identityKeyCounts.value}`,
        n: sql<number>`${identityKeyCounts.n}`,
      })
      .from(source)
      .where(
        sql`(${identityKeyCounts.kind}::text || ':' || ${identityKeyCounts.value}) = any(${sql.param(slice)}::text[])`,
      );
    for (const r of rows) counts.set(keyId(r.kind, r.value), r.n);
  }
  return counts;
}

/** Scoring reads profile URLs even when their paths exceed the stored-key limit. */
function candidateSiteDomains(accounts: readonly Identity[]): string[] {
  const domains = new Set<string>();
  for (const account of accounts) {
    for (const observation of account.observations) {
      const key =
        observation.field === 'url' || observation.field === 'profile_url'
          ? urlKey(observation.value)
          : observation.field === 'xref'
            ? xrefKey(observation.value)
            : null;
      if (!key?.startsWith('site:')) continue;
      const host = key
        .slice(5)
        .split('/')[0]
        ?.replace(/^(?:www|m|mobile)\./, '');
      if (host) domains.add(host);
    }
  }
  return [...domains];
}

/** Relevant sites only; workspace-wide distinct-address counts move with key writes. */
export async function employerDomainsFromDb(
  tx: TenantTx,
  domains: readonly string[],
): Promise<Set<string>> {
  return readEmployerDomains(tx, domains);
}

/**
 * The shared-mailbox counts for a **scoped** run, counted over the workspace
 * rather than over the loaded rows.
 *
 * `emailSourceCounts(loaded)` is the whole workspace on a `match --all` and one
 * blocking neighbourhood on a `match --identity`, and the two answers are not
 * the same one. `joinWindowShare` beside it has the same shape and fails safe —
 * a share read too high suppresses a weight. This one fails the other way: an
 * undercount admits a deterministic `verified_email` link that the nightly full
 * run would have guarded, which is the one link nobody reviews.
 *
 * `email` is a blocking key, so the identities sharing an address are *usually*
 * pulled into the neighbourhood and the count is already right — but a key over
 * its blocking cap is dropped (`neighbourhood`), and an address on a hundred
 * accounts is exactly the address this guard exists for. So the count comes
 * from the database: every identity in the workspace holding one of the keys
 * the loaded rows hold, folded to the same `population → distinct account` the
 * core function counts.
 *
 * It reads `identity_keys`, which is where the normalised address lives — the
 * key is `emailKey(value)`, computed at ingest, and no SQL can derive it from
 * `value_norm`. Two classes of address never reach that table: a role mailbox
 * (`emailGuard` refuses those first, before any count) and a GitHub noreply
 * commit address (blocking mints a `github:<login>` reference instead). Both
 * keep whatever the loaded rows said, which is why this merges into that map by
 * `max` rather than replacing it.
 *
 * `keys` are the loaded identities' own (`loadKeys`). Exported for
 * `match-counts-equivalence.test.ts`; not part of the package's API.
 */
export async function emailCountsFromDb(
  tx: TenantTx,
  keys: readonly Pick<IdentityKey, 'kind' | 'value'>[],
  populations: ReadonlyMap<string, string>,
  perRegistration: ReadonlySet<string> = new Set(),
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  // The addresses the loaded rows hold: `loadKeys` has already read them.
  const addresses = keys.filter((k) => k.kind === 'email').map((k) => exactKeyOf('email', k.value));
  if (addresses.length === 0) return counts;
  // Then everyone in the workspace holding one of them, and those holders'
  // accounts: value-first probes retaining exact `kind:value` membership,
  // then a primary-key account read, folded here.
  // The enum equality is not leakproof: under RLS a joined lookup can nest
  // whole-workspace ranges when statistics underestimate the tenant.
  // Narrow reads probe values; broad reads use bounded scans. The following
  // account read probes `identities` by id.
  const holders = new Map<string, string[]>();
  for (const { source, keys: slice } of scopedKeyRows(identityKeys, addresses, tx.workspaceId)) {
    const rows = await tx
      .select({
        identityId: sql<string>`${identityKeys.identityId}`,
        value: sql<string>`${identityKeys.value}`,
      })
      .from(source)
      .where(
        sql`(${identityKeys.kind}::text || ':' || ${identityKeys.value}) = any(${sql.param(slice)}::text[])`,
      );
    for (const { identityId, value } of rows) {
      const values = holders.get(identityId);
      if (values === undefined) holders.set(identityId, [value]);
      else values.push(value);
    }
  }
  // value -> population -> distinct accounts.
  //
  // The population of a row is the connection's `populationKey` where it
  // named one, and the connection id otherwise — `populationOf`'s answer,
  // which is what `emailSourceCounts` keys on. Distinct accounts are not rows:
  // one Slack account read by two connections is two identity rows with one
  // external id, and counting rows would put an ordinary account at
  // `maxEmailPerSource` before any mailbox was shared. The same
  // definition as core's `emailSourceCounts`.
  const accounts = new Map<string, Map<string, Set<string>>>();
  for (const slice of chunk([...holders.keys()], KEY_ARRAY)) {
    const rows = await tx
      .select({
        id: identities.id,
        connectionId: identities.connectionId,
        sourceKind: identities.sourceKind,
        externalId: identities.externalId,
      })
      .from(identities)
      .where(sql`${identities.id} = any(${sql.param(slice)}::uuid[])`);
    // A registration is not an account: on a per-registration
    // connection the account is the registrant as named, which is core's
    // `registrantAccount` over the same names `loadIdentities` reads.
    const registrations = rows.filter((r) => perRegistration.has(r.connectionId)).map((r) => r.id);
    const names = new Map<string, string[]>();
    if (registrations.length > 0) {
      const nameRows = await tx
        .select({ identityId: observations.identityId, value: observations.value })
        .from(observations)
        .where(
          and(
            inSet(observations.identityId, registrations, 'uuid'),
            eq(observations.field, 'name'),
            isNotNull(observations.value),
          ),
        );
      for (const n of nameRows) {
        if (n.value === null) continue;
        const held = names.get(n.identityId);
        if (held === undefined) names.set(n.identityId, [n.value]);
        else held.push(n.value);
      }
    }
    for (const row of rows) {
      const population = populations.get(row.connectionId) ?? row.connectionId;
      const account = perRegistration.has(row.connectionId)
        ? registrantAccount(names.get(row.id) ?? [])
        : `${row.sourceKind}:${row.externalId}`;
      for (const value of holders.get(row.id) ?? []) {
        let byPopulation = accounts.get(value);
        if (byPopulation === undefined) {
          byPopulation = new Map();
          accounts.set(value, byPopulation);
        }
        const seen = byPopulation.get(population);
        if (seen === undefined) byPopulation.set(population, new Set([account]));
        else seen.add(account);
      }
    }
  }
  for (const [value, byPopulation] of accounts) {
    for (const [population, seen] of byPopulation) {
      counts.set(emailSourceKey(population, value), heldAccounts(seen));
    }
  }
  return counts;
}

interface LoadedNegative extends NegativeAssertion {
  /** The members each side belongs to as the database has them. */
  aMemberId: string;
  bMemberId: string;
}

/** Active negative assertions with both sides' current member ids. */
async function loadNegatives(
  tx: TenantTx,
  memberScope: readonly string[] | 'all',
  loadedIdentityCount: number,
): Promise<LoadedNegative[]> {
  let boundedEndpoints = false;
  if (memberScope === 'all' && loadedIdentityCount >= 8) {
    // loadIdentities('all') has already read every tenant identity, before
    // erasure/scoring filters. Its count disproves a near-empty estimate without
    // an extra witness scan; healthy broad runs retain ordinary set joins.
    boundedEndpoints = await estimateDisproved(
      tx,
      { select: sql`select id from ${identities}`, label: 'identity_sample' },
      loadedIdentityCount,
    );
  }
  const read = (identityScope: readonly string[] | 'all') => {
    if (identityScope === 'all' && !boundedEndpoints) {
      // Whole-workspace matching retains the ordinary set joins.
      const ia = alias(identities, 'ia');
      const ib = alias(identities, 'ib');
      return tx
        .select({ n: negativeAssertions, aMemberId: ia.memberId, bMemberId: ib.memberId })
        .from(negativeAssertions)
        .innerJoin(ia, eq(ia.id, negativeAssertions.aIdentityId))
        .innerJoin(ib, eq(ib.id, negativeAssertions.bIdentityId))
        .where(isNull(negativeAssertions.revokedAt));
    }
    // Each relevant assertion needs only its two current endpoint members.
    // Preserve the assertion scope, including siblings outside the blocking
    // neighbourhood, without scanning every identity once per rejected pair.
    // Keep OFFSET 0 literal: it prevents flattening these parameterized probes.
    const endpoint = (
      id: typeof negativeAssertions.aIdentityId | typeof negativeAssertions.bIdentityId,
    ) => sql`lateral (
      select member_id from ${identities}
      where workspace_id = ${negativeAssertions.workspaceId} and id = ${id} offset 0
    )`;
    return tx
      .select({
        n: negativeAssertions,
        aMemberId: sql<string>`ia.member_id`,
        bMemberId: sql<string>`ib.member_id`,
      })
      .from(negativeAssertions)
      .innerJoin(sql`${endpoint(negativeAssertions.aIdentityId)} ia`, sql`true`)
      .innerJoin(sql`${endpoint(negativeAssertions.bIdentityId)} ib`, sql`true`)
      .where(
        and(
          isNull(negativeAssertions.revokedAt),
          identityScope === 'all'
            ? undefined
            : or(
                inSet(negativeAssertions.aIdentityId, identityScope, 'uuid'),
                inSet(negativeAssertions.bIdentityId, identityScope, 'uuid'),
              ),
        ),
      );
  };
  // A scoped match can merge only members represented by loaded identities.
  // Include *every* identity of those members: a negative on a sibling outside
  // the blocking neighbourhood still protects the whole member. Resolve ids
  // first so the assertion lookup can use both endpoint indexes instead of
  // applying an OR across two joined members. The map deduplicates assertions
  // crossing slices.
  //
  // Cost (https://ocmgr.com/docs/members/matching-rules, "What a scoped match costs"): one
  // sibling read per 500 scoped members, then one assertion read per 500 of
  // their identities — ceil(M/500) + ceil(I/500) round trips for M members
  // holding I identities between them. That is linear in I and bounded by it,
  // not by how many assertions exist; the cluster cap keeps I <= 8M for members
  // the matcher built. The case that costs is a member a person built, which is
  // uncapped, or one that reached tens of thousands of identities some other
  // way: still correct, just that many round trips. `'all'` skips the expansion
  // and reads assertions once.
  const rows = new Map<string, Awaited<ReturnType<typeof read>>[number]>();
  const identityIds: string[] = [];
  if (memberScope !== 'all') {
    for (const scope of chunk([...new Set(memberScope)])) {
      const siblings = await tx
        .select({ id: identities.id })
        .from(identities)
        .where(inSet(identities.memberId, scope, 'uuid'));
      identityIds.push(...siblings.map((i) => i.id));
    }
  }
  const scopes = memberScope === 'all' ? ['all' as const] : chunk(identityIds);
  for (const scope of scopes) for (const row of await read(scope)) rows.set(row.n.id, row);
  return [...rows.values()].map(({ n, aMemberId, bMemberId }) => ({
    id: n.id,
    aIdentityId: n.aIdentityId,
    bIdentityId: n.bIdentityId,
    author: n.authorId === null ? { type: n.authorType } : { type: n.authorType, id: n.authorId },
    groupId: n.groupId,
    ...(n.reason !== null ? { reason: n.reason } : {}),
    createdAt: n.createdAt.toISOString(),
    aMemberId,
    bMemberId,
  }));
}

/**
 * ADR 0008: CSV rows, and generic-source rows that carry no verified email,
 * only ever link through the deterministic verified-email rule (or
 * self-verification). Core applies the same rule; this is the engine's
 * belt-and-braces so a scoring regression cannot auto-merge an upload.
 */
function restrictedSource(identity: Identity): boolean {
  if (identity.sourceKind === 'csv') return true;
  // ADR 0027's class as well: a bought enrichment result is a provider's guess,
  // and it has no verified email to link through either.
  if (identity.sourceKind === 'enrichment') return true;
  if (identity.sourceKind !== 'generic') return false;
  return !identity.observations.some((o) => o.field === 'email' && o.verified);
}

function policyForbidsAutoLink(a: Identity, b: Identity, bd: ScoreBreakdown): boolean {
  if (!restrictedSource(a) && !restrictedSource(b)) return false;
  // ADR 0027: nothing bought from a provider is ever the reason two people
  // merge automatically, and that includes a `verified` xref on one, which
  // `add_identity_fragment` accepts. Core refuses it too (`self_verified:
  // bought_data`); this keeps a scorer change from reopening a pinned merge.
  // CSV and unverified generic rows keep self-verification (ADR 0008).
  if (boughtPair(a, b)) return true;
  if (bd.tier === 'deterministic') {
    // ADR 0008's amendment: two registrations on
    // one per-registration connection, and nothing wider.
    if (bd.rule === 'registration_email') return !sameRegistrationConnection(a, b);
    return bd.rule !== 'verified_email' && bd.rule !== 'self_verified';
  }
  return true;
}

/** Either side is a BYO enrichment result (ADR 0027): bought data. */
function boughtPair(a: Identity, b: Identity): boolean {
  return a.sourceKind === 'enrichment' || b.sourceKind === 'enrichment';
}

function sameRegistrationConnection(a: Identity, b: Identity): boolean {
  return (
    a.perRegistrationIds === true &&
    b.perRegistrationIds === true &&
    a.connectionId === b.connectionId
  );
}

/**
 * Each member's size **in accounts**: every identity is one,
 * except that all of a member's registrations on one per-registration
 * connection are one between them — a regular's ten webinar registrations are
 * one Zoom account for the cluster cap, as they are one registrant for the
 * shared-mailbox cap. `accountUnit` is the same rule for loaded identities.
 * A carrier identity (`carriers.ts`: a correction's or a manual activity's
 * row) is no account at all and is not counted.
 */
async function memberSizes(
  tx: TenantTx,
  memberIds: readonly string[],
  perRegistration: ReadonlySet<string>,
  carriers: ReadonlySet<string>,
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const registrationConnections = [...perRegistration];
  const unit =
    registrationConnections.length === 0
      ? sql<number>`count(*)::int`
      : sql<number>`count(distinct case when ${identities.connectionId} = any(${sql.param(registrationConnections)}::uuid[]) then 'c:' || ${identities.connectionId}::text else 'i:' || ${identities.id}::text end)::int`;
  for (const slice of chunk(memberIds)) {
    const rows = await tx
      .select({ memberId: identities.memberId, n: unit })
      .from(identities)
      .where(
        carriers.size === 0
          ? inSet(identities.memberId, slice, 'uuid')
          : and(
              inSet(identities.memberId, slice, 'uuid'),
              sql`not (${identities.connectionId} = any(${sql.param([...carriers])}::uuid[]))`,
            ),
      )
      .groupBy(identities.memberId);
    for (const r of rows) out.set(r.memberId, r.n);
  }
  return out;
}

/**
 * The activity shape of each identity: first event, active weeks, topic tokens
 * (`@ocmgr/core`'s `activityShape`). Derived per run, never stored — the
 * events are the record and a second copy as observations would grow without
 * bound.
 *
 * The whole history, not the review window: two accounts of one person overlap
 * in the weeks they were *both* around, and on a real workspace that is years
 * of Slack against years of GitHub. `recentActivity` below is a different
 * question — how busy is this account *now* — and keeps its 90 days.
 *
 * `occurred_at` and `ref` only; the payload is never read.
 *
 * **Aggregated in Postgres, not in Node.** The shape of an identity is three
 * small sets — earliest event, distinct active weeks, distinct topic tokens —
 * and every one of them is already a `distinct`. Reading one row per activity
 * event to build them would make the memory cost of `match --all` proportional
 * to the whole event table: a few million Slack messages would materialise
 * a few million `Date` objects and a JS object each, at once, to produce a few
 * hundred integers per person.
 *
 * So the two `distinct`s run where the rows already are:
 *
 *  * one row per (identity, **day**) with that day's earliest timestamp. A day
 *    rather than a week deliberately: it is strictly finer than any bucket
 *    `activityShape` could use, so core stays the only definition of what a
 *    "week" is and this query cannot drift out of step with it. `min()` keeps
 *    the timestamp real, so `first` is exact rather than rounded down to a
 *    boundary — the join-window signal compares actual join dates.
 *  * one row per (identity, **ref**), which is what `topicTokens` dedupes to
 *    anyway.
 *
 * `activityShape` then reduces those representative rows and gets the identical
 * answer. Exported for `activity-shapes.test.ts`, which replays both against
 * the same events and requires them to agree — the same arrangement
 * `persistDiff` has in `@ocmgr/db`.
 */
export async function activityShapes(
  tx: TenantTx,
  ids: readonly string[],
): Promise<Map<string, ActivityShape>> {
  const rows = new Map<string, { occurredAt: Date; ref: string | null }[]>();
  const push = (identityId: string, row: { occurredAt: Date; ref: string | null }) => {
    const list = rows.get(identityId);
    if (list === undefined) rows.set(identityId, [row]);
    else list.push(row);
  };
  for (const slice of chunk(ids)) {
    const days = await tx
      .select({
        identityId: activityEvents.identityId,
        at: sql<Date>`min(${activityEvents.occurredAt})`,
      })
      .from(activityEvents)
      .where(
        and(
          inSet(activityEvents.identityId, slice, 'uuid'),
          sql`${activityEvents.type} not in ${RECORDED_MILESTONE_SQL}`,
        ),
      )
      .groupBy(activityEvents.identityId, sql`date_trunc('day', ${activityEvents.occurredAt})`);
    for (const r of days) push(r.identityId, { occurredAt: r.at, ref: null });

    const refs = await tx
      .select({
        identityId: activityEvents.identityId,
        ref: activityEvents.ref,
        at: sql<Date>`min(${activityEvents.occurredAt})`,
      })
      .from(activityEvents)
      .where(and(inSet(activityEvents.identityId, slice, 'uuid'), isNotNull(activityEvents.ref)))
      .groupBy(activityEvents.identityId, activityEvents.ref);
    for (const r of refs) push(r.identityId, { occurredAt: r.at, ref: r.ref });
  }
  const out = new Map<string, ActivityShape>();
  for (const [id, events] of rows) out.set(id, activityShape(events));
  return out;
}

async function recentActivity(
  tx: TenantTx,
  ids: readonly string[],
  days: number,
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (const slice of chunk(ids)) {
    const rows = await tx
      .select({ identityId: activityEvents.identityId, n: sql<number>`count(*)::int` })
      .from(activityEvents)
      .where(
        and(
          inSet(activityEvents.identityId, slice, 'uuid'),
          sql`${activityEvents.type} not in ${RECORDED_MILESTONE_SQL}`,
          activityWindow(days).includes(activityEvents.occurredAt),
        ),
      )
      .groupBy(activityEvents.identityId);
    for (const r of rows) out.set(r.identityId, r.n);
  }
  return out;
}

type ReviewRow = typeof reviewItems.$inferSelect;

function reviewFromRow(r: ReviewRow): ReviewItem {
  return {
    id: r.id,
    aIdentityId: r.aIdentityId,
    bIdentityId: r.bIdentityId,
    score: r.score,
    logit: r.logit,
    breakdown: r.breakdown as unknown as ScoreBreakdown,
    evidence: r.evidence,
    activityValue: r.activityValue,
    priority: r.priority ?? r.score * r.activityValue,
    status: r.status,
    ...(r.skippedAtScore !== null ? { skippedAtScore: r.skippedAtScore } : {}),
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
}

/** @internal Existing review items for the given pairs, keyed by pair. */
export async function loadReviewItems(
  tx: TenantTx,
  pairs: readonly { a: string; b: string }[],
  exactPairs: boolean,
): Promise<Map<string, ReviewRow>> {
  const wanted = new Set(pairs.map((p) => pairKey(p.a, p.b)));
  const out = new Map<string, ReviewRow>();
  if (exactPairs) {
    // A queued match may need one pair for an account with years of other
    // review history. Read only its candidates' full evidence. Full matching
    // keeps the endpoint scan below: many pairs per endpoint should not
    // multiply its round trips into one query per 500 pairs.
    const unique = new Map(
      pairs.map(({ a, b }) => {
        // Loaded UUIDs are canonical already. Match PostgreSQL's uuid::text
        // for equivalent uppercase inputs too, before building exact keys.
        // The exact-pair key below compares uuid::text, which is always
        // canonical lowercase, with these lowered strings: drop either half and
        // an uppercase id matches nothing, silently. `writeCustomAssertions` in
        // labels.ts relies on the same coupling.
        a = a.toLowerCase();
        b = b.toLowerCase();
        return [pairKey(a, b), a < b ? { a, b } : { a: b, b: a }];
      }),
    );
    for (const slice of chunk([...unique.values()])) {
      const rows = await tx
        .select()
        .from(reviewItems)
        .where(
          and(
            sql`${reviewItems.aIdentityId} = any(${sql.param([...new Set(slice.map(({ a }) => a))])}::uuid[])`,
            sql`${reviewItems.bIdentityId} = any(${sql.param([...new Set(slice.map(({ b }) => b))])}::uuid[])`,
            // VALUES-IN can become a nested-loop semijoin comparing every
            // retained row with every pair when RLS estimates a new tenant at
            // one row. Endpoint guards retain indexed access; the exact keys
            // use PostgreSQL's hashed array membership, excluding cross-pairs.
            sql`(${reviewItems.aIdentityId}::text || ':' || ${reviewItems.bIdentityId}::text)
            = any(${sql.param(slice.map(({ a, b }) => `${a}:${b}`))}::text[])`,
          ),
        );
      for (const row of rows) out.set(pairKey(row.aIdentityId, row.bIdentityId), row);
    }
    return out;
  }
  for (const slice of chunk([...new Set(pairs.map((p) => p.a))])) {
    const rows = await tx
      .select()
      .from(reviewItems)
      .where(inSet(reviewItems.aIdentityId, slice, 'uuid'));
    for (const r of rows) {
      const k = pairKey(r.aIdentityId, r.bIdentityId);
      if (wanted.has(k)) out.set(k, r);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Linking under a savepoint
// ---------------------------------------------------------------------------

function isNegatedError(err: unknown): boolean {
  for (let e: unknown = err; e instanceof Error; e = e.cause) {
    if (/negative assertion/i.test(e.message)) return true;
  }
  return false;
}

function linkEvidence(bd: ScoreBreakdown): Record<string, unknown> {
  return {
    p: bd.p,
    tier: bd.tier,
    ...(bd.rule !== undefined ? { rule: bd.rule } : {}),
    anchors: bd.anchors,
    evidence: bd.evidence,
    // The gate and the guards are why the decision is what it is when `p` alone
    // would have said otherwise; `explain_link` reads them back off the link.
    gate: bd.gate,
    guards: bd.guards,
    forcedReview: bd.forcedReview,
    signals: bd.signals
      .filter((s) => s.outcome !== 'missing')
      .map((s) => ({
        signal: s.signal,
        ...(s.variant !== undefined ? { variant: s.variant } : {}),
        outcome: s.outcome,
        weight: s.weight,
      })),
  };
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

interface Scored {
  a: string;
  b: string;
  bd: ScoreBreakdown;
}

export async function matchIdentities(
  tx: TenantTx,
  scope: IdentityScope,
  options: MatchOptions = {},
): Promise<MatchReport> {
  return withSpan('match.pass', 'INTERNAL', { 'match.operation': 'pass' }, async (span) => {
    const timer = tracingEnabled() || options.onTiming ? new MatchTimer() : undefined;
    let report: MatchReport | undefined;
    try {
      // The matcher mutex orders decisions; ingest only contends on member rows.
      if (options.tryMatcherLock) {
        if (!(await tryLockMatcher(tx))) throw new MatcherBusyError();
      } else await lockMatcher(tx);
      report = await matchPass(tx, scope, options, undefined, timer);
      span.setAttribute('match.scoped', report.scoped);
      span.setAttribute('match.identities', report.identities);
      span.setAttribute('match.links', report.links.total);
      return report;
    } catch (error) {
      if (error instanceof MatcherBusyError) {
        span.setAttribute('outcome', 'deferred');
        span.markClientError();
      }
      throw error;
    } finally {
      if (timer) {
        const timing = timer.finish();
        for (const [phase, ms] of Object.entries(timing))
          span.setAttribute(`match.${phase}.ms`, ms);
        options.onTiming?.(timing, report);
      }
    }
  });
}

/** Lock the given identities' members in UUID order, in one statement, then
 * re-read their ownership. A large match --all still binds a single array. */
async function lockMatchMembers(tx: TenantTx, loaded: readonly Identity[]): Promise<boolean> {
  if (!loaded.length) return false;
  const owners = new Map(loaded.map((i) => [i.id, i.memberId ?? i.id]));
  const held = new Set(owners.values());
  await lockMembers(tx, [...held], 'update');
  const ownership = await tx
    .select({ id: identities.id, memberId: identities.memberId })
    .from(identities)
    .where(sql`${identities.id} = any(${sql.param([...owners.keys()])}::uuid[])`);
  if (ownership.length !== owners.size || ownership.some((i) => !held.has(i.memberId)))
    throw new Error('Matcher ownership changed outside its locked member set');
  return ownership.some((i) => owners.get(i.id) !== i.memberId);
}

async function matchPass(
  tx: TenantTx,
  scope: IdentityScope,
  options: MatchOptions,
  lockedScope?: readonly string[],
  timer?: MatchTimer,
): Promise<MatchReport> {
  timer?.phase('scoped_load');
  // Keys built by another normaliser are never scored: a stale count makes a
  // common value look rare. The rebuild is paged work of its own
  // (`rebuildStaleKeys`, the `keys.rebuild` job), never this transaction's;
  // here it is three index probes.
  if (options.allowStaleKeys !== true && options.keysChecked !== true) await assertKeysCurrent(tx);
  const cfg = options.scoring ?? DEFAULT_SCORING;
  const actor: Actor = options.actor ?? { type: 'system' };
  const windowDays = options.activityWindowDays ?? 90;

  // -- load -----------------------------------------------------------------
  // Lowercased, because every id read back from Postgres is: the `::uuid` cast
  // finds an uppercase id's neighbourhood, and `scoped.has` would then match
  // none of it, so the run would find nothing and say so with exit 0.
  const scoped = scope === 'all' ? null : new Set(scope.map((id) => id.toLowerCase()));
  let loadScope: IdentityScope;
  let repaired = false;
  if (lockedScope) {
    // Repairs write under member locks. Never expand the decision to new
    // identities that arrived during the optimistic read.
    if (scoped !== null)
      await repairScopedKeyless(
        tx,
        lockedScope.filter((id) => scoped.has(id)),
      );
    loadScope = [...lockedScope];
  } else if (scoped === null) loadScope = 'all';
  else {
    // A rare keyless account can beat startup repair. Discover its neighbours
    // using repaired keys, then undo those writes before acquiring member rows:
    // no key-count row lock may precede the complete ordered member lock set.
    const seeds = [...scoped];
    const keyless = await scopedKeylessIds(tx, seeds);
    repaired = keyless.length > 0;
    if (repaired) {
      await tx.execute(sql`savepoint matcher_discovery`);
      try {
        await rebuildKeys(tx, keyless);
        loadScope = [...(await neighbourhood(tx, seeds))];
      } finally {
        await tx.execute(sql`rollback to savepoint matcher_discovery`);
        await tx.execute(sql`release savepoint matcher_discovery`);
      }
    } else {
      loadScope = [...(await neighbourhood(tx, seeds))];
    }
    loadScope = [...new Set([...loadScope, ...(await sameSlackAccounts(tx, seeds))])];
  }
  let loaded = await loadIdentities(tx, loadScope);
  if (lockedScope) {
    // An indexed re-read need not return the optimistic scan's order.
    const refreshed = new Map(loaded.map((identity) => [identity.id, identity]));
    loaded = lockedScope.flatMap((id) => {
      const identity = refreshed.get(id);
      return identity ? [identity] : [];
    });
  }
  if (repaired) {
    // The temporary keys have been rolled back. Score once with the real repair.
    timer?.phase('member_locking');
    await lockMatchMembers(tx, loaded);
    return matchPass(
      tx,
      scope,
      options,
      loaded.map((i) => i.id),
      timer,
    );
  }
  // Erasure preserves account rows. An old version cleared their blocking keys
  // in a second transaction, which a restart could skip, and a twin can gain
  // keys again. Neither may let the automatic matcher move identities off their erased member and remove the
  // protection that manual merges and splits also preserve. (A returning
  // account cannot add fresh observations: the source-identity tombstone drops
  // them at ingest, and a returning person arrives under a new external ID as a
  // new member — ADR 0016.)
  const erasedMembers = await erasedGraphMembers(
    tx,
    loaded.flatMap((identity) => (identity.memberId === undefined ? [] : [identity.memberId])),
  );
  // A redacted source twin can remain on a live holder. Its old keys survive
  // until derived cleanup and GitHub's retained external ID is still a self
  // reference to scoring; neither may authorize a fresh match after erasure.
  const erasedTwins = await erasedTwinIdentities(
    tx,
    loaded.map((identity) => identity.id),
  );
  const matchable = loaded.filter(
    (identity) =>
      !erasedTwins.has(identity.id) &&
      (identity.memberId === undefined || !erasedMembers.has(identity.memberId)),
  );
  const byId = new Map<string, Identity>(loaded.map((i) => [i.id, i]));
  const ids = loaded.map((i) => i.id);
  const keys = await loadKeys(tx, ids);
  const counts = await loadCounts(tx, scope === 'all' ? 'all' : keys);
  const negatives = await loadNegatives(
    tx,
    scope === 'all' ? 'all' : loaded.map((identity) => identity.memberId ?? identity.id),
    loaded.length,
  );
  const readings = await connectionReadings(tx);
  const carriers = new Set(await carrierConnectionIds(tx));
  const loadedUnits = accountUnitsPerMember(loaded, carriers);
  const sizes =
    scope === 'all' && lockedScope === undefined
      ? loadedUnits
      : await memberSizes(
          tx,
          [...new Set(loaded.map((i) => i.memberId ?? i.id))],
          readings.perRegistration,
          carriers,
        );

  const shapes = await activityShapes(tx, ids);

  // Per population and per *account*, not per source kind and not per identity
  // row: a second Slack workspace must not spend the first one's
  // headroom, and one workspace read by two connections must not spend its own.
  // The harness scores the fixture through the same function, so the guard
  // cannot mean two things.
  //
  // On a full run `loaded` is the workspace and this is exact. On a scoped one
  // it is a blocking neighbourhood, which can hold fewer accounts than the
  // workspace does — an undercount, and an undercount admits the deterministic
  // link the guard exists to refuse. So a scoped run asks the
  // database for the same counts over the whole workspace and takes the larger
  // of the two per address; see `emailCountsFromDb` for what each covers.
  const emailCounts = emailSourceCounts(loaded);
  // A full pass that reloaded its original identity set must still count new
  // accounts in population guards, even though they cannot join this decision.
  if (scoped !== null || lockedScope !== undefined) {
    const fromDb = await emailCountsFromDb(
      tx,
      keys,
      readings.populations,
      readings.perRegistration,
    );
    for (const [esk, n] of fromDb) {
      if (n > (emailCounts.get(esk) ?? 0)) emailCounts.set(esk, n);
    }
  }

  const report: MatchReport = {
    scope: scoped === null ? 'all' : 'identities',
    scoped: scoped === null ? loaded.length : scoped.size,
    identities: loaded.length,
    candidates: 0,
    negated: 0,
    dropped: 0,
    droppedByKind: {},
    scored: { auto: 0, review: 0, ignore: 0 },
    links: { total: 0, byMethod: {}, redundant: 0, forcedToReview: 0, blockedByNegative: 0 },
    review: { created: 0, updated: 0, reopened: 0, kept: 0, linked: 0, stale: 0 },
    mergedMembers: [],
  };

  timer?.phase('candidate_scoring');

  // -- clusters as the database has them ------------------------------------
  // Core's `ClusterIndex` tracks membership as links land: `sameCluster` for the
  // redundancy check, `clusterSize` for the size gate, and `memberIdsOf` for the
  // member ids a cluster has answered to (its current one plus every member
  // merged into it), which is what member-level negative assertions key on.
  const ix = new ClusterIndex();
  for (const i of loaded) ix.add({ id: i.id, memberId: i.memberId ?? i.id });

  // Negative assertions at member level, keyed by database member id, so a
  // partner outside the loaded neighbourhood still blocks its whole member.
  const negByMember = new Map<string, Set<string>>();
  for (const n of negatives) {
    for (const [x, y] of [
      [n.aMemberId, n.bMemberId],
      [n.bMemberId, n.aMemberId],
    ] as const) {
      const set = negByMember.get(x);
      if (set === undefined) negByMember.set(x, new Set([y]));
      else set.add(y);
    }
  }
  const memberBlocked = (a: string, b: string): boolean => {
    const ma = ix.memberIdsOf(a);
    const mb = ix.memberIdsOf(b);
    const [small, other] = ma.length <= mb.length ? [ma, new Set(mb)] : [mb, new Set(ma)];
    for (const m of small) {
      const partners = negByMember.get(m);
      if (partners === undefined) continue;
      for (const y of partners) if (other.has(y)) return true;
    }
    return false;
  };

  // -- candidates -----------------------------------------------------------
  const cand = candidatePairs(matchable, [...keys, ...slackAccountKeys(matchable)], counts, {
    negatives,
  });
  const inScope =
    scoped === null ? cand.pairs : cand.pairs.filter((p) => scoped.has(p.a) || scoped.has(p.b));
  const pairs = inScope.filter((p) => {
    if (!memberBlocked(p.a, p.b)) return true;
    report.negated += 1;
    return false;
  });
  report.candidates = pairs.length;
  report.dropped = cand.dropped.length;
  for (const d of cand.dropped) {
    report.droppedByKind[d.kind] = (report.droppedByKind[d.kind] ?? 0) + 1;
  }

  // -- score ----------------------------------------------------------------
  // Identities outside the loaded set still count towards cluster size. Keyed by
  // database member id: a merge unions both sides' member ids into one alias
  // set, so summing over `memberIdsOf` adds each member's absentees exactly once.
  //
  // In accounts, not identity rows: a member's registrations on
  // one per-registration connection count once, here and in `memberSizes`. With
  // no such identity loaded this is `ix.clusterSize`.
  const extra = new Map<string, number>();
  for (const [m, here] of loadedUnits) {
    extra.set(m, Math.max(0, (sizes.get(m) ?? here) - here));
  }
  const anyRegistration = loaded.some((i) => i.perRegistrationIds === true);
  const anyUnit = anyRegistration || loaded.some((i) => carriers.has(i.connectionId));
  const clusterSize = (id: string): number => {
    let n = anyUnit
      ? new Set(
          ix.clusterOf(id).flatMap((x) => {
            const unit = accountUnit(byId.get(x), x, carriers);
            return unit === undefined ? [] : [unit];
          }),
        ).size
      : ix.clusterSize(id);
    for (const m of ix.memberIdsOf(id)) n += extra.get(m) ?? 0;
    // A side made only of carriers is still one side.
    return Math.max(1, n);
  };

  const ctx: ScoringContext = {
    keyCounts: counts,
    emailSourceCounts: emailCounts,
    employerDomains: await employerDomainsFromDb(tx, candidateSiteDomains(matchable)),
    activity: shapes,
    // Computed over the identities this run loaded. For `match.full` that is
    // the workspace and the shares are exact. For `match.identity` it is one
    // blocking neighbourhood, so a share can read far too high — which fails
    // in the safe direction: an inflated share suppresses the `joined` weight
    // and sends the pair to review, rather than admitting a mass-import date
    // as evidence. The nightly full run is what prices the window properly.
    joinWindowShare: joinWindowShares(loaded, shapes),
  };
  // Preflight the proposed registration components before making any links.
  // Otherwise the first nameless edge commits before a later edge reveals the
  // conflicting people. Include whole persisted members, even outside scope.
  const registrationMembers = new Map<string, Identity[]>();
  if (anyRegistration) {
    const memberIds = [...new Set(loaded.map((i) => i.memberId ?? i.id))];
    const missing: string[] = [];
    for (const batch of chunk(memberIds)) {
      const rows = await tx
        .select({ id: identities.id })
        .from(identities)
        .where(inSet(identities.memberId, batch, 'uuid'));
      missing.push(...rows.filter((r) => !byId.has(r.id)).map((r) => r.id));
    }
    for (const i of [...loaded, ...(await loadIdentities(tx, missing))]) {
      if (!i.perRegistrationIds) continue;
      const member = i.memberId ?? i.id;
      const group = registrationMembers.get(member) ?? [];
      group.push(i);
      registrationMembers.set(member, group);
    }
  }
  const proposed = new Map<string, Set<string>>();
  for (const p of anyRegistration ? cand.pairs : []) {
    const a = byId.get(p.a);
    const b = byId.get(p.b);
    if (!a || !b || memberBlocked(p.a, p.b)) continue;
    if (scorePair(a, b, ctx, cfg).rule !== 'registration_email') continue;
    const ma = a.memberId ?? a.id;
    const mb = b.memberId ?? b.id;
    const group = new Set([ma, mb, ...(proposed.get(ma) ?? []), ...(proposed.get(mb) ?? [])]);
    for (const m of group) proposed.set(m, group);
  }
  const namesAgree = (members: Iterable<string>): boolean => {
    const registrants = [...new Set(members)].flatMap((m) => registrationMembers.get(m) ?? []);
    return registrants.every((a, n) =>
      registrants.slice(n + 1).every((b) => registrationNamesAgree(a, b, cfg)),
    );
  };
  const registrationSafe = (a: string, b: string): boolean => {
    const members = [...ix.memberIdsOf(a), ...ix.memberIdsOf(b)];
    return namesAgree(members.flatMap((m) => [...(proposed.get(m) ?? [m])]));
  };

  const autos: Scored[] = [];
  const reviews: Scored[] = [];
  const ignored: Scored[] = [];
  for (const p of pairs) {
    const a = byId.get(p.a);
    const b = byId.get(p.b);
    if (a === undefined || b === undefined) continue;
    const bd = scorePair(a, b, ctx, cfg);
    if (bd.decision === 'auto') autos.push({ a: p.a, b: p.b, bd });
    else if (bd.decision === 'review') reviews.push({ a: p.a, b: p.b, bd });
    else ignored.push({ a: p.a, b: p.b, bd });
  }
  report.scored = { auto: autos.length, review: reviews.length, ignore: ignored.length };

  // Lock only the members this pass can write: both sides of every pair it
  // will link or queue for review. Ignored pairs and the rest of the
  // neighbourhood are read-only, so ingest about those people never waits on
  // a match (ADR 0053). A pass with nothing to write locks nothing.
  const touched = new Set<string>();
  for (const s of [...autos, ...reviews]) {
    touched.add(s.a);
    touched.add(s.b);
  }
  timer?.phase('member_locking');
  if (
    lockedScope === undefined &&
    (await lockMatchMembers(
      tx,
      loaded.filter((i) => touched.has(i.id)),
    ))
  )
    return matchPass(tx, scope, options, ids, timer);

  timer?.phase('auto_link');
  // After the last lock: a merge comes after the changes that it waited for.
  const now = options.now ?? (await clockNow(tx));
  const nowIso = now.toISOString();

  // -- auto-link pass -------------------------------------------------------
  // Ties break on what the data says about each side, not on its id. Every
  // deterministic rule scores the same `p`, and the pairs applied first are
  // credited while redundant pairs are skipped. Random UUID ordering would
  // credit different rules on each ingest of the same data; source ordering
  // keeps that attribution deterministic.
  const applyKey = new Map(loaded.map((i) => [i.id, stableIdentityKey(i)]));
  const pairApplyKey = (s: Scored): string => {
    const ka = applyKey.get(s.a) ?? s.a;
    const kb = applyKey.get(s.b) ?? s.b;
    return compareStrings(ka, kb) <= 0 ? `${ka}\u0001${kb}` : `${kb}\u0001${ka}`;
  };
  const autoOrder = new Map(autos.map((s) => [s, pairApplyKey(s)]));
  autos.sort((x, y) => {
    if (x.bd.tier !== y.bd.tier) return x.bd.tier === 'deterministic' ? -1 : 1;
    if (x.bd.pinned !== y.bd.pinned) return x.bd.pinned ? -1 : 1;
    return (
      y.bd.p - x.bd.p ||
      compareStrings(autoOrder.get(x) as string, autoOrder.get(y) as string) ||
      compareStrings(x.a, y.a) ||
      compareStrings(x.b, y.b)
    );
  });
  // Migration history cannot become a verified native-account claim, even when
  // a later terminal match --all runs outside the migration worker.
  const migrationConnections = new Set(
    (
      await tx.selectDistinct({ id: schema.migrationRuns.connectionId }).from(schema.migrationRuns)
    ).map((r) => r.id),
  );
  const linkedPairs: Scored[] = [];
  /** Outbound events this pass owes: the merges it made, and the items it opened. */
  const merged: { survivor: string; loser: string; method: string; linkId?: string }[] = [];
  const createdReviewItems: ReviewCreatedEventInput[] = [];
  const segmentChanges: MergedSegmentChange[] = [];
  const tagChanges: MergedTagChange[] = [];
  for (const s of autos) {
    if (ix.sameCluster(s.a, s.b)) {
      report.links.redundant += 1;
      continue;
    }
    if (memberBlocked(s.a, s.b)) {
      report.links.blockedByNegative += 1;
      continue;
    }
    const ia = byId.get(s.a) as Identity;
    const ib = byId.get(s.b) as Identity;
    const sa = clusterSize(s.a);
    const sb = clusterSize(s.b);
    let bd = s.bd;
    if (sa > 1 || sb > 1) {
      bd = scorePair(ia, ib, { ...ctx, clusterSizeA: sa, clusterSizeB: sb }, cfg);
    }
    if (
      bd.decision === 'auto' &&
      (migrationConnections.has(ia.connectionId) ||
        migrationConnections.has(ib.connectionId) ||
        policyForbidsAutoLink(ia, ib, bd))
    ) {
      bd = {
        ...bd,
        decision: 'review',
        forcedReview: [
          ...bd.forcedReview,
          migrationConnections.has(ia.connectionId) || migrationConnections.has(ib.connectionId)
            ? 'engine: migration requires review'
            : boughtPair(ia, ib)
              ? 'engine: adr-0027 bought data'
              : 'engine: adr-0008 csv/generic source',
        ],
        evidence: [
          ...bd.evidence,
          migrationConnections.has(ia.connectionId) || migrationConnections.has(ib.connectionId)
            ? 'forced to review: imported Common Room account association'
            : boughtPair(ia, ib)
              ? 'forced to review: a bought enrichment result never merges automatically'
              : 'forced to review: CSV/generic rows only link on a verified email',
        ],
      };
    }
    if (bd.rule === 'registration_email' && !registrationSafe(s.a, s.b)) {
      bd = {
        ...bd,
        decision: 'review',
        forcedReview: [...bd.forcedReview, 'registration_email: component names differ'],
        evidence: [...bd.evidence, 'named registrants in the proposed components disagree'],
      };
    }
    if (bd.decision !== 'auto') {
      report.links.forcedToReview += 1;
      reviews.push({ a: s.a, b: s.b, bd });
      continue;
    }
    const method: LinkMethod =
      bd.tier === 'deterministic' ? `deterministic:${bd.rule ?? 'unknown'}` : 'probabilistic';
    let linkId: string | null;
    let alreadyLinked = false;
    let pendingSegmentChanges: MergedSegmentChange[] = [];
    let pendingTagChanges: MergedTagChange[] = [];
    try {
      linkId = await tx.transaction(async (sp) => {
        const inner = Object.assign(sp, { workspaceId: tx.workspaceId }) as TenantTx;
        const applied = await link(inner, s.a, s.b, {
          confidence: bd.p,
          method,
          evidence: linkEvidence(bd),
          deferReviewClosure: true,
          memberRowsLocked: true,
          createdBy: actor,
          pinned: bd.pinned,
          now,
        });
        // Another transaction linked this pair while this one was waiting for
        // the workspace lock (two `match.identity` jobs, one per side). The
        // in-memory index below is told the same thing, so the rest of the
        // pass sees the merged cluster; the report counts a link it did not
        // make as redundant rather than as its own.
        if (applied.redundant === true) alreadyLinked = true;
        pendingSegmentChanges = applied.segmentChanges ?? [];
        pendingTagChanges = applied.tagChanges ?? [];
        /*
         * `member.merged` (ADR 0017) for the automatic half of merging.
         *
         * The cluster mutation already reports which member survived and which
         * did not, so this costs no read: `applied.events` is the same list the
         * audit rows are written from. They are collected rather than recorded
         * here because a `match --all` applies thousands of links and the
         * events are folded and written once at the end of the pass — see
         * `recordMembersMerged`.
         */
        for (const event of applied.events) {
          if (event.type !== 'member.merged') continue;
          merged.push({
            survivor: event.survivor,
            loser: event.loser,
            method,
            linkId: applied.linkId,
          });
        }
        return applied.linkId;
      });
    } catch (err) {
      if (!isNegatedError(err)) throw err;
      linkId = null;
    }
    if (linkId === null) {
      report.links.blockedByNegative += 1;
      continue;
    }
    // Collect only after the savepoint succeeds; a rolled-back link owes no events.
    tagChanges.push(...pendingTagChanges);
    for (const change of pendingSegmentChanges) segmentChanges.push(change);
    // Mirror the write into the in-memory index under the id the database
    // minted, so the next pair sees the merged cluster (and its size).
    const [x, y] = compareStrings(s.a, s.b) <= 0 ? [s.a, s.b] : [s.b, s.a];
    ix.link(
      {
        id: linkId,
        aIdentityId: x,
        bIdentityId: y,
        confidence: bd.p,
        method,
        evidence: {},
        createdBy: actor,
        pinned: bd.pinned,
      },
      { now: nowIso },
    );
    if (alreadyLinked) {
      report.links.redundant += 1;
      continue;
    }
    report.links.total += 1;
    report.links.byMethod[method] = (report.links.byMethod[method] ?? 0) + 1;
    linkedPairs.push({ a: s.a, b: s.b, bd });
  }

  timer?.phase('review_items');

  // -- review items ---------------------------------------------------------
  const wanted = new Map<string, Scored>();
  for (const r of reviews) wanted.set(pairKey(r.a, r.b), r);
  const existing = await loadReviewItems(
    tx,
    [...reviews, ...linkedPairs, ...ignored],
    scoped !== null,
  );
  const involved = new Set<string>();
  for (const r of reviews) {
    involved.add(r.a);
    involved.add(r.b);
  }
  const activity = await recentActivity(tx, [...involved], windowDays);

  const linkedReviewIds: string[] = [];
  const reviewCreates: ReviewItem[] = [];
  const reviewUpdates: { id: string; item: ReviewItem }[] = [];
  /** Items a person had decided, put back in the queue by this pass. */
  const reopenedDecisions: { row: ReviewRow; item: ReviewItem }[] = [];
  for (const [k, s] of wanted) {
    const row = existing.get(k);
    if (ix.sameCluster(s.a, s.b)) {
      // Linked during this pass (or already co-membered): nothing to review.
      if (row !== undefined && (row.status === 'open' || row.status === 'skipped')) {
        linkedReviewIds.push(row.id);
        report.review.linked += 1;
      }
      continue;
    }
    const outcome = upsertReviewItem({
      aIdentityId: s.a,
      bIdentityId: s.b,
      breakdown: s.bd,
      activityA90d: activity.get(s.a) ?? 0,
      activityB90d: activity.get(s.b) ?? 0,
      ...(row !== undefined ? { existing: reviewFromRow(row) } : {}),
      now: nowIso,
    });
    const item = outcome.item;
    if (outcome.action === 'create') {
      reviewCreates.push(item);
      report.review.created += 1;
    } else if (outcome.action === 'update' || outcome.action === 'reopen') {
      if (row === undefined) throw new Error('review update requires an existing item');
      reviewUpdates.push({ id: row.id, item });
      if (outcome.action === 'update') report.review.updated += 1;
      else report.review.reopened += 1;
      if (outcome.action === 'reopen' && (row.status === 'accepted' || row.status === 'rejected'))
        reopenedDecisions.push({ row, item });
    } else {
      report.review.kept += 1;
    }
  }

  // The workspace lock protects these independent pair decisions from manual
  // changes. Persist bounded batches without changing core's skip/reopen rules.
  for (const slice of chunk(reviewCreates)) {
    const created = await tx
      .insert(reviewItems)
      .values(
        slice.map((item) => ({
          aIdentityId: item.aIdentityId,
          bIdentityId: item.bIdentityId,
          score: item.score,
          logit: item.logit,
          breakdown: item.breakdown as unknown as Record<string, unknown>,
          evidence: item.evidence,
          activityValue: item.activityValue,
          status: 'open' as const,
          createdAt: now,
          updatedAt: now,
        })),
      )
      .returning({ id: reviewItems.id, a: reviewItems.aIdentityId, b: reviewItems.bIdentityId });
    const idsByPair = new Map(created.map((row) => [pairKey(row.a, row.b), row.id]));
    // RETURNING order is not a contract. Keep creation events in candidate
    // order, and emit them only for new questions, never score updates.
    for (const item of slice) {
      const id = idsByPair.get(pairKey(item.aIdentityId, item.bIdentityId));
      if (id === undefined) throw new Error('review insert did not return its pair');
      createdReviewItems.push({
        reviewItemId: id,
        aIdentityId: item.aIdentityId,
        bIdentityId: item.bIdentityId,
        score: item.score,
      });
    }
  }
  for (const slice of chunk(reviewUpdates)) {
    await tx.execute(sql`
      update ${reviewItems} r
      set score=v.score, logit=v.logit, breakdown=v.breakdown, evidence=v.evidence,
          activity_value=v.activity_value, status='open', skipped_at_score=null,
          updated_at=${now}::timestamptz
      from (values ${sql.join(
        slice.map(
          ({ id, item }) => sql`(
        ${id}::uuid, ${item.score}::double precision, ${item.logit}::double precision,
        ${JSON.stringify(item.breakdown)}::jsonb, ${JSON.stringify(item.evidence)}::jsonb,
        ${item.activityValue}::double precision
      )`,
        ),
        sql`, `,
      )}) v(id,score,logit,breakdown,evidence,activity_value)
      where r.id=v.id
    `);
  }
  /*
   * A person's merge or "not the same" put back in the queue is a change to
   * their decision, so it is written down beside it rather than only on the
   * row: the row's status and evidence move on with the next re-score, while
   * the `review.decided` row and `match_decisions` keep who decided and why,
   * and this one says when the matcher asked again and from what score.
   */
  for (const slice of chunk(reopenedDecisions)) {
    await tx.insert(schema.auditEvents).values(
      slice.map(({ row, item }) => ({
        actorType: actor.type,
        actorId: actor.id ?? null,
        action: 'review.reopened',
        subjects: {
          reviewItemId: row.id,
          aIdentityId: row.aIdentityId,
          bIdentityId: row.bIdentityId,
        },
        before: { status: row.status, score: row.score },
        after: { status: 'open', score: item.score },
        reason: item.evidence[0] ?? null,
        createdAt: now,
      })),
    );
  }

  // Pairs linked this pass close their open item; pairs that fell out of the
  // review band go stale. Candidate pairs are unique and these score branches
  // are disjoint, so each row has at most one transition in this phase.
  for (const s of linkedPairs) {
    const row = existing.get(pairKey(s.a, s.b));
    if (row === undefined || (row.status !== 'open' && row.status !== 'skipped')) continue;
    linkedReviewIds.push(row.id);
    report.review.linked += 1;
  }
  for (const slice of chunk(linkedReviewIds)) {
    await tx
      .update(reviewItems)
      .set({ status: 'linked', updatedAt: now })
      .where(inSet(reviewItems.id, slice, 'uuid'));
  }
  const staleReviews: { id: string; evidence: string[] }[] = [];
  for (const s of ignored) {
    const row = existing.get(pairKey(s.a, s.b));
    if (row === undefined || row.status !== 'open') continue;
    staleReviews.push({
      id: row.id,
      evidence: [`stale: score fell to ${s.bd.p.toFixed(2)}`, ...row.evidence],
    });
    report.review.stale += 1;
  }
  for (const slice of chunk(staleReviews)) {
    await tx.execute(sql`
      update ${reviewItems} r set status='stale', updated_at=${now}::timestamptz,
        evidence=v.evidence
      from (values ${sql.join(
        slice.map((row) => sql`(${row.id}::uuid,${JSON.stringify(row.evidence)}::jsonb)`),
        sql`, `,
      )}) v(id,evidence)
      where r.id=v.id
    `);
  }

  // Pairs that became co-membered by any other path (a user accept, an undo,
  // an import) are no longer candidates, so the loops above never see their
  // items; close them from the database's view of membership.
  report.review.linked += await closeCoMemberedItems(tx, scoped === null ? 'all' : ids, now);

  timer?.phase('judgment_pairs');

  /*
   * -- shadow judgments (ADR 0035) -----------------------------------------
   *
   * Every pair that stayed in the review band, and every pair the gate linked:
   * the grey area a person has to answer, and the automatic decisions a veto
   * would one day be asked about. Nothing here reads the answer — it is stored,
   * with the hash of the evidence it was about, and that is all.
   *
   * Three things this must never do, and the shape that stops each: it must not
   * fail a match (`runShadowJudgments` never throws), it must not **stall** one
   * — which is why nothing here talks to anybody, and the pairs are handed to
   * the caller to ask about once this transaction has committed —
   * and it must not do *anything at all* with the setting off (one settings
   * read, and only for a caller that asked). A pair nobody asked about is
   * simply absent.
   *
   * Best first, because a run that reaches its budget should have asked about
   * the pairs a reviewer will see at the top of the queue. All of them, not the
   * first budget's worth: whether a pair needs asking at all is only known once
   * its stored answer has been compared, which happens after the commit.
   */
  if (options.onJudgmentPairs !== undefined) {
    const byScore = (x: Scored, y: Scored): number =>
      y.bd.p - x.bd.p || compareStrings(x.a, y.a) || compareStrings(x.b, y.b);
    const judgmentPairs: ShadowPair[] = [
      ...[...wanted.values()].filter((s) => !ix.sameCluster(s.a, s.b)).sort(byScore),
      ...[...linkedPairs].sort(byScore),
    ].map((s) => ({ a: s.a, b: s.b, breakdown: s.bd }));
    if (judgmentPairs.length > 0 && (await judgmentEnabled(tx))) {
      options.onJudgmentPairs(judgmentPairs);
    }
  }

  timer?.phase('outbound_events');

  // -- outbound events (ADR 0017) -------------------------------------------
  // At the end, in two inserts, and in this transaction: the merges this pass
  // applied and the questions it could not answer. Both were collected above
  // rather than written as they happened, because a `match --all` on a real
  // community is thousands of each and a round trip apiece would cost more
  // than the matching.
  await recordMergedSegmentChanges(tx, segmentChanges);
  await recordMergedTagChanges(tx, tagChanges);
  await evaluateMatchedFollowUps(tx, mergeFollowUps(segmentChanges, merged), now);
  await recordMembersMerged(tx, merged, now);
  await recordReviewItemsCreated(tx, createdReviewItems, now);
  report.mergedMembers = [...new Set(merged.flatMap((m) => [m.survivor, m.loser]))];

  // The queued and synchronous paths share this committed completion marker.
  for (const slice of chunk(scoped === null ? ids : [...scoped])) {
    await tx
      .update(identities)
      .set({ initialMatchedAt: sql`coalesce(${identities.initialMatchedAt}, clock_timestamp())` })
      .where(and(inSet(identities.id, slice, 'uuid'), isNull(identities.initialMatchedAt)));
  }
  return report;
}

/**
 * Close open/skipped items whose two identities are already in one member.
 *
 * The alias objects `alias(identities, 'ra')` cannot be used here: interpolated
 * into a raw `sql` fragment they render as the bare alias name, producing
 * `from "ra", "rb"` without defining either relation. Spell aliases in FROM.
 *
 * Two scalar subqueries keep the lookups on primary keys whatever the planner
 * believes. Postgres can flatten an `exists` into a semi-join and, with stale
 * tenant statistics, scan every identity twice per review item. A scalar
 * subquery cannot be pulled up into a join. Naming workspace and id uses
 * `identities_workspace_id_id_key`: two probes per item even with bad estimates.
 */
async function closeCoMemberedItems(
  tx: TenantTx,
  scope: IdentityScope,
  now: Date,
): Promise<number> {
  const coMembered = sql`${reviewItems.status} in ('open', 'skipped')
    and (select ra.member_id from ${identities} ra
         where ra.workspace_id = ${reviewItems.workspaceId} and ra.id = ${reviewItems.aIdentityId})
      = (select rb.member_id from ${identities} rb
         where rb.workspace_id = ${reviewItems.workspaceId} and rb.id = ${reviewItems.bIdentityId})`;
  let closed = 0;
  const slices = scope === 'all' ? [null] : chunk(scope);
  for (const slice of slices) {
    const rows = await tx
      .update(reviewItems)
      .set({ status: 'linked', updatedAt: now })
      .where(
        slice === null
          ? coMembered
          : and(
              coMembered,
              or(
                inSet(reviewItems.aIdentityId, slice, 'uuid'),
                inSet(reviewItems.bIdentityId, slice, 'uuid'),
              ),
            ),
      )
      .returning({ id: reviewItems.id });
    closed += rows.length;
  }
  return closed;
}

/**
 * An identity's place in the auto-link order: its source and its id there,
 * which are the same on every ingest of the same data, then its population
 * (the connection unless one was pinned) and its row id. The last two only
 * separate one account read by two connections of the same kind; a
 * connection is a long-lived row, so even that order holds from one match
 * of a workspace to the next.
 */
function stableIdentityKey(identity: Identity): string {
  return [
    identity.sourceKind,
    identity.externalId,
    identity.populationKey ?? identity.connectionId,
    identity.id,
  ].join('\u0000');
}

/**
 * The account an identity is for the cluster cap: itself, or — on a
 * per-registration connection — that connection, so one person's registrations
 * there are one account. `memberSizes` is the same rule in SQL.
 * A carrier is no account (`undefined`): a correction or a manual activity must
 * not spend the person's headroom.
 */
function accountUnit(
  identity: Identity | undefined,
  id: string,
  carriers: ReadonlySet<string>,
): string | undefined {
  if (identity !== undefined && carriers.has(identity.connectionId)) return undefined;
  return identity?.perRegistrationIds === true ? `c:${identity.connectionId}` : `i:${id}`;
}

/** Loaded identities' accounts per member (`accountUnit`), keyed like `memberSizes`. */
function accountUnitsPerMember(
  loaded: readonly Identity[],
  carriers: ReadonlySet<string>,
): Map<string, number> {
  const units = new Map<string, Set<string>>();
  for (const i of loaded) {
    const m = i.memberId ?? i.id;
    const unit = accountUnit(i, i.id, carriers);
    const set = units.get(m) ?? new Set<string>();
    if (unit !== undefined) set.add(unit);
    units.set(m, set);
  }
  return new Map([...units].map(([m, set]) => [m, set.size]));
}
