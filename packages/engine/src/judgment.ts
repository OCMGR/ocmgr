/**
 * The judgment layer's engine half (ADR 0035): the provider, the cap, the
 * shadow rows, and Phase A's evaluation.
 *
 * Three rules hold everywhere in this file.
 *
 * **Off is off.** No instance key, zero allowance or a workspace opt-out means no provider is constructed, no state is
 * assembled and no row is written. `judgmentProviderFor` returns `null` after
 * one settings read, and every caller treats that as "there is nothing to do".
 *
 * **An outage is silence, not a failure.** `runShadowJudgments` never throws:
 * a provider that is down, rate-limited or slow leaves the pairs unjudged, and
 * the match it followed finishes — and has already committed — exactly as it
 * would have. It also holds no transaction across a round trip, which is the
 * other half of the same rule: a provider that is *slow* must not stall a
 * match either.
 *
 * **Nothing acts on a judgment.** Rows are written and read back; no gate, no
 * weight and no decision reads one in this release. Phase C is specified in the
 * ADR and built nowhere.
 */
import { type Identity, textPrefix } from '@ocmgr/core';
import { lockWorkspace, schema, type TenantDb, type TenantTx } from '@ocmgr/db';
import {
  type AskBatchedResult,
  askBatched,
  createJev,
  instanceJudgment,
  isModelAlias,
  type JudgmentError,
  type JudgmentProvider,
  type JudgmentSubject,
  MAX_QUESTIONS_PER_CALL,
  PAIR_QUESTION,
  type PairSubject,
  pairQuestion,
  pairStateHash,
} from '@ocmgr/judgment';
import { and, desc, eq, inArray, isNull, or, type SQL, sql } from 'drizzle-orm';
import { RECORDED_MILESTONE_SQL } from './analytics-contribution.js';
import { chunk } from './chunk.js';
import { erasedTwinIdentities } from './erasedGuard.js';
import { erasedGraphMembers } from './graph-erasure.js';
import type { JudgmentEvidence } from './judgment-state.js';
import { carriesContactDetails, pairSubject } from './judgment-state.js';
import { loadIdentities } from './load.js';
import { getWorkspaceSettings } from './team-state.js';

const { activityEvents, judgmentUsage, judgments } = schema;

/**
 * Calls one shadow pass may spend, whatever the monthly cap allows.
 *
 * The pass runs **after** the match transaction has committed. This bounds
 * how much of a backlog one run pays for: six hundred *new* questions. Pairs
 * whose stored answer is still current are skipped before that budget is
 * counted, so a grey area larger than six hundred pairs advances
 * by up to six hundred more each time `match` runs over it, best-first, until
 * every pair has an answer about its current evidence.
 */
export const MAX_JUDGMENT_CALLS_PER_RUN = 40;

/** Pairs one shadow pass carries: the call budget times the batch size. */
export const MAX_JUDGMENT_PAIRS_PER_RUN = MAX_JUDGMENT_CALLS_PER_RUN * MAX_QUESTIONS_PER_CALL;

export const judgmentMonth = (now: Date): string => now.toISOString().slice(0, 7);

export interface JudgmentProviderOptions {
  /** Test seam; `createJev` pins its own origin. */
  fetch?: typeof fetch;
  /**
   * The adapter's own knobs, forwarded as given.
   *
   * Nothing in the product sets them — the shipped policy is two attempts of
   * six seconds — but a suite driving a loopback server on a loaded machine
   * needs a longer one, and a suite testing the retry policy needs a `sleep`
   * that does not actually sleep.
   */
  timeoutMs?: number;
  attempts?: number;
  maxRetryAfterMs?: number;
  sleep?(ms: number): Promise<void>;
  env?: NodeJS.ProcessEnv;
}

export interface ResolvedJudgmentProvider {
  provider: JudgmentProvider;
  /** The provider id as it is stored on a judgment row. */
  id: 'jev' | 'fake';
  capCalls: number;
}

/**
 * The provider for this workspace, or `null` — which is the ordinary answer.
 *
 * Null when the workspace opts out, the instance cap is zero or the instance
 * key is unset. Each of those is a workspace that
 * has decided not to send anything anywhere, and none of them is an error.
 */
export async function judgmentProviderFor(
  tx: TenantTx,
  options: JudgmentProviderOptions = {},
  _purpose: 'match' | 'tone' = 'match',
): Promise<ResolvedJudgmentProvider | null> {
  const settings = await getWorkspaceSettings(tx);
  const instance = instanceJudgment(options.env);
  const cap = instance.capCalls;
  if (!settings.judgmentEnabled || cap <= 0) return null;
  const { apiKey, model } = instance;
  if (!apiKey) return null;
  return {
    provider: createJev(apiKey, {
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      ...(options.attempts === undefined ? {} : { attempts: options.attempts }),
      ...(options.maxRetryAfterMs === undefined
        ? {}
        : { maxRetryAfterMs: options.maxRetryAfterMs }),
      ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
      ...(typeof model === 'string' ? { model } : {}),
    }),
    id: 'jev',
    capCalls: cap,
  };
}

/**
 * Has this workspace switched a provider on at all? One settings read.
 *
 * The cheapest possible question, asked inside the match transaction so that a
 * workspace with the provider off does no work and assembles nothing — and so
 * that the *pairs* are only carried out of the transaction by a workspace that
 * has allowed judgment. Everything after this — the instance key,
 * the state, the request — happens outside that transaction.
 */
export async function judgmentEnabled(tx: TenantTx): Promise<boolean> {
  const settings = await getWorkspaceSettings(tx);
  const instance = instanceJudgment();
  return settings.judgmentEnabled && !!instance.apiKey && instance.capCalls > 0;
}

/**
 * Spend one call against this month's cap, or refuse.
 *
 * Per call, not per pair: a batch of fifteen candidates is one request and one
 * unit, which is how the provider prices it and the only number an operator can
 * reconcile against an invoice. The row is locked for the check and the
 * increment, so two runs cannot both spend the last one.
 */
export async function reserveJudgmentCall(
  tx: TenantTx,
  provider: 'jev' | 'fake',
  cap: number,
  now: Date = new Date(),
  purpose: 'match' | 'tone' = 'match',
): Promise<boolean> {
  if (!Number.isSafeInteger(cap) || cap <= 0) return false;
  if (provider !== 'fake') {
    const settings = await getWorkspaceSettings(tx);
    if (!settings.judgmentEnabled) return false;
    cap = Math.min(cap, instanceJudgment().capCalls);
    if (!Number.isSafeInteger(cap) || cap <= 0) return false;
  }
  const month = judgmentMonth(now);
  const where = and(
    eq(judgmentUsage.provider, provider),
    eq(judgmentUsage.month, month),
    eq(judgmentUsage.purpose, purpose),
  );
  await tx.insert(judgmentUsage).values({ provider, month, cap, purpose }).onConflictDoNothing();
  const [budget] = await tx.select().from(judgmentUsage).where(where).for('update');
  if (budget === undefined || budget.calls >= cap) return false;
  await tx
    .update(judgmentUsage)
    .set({ calls: budget.calls + 1, cap, lastCallAt: now })
    .where(where);
  return true;
}

/**
 * Give back the unit a call spent, when the provider never answered it or
 * answered with a 5xx.
 *
 * Under the same row lock as `reserveJudgmentCall`, in the month the call was
 * reserved in (`now` is the run's), and never below zero: a row with nothing
 * spent has nothing to give back. `refunded` keeps the count, so `calls` stays
 * the net an operator compares with the cap and the two together are what they
 * compare with an invoice. Pair it with its reservation through
 * `judgmentCallBudget`, which is what keeps one call from being refunded twice.
 */
export async function refundJudgmentCall(
  tx: TenantTx,
  provider: 'jev' | 'fake',
  now: Date = new Date(),
  purpose: 'match' | 'tone' = 'match',
): Promise<boolean> {
  const where = and(
    eq(judgmentUsage.provider, provider),
    eq(judgmentUsage.month, judgmentMonth(now)),
    eq(judgmentUsage.purpose, purpose),
  );
  const [budget] = await tx.select().from(judgmentUsage).where(where).for('update');
  if (budget === undefined || budget.calls <= 0) return false;
  await tx
    .update(judgmentUsage)
    .set({ calls: budget.calls - 1, refunded: budget.refunded + 1 })
    .where(where);
  return true;
}

/**
 * One run's `reserve` and `refund` for `askBatched`, each its own short tenant
 * transaction so no transaction is held across the network.
 *
 * The refund is paired with the reservations this run made: it gives back at
 * most as many units as were reserved, so a second refund for the same call —
 * or one for a call the cap refused — changes nothing.
 */
export function judgmentCallBudget(
  db: TenantDb,
  workspaceId: string,
  resolved: { id: 'jev' | 'fake'; capCalls: number },
  now: Date,
  purpose: 'match' | 'tone' = 'match',
): { reserve(): Promise<boolean>; refund(): Promise<void> } {
  let held = 0;
  return {
    async reserve() {
      const reserved = await db.tenant(workspaceId, (tx) =>
        reserveJudgmentCall(tx, resolved.id, resolved.capCalls, now, purpose),
      );
      if (reserved) held += 1;
      return reserved;
    },
    async refund() {
      if (held === 0) return;
      held -= 1;
      await db.tenant(workspaceId, (tx) => refundJudgmentCall(tx, resolved.id, now, purpose));
    },
  };
}

export interface JudgmentUsageView {
  provider: 'off' | 'jev';
  month: string;
  calls: number;
  /** Units given back this month: calls the provider never answered, or answered 5xx. */
  refunded: number;
  cap: number;
  remaining: number;
  hasKey: boolean;
  lastCallAt: string | null;
}

/** The `judgment.usage` line: a count, a cap and whether a key is stored. */
export async function getJudgmentUsage(
  tx: TenantTx,
  now: Date = new Date(),
  purpose: 'match' | 'tone' = 'match',
): Promise<JudgmentUsageView> {
  const settings = await getWorkspaceSettings(tx);
  const month = judgmentMonth(now);
  const [row] = await tx
    .select({
      calls: judgmentUsage.calls,
      cap: judgmentUsage.cap,
      refunded: judgmentUsage.refunded,
      lastCallAt: judgmentUsage.lastCallAt,
    })
    .from(judgmentUsage)
    .where(
      and(
        eq(judgmentUsage.provider, 'jev'),
        eq(judgmentUsage.month, month),
        eq(judgmentUsage.purpose, purpose),
      ),
    )
    .limit(1);
  const instance = instanceJudgment();
  const calls = row?.calls ?? 0;
  const cap =
    month === judgmentMonth(new Date()) ? instance.capCalls : (row?.cap ?? instance.capCalls);
  return {
    provider: settings.judgmentEnabled && instance.apiKey ? 'jev' : 'off',
    month,
    calls,
    refunded: row?.refunded ?? 0,
    cap,
    remaining: Math.max(0, cap - calls),
    hasKey: !!instance.apiKey,
    lastCallAt: row?.lastCallAt?.toISOString() ?? null,
  };
}

// ---------------------------------------------------------------------------
// Reuse: when a stored answer still stands
// ---------------------------------------------------------------------------

/**
 * How long an alias's last answer is trusted to say what the alias means.
 *
 * Under an alias the version that would answer now is only learned by asking,
 * and a run only asks when it has a new question. A workspace whose grey area
 * has stopped moving has none, so without a limit it would go on reading the
 * old version's answers for as long as nothing changed — indefinitely after
 * the alias moved. Past this age, a run with nothing new to ask asks about one
 * pair anyway (`probe`), and that answer records which version the alias means
 * today. One call a week for a quiet workspace, and none for a busy one, whose
 * new questions keep the newest answer fresh.
 */
export const ALIAS_PROBE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

export interface CurrentJudgmentModel {
  /**
   * The version a stored answer must have been answered by to be reused, or
   * `null` for "none can". Under a pin this is the pin itself, and is what a
   * report is labelled with when nothing new was asked.
   */
  model: string | null;
  /**
   * The pinned model this workspace asks for, or `null` under an alias. A pin
   * is compared with what a row *requested*, never with the vendor's spelling
   * of the version that answered.
   */
  pinned: string | null;
  /**
   * Under an alias, true when the newest answer is older than
   * `ALIAS_PROBE_AFTER_MS`: a run with nothing new to ask should ask about one
   * pair anyway, to learn whether the alias has moved.
   */
  probe: boolean;
}

/**
 * The newest answer from one provider to the pair question, asked under this
 * alias: one row.
 *
 * Only rows that requested `requested`, or legacy rows with no recorded
 * `requested_model`, are read. A row asked under a pin says which version the
 * *pin* means; treating it as an alias answer would reuse the pinned version
 * for up to `ALIAS_PROBE_AFTER_MS` after a switch to `jev-latest`.
 *
 * Each half is its own seek on `judgments_requested_newest_idx`, which has
 * `requested_model` in its key, and the newer of the two rows wins. Filtering
 * rows newest first without that key would walk every newer pinned row, or
 * every answer in a workspace with no alias row to stop at.
 *
 * The order is spelled `desc nulls last` because that is how the index is
 * built (drizzle writes `.desc()` in an index as `DESC NULLS LAST`), and a
 * plain `order by created_at desc` means `DESC NULLS FIRST` to Postgres, which
 * that index cannot return in either direction. `created_at` is NOT NULL, so
 * the two orders return the same row. Exported for the test that reads the
 * plan.
 */
export function newestJudgmentSql(provider: 'jev' | 'fake', requested: string): SQL {
  const newest = (which: SQL) => sql`(
    select ${judgments.model} as model, ${judgments.createdAt} as created_at
    from ${judgments}
    where ${judgments.provider} = ${provider}
      and ${judgments.question} = ${PAIR_QUESTION}
      and ${which}
    order by ${judgments.createdAt} desc nulls last
    limit 1
  )`;
  return sql`${newest(sql`${judgments.requestedModel} = ${requested}`)}
    union all ${newest(sql`${judgments.requestedModel} is null`)}
    order by created_at desc nulls last
    limit 1`;
}

export async function newestJudgment(
  tx: TenantTx,
  provider: 'jev' | 'fake',
  requested: string,
): Promise<{ model: string; createdAt: Date } | undefined> {
  const { rows } = await tx.execute<{ model: string; created_at: Date | string }>(
    newestJudgmentSql(provider, requested),
  );
  const row = rows[0];
  return row === undefined ? undefined : { model: row.model, createdAt: new Date(row.created_at) };
}

/**
 * The model a stored answer must carry to be reused, and whether to probe.
 *
 * A stored answer is reused only when it is about the same evidence *and* came
 * from the model that would answer now. Without the second half, changing the
 * pinned model would retain the previous model's answers for every pair whose
 * evidence has not moved, leaving the calibration table about an unused model.
 *
 * A pinned version is answered by itself, so the model is the configured one.
 * An alias is harder: a row's `model` is the version that *answered*
 * (`jev-1.13.0`), not the `jev-latest` it was asked under, and which version
 * the alias means today is only known once somebody asks. So under an alias
 * the answer is the version this workspace's newest answer from this provider,
 * *asked under this alias*, came from — what the alias meant the last time it
 * was asked. Rows asked under a pin are not read: a workspace
 * that switches from a pin to the alias has no such row yet, so nothing stands
 * and its first run asks. After the alias moves, older answers go on being
 * reused until the first new question of a run records the new version; from
 * the next run, anything answered by another version is asked again.
 * That lag is one run, and it is the price of not paying twice for every pair
 * on every run. A workspace with no new question to ask would never record the
 * new version at all, so once the newest answer is older than
 * `ALIAS_PROBE_AFTER_MS` the caller asks about one pair anyway.
 */
export async function currentJudgmentModel(
  tx: TenantTx,
  provider: 'jev' | 'fake',
  configured: string,
  now: Date = new Date(),
): Promise<CurrentJudgmentModel> {
  if (!isModelAlias(configured)) return { model: configured, pinned: configured, probe: false };
  const row = await newestJudgment(tx, provider, configured);
  if (row === undefined) return { model: null, pinned: null, probe: false };
  return {
    model: row.model,
    pinned: null,
    probe: now.getTime() - row.createdAt.getTime() >= ALIAS_PROBE_AFTER_MS,
  };
}

/**
 * Does this stored answer still stand for this state, provider and model?
 *
 * The one rule both readers apply: the shadow pass, before it spends a call,
 * and `evaluate_judgment`, before it does the same. An erased row has no hash
 * and so never stands.
 *
 * Which model it must be from depends on how this workspace asks. Under a
 * **pin** a row stands when it was asked for that pin, or answered by exactly
 * it: the vendor's spelling of the version can differ from the pin, so
 * comparing only those strings would re-ask every pair on every run. A row
 * with no recorded `requested_model` has only the second test. Under an
 * **alias** a row stands when the version that answered is the one the alias
 * meant the last time anybody asked; what it requested is beside
 * the point, since every row asked under the alias requested the same string.
 */
export function storedJudgmentStands(
  stored: Pick<PairJudgment, 'provider' | 'model' | 'requestedModel' | 'stateHash'> | undefined,
  hash: string,
  provider: 'jev' | 'fake',
  current: Pick<CurrentJudgmentModel, 'model' | 'pinned'>,
): boolean {
  if (stored === undefined || stored.stateHash !== hash || stored.provider !== provider) {
    return false;
  }
  if (current.pinned !== null) {
    return stored.requestedModel === current.pinned || stored.model === current.pinned;
  }
  return current.model !== null && stored.model === current.model;
}

// ---------------------------------------------------------------------------
// Activity summaries: counts per kind, never a ref and never a title
// ---------------------------------------------------------------------------

export async function activitySummaries(
  tx: TenantTx,
  ids: readonly string[],
): Promise<Map<string, Record<string, number>>> {
  const out = new Map<string, Record<string, number>>();
  for (const slice of chunk([...new Set(ids)])) {
    const rows = await tx
      .select({
        identityId: activityEvents.identityId,
        type: activityEvents.type,
        n: sql<number>`count(*)::int`,
      })
      .from(activityEvents)
      .where(
        and(
          inArray(activityEvents.identityId, slice),
          sql`${activityEvents.type} not in ${RECORDED_MILESTONE_SQL}`,
        ),
      )
      .groupBy(activityEvents.identityId, activityEvents.type);
    for (const r of rows) {
      // Types are source data too. Check before truncation, which could cut
      // an address in half and hide it from the outbound state's guard.
      if (carriesContactDetails(r.type)) continue;
      const summary: Record<string, number> = out.get(r.identityId) ?? Object.create(null);
      // A generic push or a CSV mapping names its own activity types, and the
      // contract caps a key at 64 characters. Truncating here loses a suffix;
      // not truncating fails `PairSubject.parse` and loses the whole pair.
      const key = textPrefix(r.type, 64);
      summary[key] = (summary[key] ?? 0) + r.n;
      out.set(r.identityId, summary);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Phase B: shadow rows
// ---------------------------------------------------------------------------

/** Display only answers the workspace has enabled. Rebuild the same evidence
 * as the shadow pass, in bulk, only for pairs with a stored answer. */
export async function displayedJudgments(
  tx: TenantTx,
  pairs: readonly ShadowPair[],
  accounts?: readonly Identity[],
) {
  const out = new Map<string, PairJudgment & { current: boolean }>();
  if (!pairs.length) return out;
  const stored = await judgmentsForPairs(tx, pairs);
  if (!stored.size || !(await getWorkspaceSettings(tx)).judgmentEnabled) return out;
  const ids = [...new Set([...stored.keys()].flatMap((key) => key.split('|')))];
  const byId = new Map((accounts ?? (await loadIdentities(tx, ids))).map((i) => [i.id, i]));
  const activity = await activitySummaries(tx, ids);
  for (const { a, b, breakdown } of pairs) {
    const [left, right] = a <= b ? [a, b] : [b, a];
    const key = `${left}|${right}`;
    const answer = stored.get(key);
    if (!answer) continue;
    const x = byId.get(left);
    const y = byId.get(right);
    let current = false;
    // Older or incomplete evidence must never prevent the card from rendering.
    if (x && y && answer.stateHash && Array.isArray(breakdown?.signals)) {
      try {
        current = pairStateHash(pairSubject(x, y, breakdown, activity)) === answer.stateHash;
      } catch {
        // Evidence that cannot be projected today cannot confirm an old answer.
      }
    }
    out.set(key, { ...answer, current });
  }
  return out;
}

export interface ShadowPair {
  a: string;
  b: string;
  breakdown: JudgmentEvidence;
}

export interface ShadowJudgmentReport {
  provider: string;
  /** One label for the run: the version the last successful call reported. */
  model: string | null;
  /**
   * Every version that answered in this run, in call order. Under
   * an alias that moved between two calls there are two, and `model` names only
   * the second; each stored row carries its own.
   */
  models: string[];
  /**
   * Pairs the caller handed over, every one of them: asked about, reused, or
   * counted under `unasked`.
   */
  pairs: number;
  /**
   * Pairs whose stored answer was still about the same evidence, so nobody was
   * asked. Counted apart from `judged`, which a reused pair is not: nothing new
   * was said about it this run and no row was written.
   */
  reused: number;
  /** Rows this pass actually inserted: new answers, and only those that landed. */
  judged: number;
  calls: number;
  failures: number;
  breakerOpen: boolean;
  /**
   * Pairs nobody asked about: the budget, the cap or the breaker. Pairs past
   * the run's budget are counted here too, and are the next run's to reach; so
   * is a pair whose identity had gone by the time the pass read it, an answer
   * whose version the provider did not report, and an answer whose row failed
   * to insert.
   */
  unasked: number;
}

/** Runs a read against the workspace: in a short transaction, or in the caller's. */
type ShadowRead = <T>(fn: (tx: TenantTx) => Promise<T>) => Promise<T>;

interface ShadowCandidate {
  /** The question id: `p<index>`, the pair's place in what the caller handed over. */
  id: string;
  pair: ShadowPair;
  subject: PairSubject;
  hash: string;
}

interface ShadowWalk {
  /** Pairs whose stored answer does not stand, best-first, at most `budget`. */
  fresh: ShadowCandidate[];
  reused: number;
  /**
   * Pairs reached but not askable: an identity gone since the match handed the
   * pair over (erased or split in between), or a state the contract refused.
   * Counted under `unasked`, so `pairs` is what the caller handed over.
   */
  skipped: number;
  /** How many of the pairs, from the front, the walk looked at. */
  reached: number;
  /** The best-first pair that stood, kept in case the run has to probe with it. */
  firstReused?: ShadowCandidate;
}

/**
 * Sort pairs into the ones whose stored answer still stands and the ones that
 * would be asked about, best-first, until `budget` of the second kind are
 * found or the pairs run out.
 *
 * A pair whose stored answer is still about the same evidence is reused rather
 * than asked about, and it is set aside *before* the budget is applied. Cutting
 * first would select the same best-first pairs every run, all of them reused,
 * with the rest never reached
 * however often `match --all` is run. So the walk goes on until the budget
 * holds that many *new* questions, and a window is only read when the ones
 * before it left room.
 *
 * Every read goes through `read`, so the shadow pass runs it in short
 * transactions of its own and a `match.identity` job in the one it already
 * holds. It reads the database and nothing else.
 *
 * `reach` caps how many pairs, from the front, it looks at whatever it finds:
 * the walk inside `match.identity` holds the graph fence, and a
 * neighbourhood whose pairs are nearly all answered is otherwise read to its
 * end to find the few that are not.
 */
async function walkShadowPairs(
  read: ShadowRead,
  pairs: readonly ShadowPair[],
  provider: 'jev' | 'fake',
  current: CurrentJudgmentModel,
  budget: number,
  given?: Map<string, Identity>,
  reach: number = pairs.length,
): Promise<ShadowWalk> {
  const walk: ShadowWalk = { fresh: [], reused: 0, skipped: 0, reached: 0 };
  const end = Math.min(pairs.length, reach);
  for (let start = 0; start < end && walk.fresh.length < budget; start += budget) {
    const window = pairs.slice(start, Math.min(start + budget, end));
    const ids = [...new Set(window.flatMap((p) => [p.a, p.b]))];
    const byId = given ?? new Map<string, Identity>();
    if (given === undefined) {
      for (const slice of chunk(ids)) {
        const loaded = await read((tx) => loadIdentities(tx, slice));
        for (const identity of loaded) byId.set(identity.id, identity);
      }
    }
    const activity = await read((tx) => activitySummaries(tx, ids));
    const stored = await read((tx) => judgmentsForPairs(tx, window));
    for (let offset = 0; offset < window.length && walk.fresh.length < budget; offset += 1) {
      const index = start + offset;
      walk.reached = index + 1;
      const pair = window[offset] as ShadowPair;
      const a = byId.get(pair.a);
      const b = byId.get(pair.b);
      if (a === undefined || b === undefined) {
        walk.skipped += 1;
        continue;
      }
      // The pair is stored ordered, so the state is assembled in the same order.
      const [x, y] = pair.a <= pair.b ? [a, b] : [b, a];
      let subject: PairSubject;
      try {
        subject = pairSubject(x, y, pair.breakdown, activity);
      } catch {
        walk.skipped += 1;
        continue;
      }
      const hash = pairStateHash(subject);
      const candidate: ShadowCandidate = { id: `p${index}`, pair, subject, hash };
      if (storedJudgmentStands(stored.get(`${x.id}|${y.id}`), hash, provider, current)) {
        walk.reused += 1;
        walk.firstReused ??= candidate;
        continue;
      }
      walk.fresh.push(candidate);
    }
  }
  return walk;
}

/**
 * How far past its limit `pendingShadowPairs` walks, as a multiple of the
 * limit.
 *
 * That walk runs inside `match.identity`, under the workspace's graph fence,
 * and every window it reads is identities, activity counts and stored answers.
 * In a neighbourhood whose pairs are nearly all answered, an unbounded walk
 * would read all of it to find little to send. This multiple of the return
 * limit bounds that work: a pair further down is left to the next
 * `ocmgr match`, whose walk runs after the commit and has no such bound.
 */
export const PENDING_SHADOW_REACH = 4;

/**
 * The pairs a shadow pass would actually ask about, best-first, at most
 * `limit` — read inside the caller's transaction, with no network.
 *
 * For `match.identity`, which hands its grey pairs to `judgment.shadow` jobs
 * of fifteen. Comparing stored answers before applying the limit prevents
 * reused best-first pairs from filling every job and starving the rest. The
 * comparison is the shadow pass's own (`walkShadowPairs`,
 * `storedJudgmentStands`), so a reused pair left out here is one the pass would
 * also reuse. The pass compares again when the job runs, which keeps two jobs
 * racing over one pair from paying twice.
 *
 * It looks at no more than `PENDING_SHADOW_REACH` times `limit` pairs
 * because it runs under the graph fence; pairs beyond that bound or the jobs'
 * own limit are left to `ocmgr match`.
 *
 * Empty when the workspace has no usable provider. Under an alias that is due
 * a probe and has nothing new to ask, the best-first pair that stood, so the
 * job can learn whether the alias has moved.
 *
 * Also empty when anything here fails, and it cannot fail its caller. It runs
 * inside the match (ADR 0035: a judgment problem never fails a match).
 * A failure resolving instance configuration or reading previous answers must
 * not dead-letter `match.identity` where a
 * shadow job resolving the provider for itself only goes quiet.
 * The reads run under a savepoint, so a statement that errors rolls back to it
 * rather than aborting the match's transaction; the pairs are then simply not
 * asked about, which is what a shadow pass that failed would have left too.
 */
export async function pendingShadowPairs(
  tx: TenantTx,
  pairs: readonly ShadowPair[],
  options: { limit: number; now?: Date },
): Promise<ShadowPair[]> {
  if (pairs.length === 0 || options.limit <= 0) return [];
  try {
    return await tx.transaction((sp) =>
      pendingIn(Object.assign(sp, { workspaceId: tx.workspaceId }) as TenantTx, pairs, options),
    );
  } catch {
    return [];
  }
}

async function pendingIn(
  tx: TenantTx,
  pairs: readonly ShadowPair[],
  options: { limit: number; now?: Date },
): Promise<ShadowPair[]> {
  const resolved = await judgmentProviderFor(tx);
  if (resolved === null) return [];
  const current = await currentJudgmentModel(
    tx,
    resolved.id,
    resolved.provider.model,
    options.now ?? new Date(),
  );
  const walk = await walkShadowPairs(
    (fn) => fn(tx),
    pairs,
    resolved.id,
    current,
    options.limit,
    undefined,
    options.limit * PENDING_SHADOW_REACH,
  );
  if (walk.fresh.length === 0 && current.probe && walk.firstReused !== undefined) {
    return [walk.firstReused.pair];
  }
  return walk.fresh.map((candidate) => candidate.pair);
}

export interface ShadowJudgmentOptions {
  /** Told once when three consecutive provider failures stop the pass. */
  onBreak?(error: JudgmentError): void;
  now?: Date;
  maxCalls?: number;
  /**
   * Test seam. A provider handed in here has not been past the workspace
   * setting, the cap or the instance key — `judgmentProviderFor` is what checks
   * those — so nothing in the product passes it.
   */
  provider?: ResolvedJudgmentProvider | null;
  providerOptions?: JudgmentProviderOptions;
  /**
   * The identities, if the caller already has them loaded. Absent, they are
   * re-read in a short transaction of this pass's own — which is the ordinary
   * case, because the caller's transaction has committed by now.
   */
  byId?: Map<string, Identity>;
}

/**
 * Ask about these pairs and store what comes back. Never throws, and **holds no
 * transaction across a network round trip**.
 *
 * A call budget bounds the number of calls, not their duration. Running them
 * inside the match transaction would hold the workspace's graph fence and a
 * pooled connection while waiting on a slow provider or a network outage.
 * A provider outage must never fail or stall a match (ADR 0035).
 *
 * As with `avatars.hash`, each step uses a short transaction, with every
 * network call between them. The final persistence takes the graph fence only
 * long enough to check erasure and insert eligible answers.
 *
 * Ordering is by the pairs the caller gave, and the caller gives them
 * best-first, so a run that cannot ask about all of them asks about the ones a
 * reviewer will reach first. The caller gives *all* of them: the budget is
 * applied here, after the pairs already answered have been set aside.
 */
export async function runShadowJudgments(
  db: TenantDb,
  workspaceId: string,
  pairs: readonly ShadowPair[],
  options: ShadowJudgmentOptions = {},
): Promise<ShadowJudgmentReport | null> {
  try {
    return await shadowJudgments(db, workspaceId, pairs, options);
  } catch {
    // Nothing this function can fail at is a reason for the caller to fail. The
    // match it followed has already committed; a shadow row is simply absent.
    return null;
  }
}

async function shadowJudgments(
  db: TenantDb,
  workspaceId: string,
  pairs: readonly ShadowPair[],
  options: ShadowJudgmentOptions,
): Promise<ShadowJudgmentReport | null> {
  if (pairs.length === 0) return null;
  const now = options.now ?? new Date();

  // 1. The provider, in a transaction of its own: settings and instance configuration.
  let resolved: ResolvedJudgmentProvider | null;
  try {
    resolved =
      options.provider === undefined
        ? await db.tenant(workspaceId, (tx) =>
            judgmentProviderFor(tx, options.providerOptions ?? {}),
          )
        : options.provider;
  } catch {
    return null;
  }
  if (resolved === null) return null;
  const provider = resolved.id;
  const current = await db.tenant(workspaceId, (tx) =>
    currentJudgmentModel(tx, provider, resolved.provider.model, now),
  );

  // 2 and 3. The evidence, read a window at a time in short transactions, and
  //    the state assembled from it in memory; see `walkShadowPairs`.
  const maxCalls = options.maxCalls ?? MAX_JUDGMENT_CALLS_PER_RUN;
  const budget = maxCalls * MAX_QUESTIONS_PER_CALL;
  const walk = await walkShadowPairs(
    (fn) => db.tenant(workspaceId, fn),
    pairs,
    provider,
    current,
    budget,
    options.byId,
  );
  const { reached, skipped } = walk;
  let reused = walk.reused;
  const asking = [...walk.fresh];
  // Under an alias nobody has asked about for a while, a run with nothing new
  // to ask still asks about one pair: without it a quiet workspace would never
  // learn the alias had moved, and would reuse the old version's answers for
  // as long as its evidence stood still.
  if (current.probe && asking.length === 0 && walk.firstReused !== undefined) {
    asking.push(walk.firstReused);
    reused -= 1;
  }
  const subjects: JudgmentSubject[] = asking.map(({ id, subject }) => ({
    id,
    subject: subject as unknown as Record<string, unknown>,
    question: pairQuestion(id),
  }));
  const state = new Map(asking.map((entry) => [entry.id, entry]));
  if (subjects.length === 0 && reused === 0 && skipped === 0) return null;
  /** Pairs past the budget: neither asked about nor looked at, left for the next run. */
  const notReached = pairs.length - reached;

  // 4. The network, outside every transaction. `reserve` opens its own short
  //    one per call, so the cap is still spent under a row lock — held for one
  //    statement rather than for the length of somebody else's bad afternoon.
  let result: AskBatchedResult;
  try {
    result = await askBatched(resolved.provider, subjects, {
      stateKey: 'candidates',
      ...(options.onBreak === undefined ? {} : { onBreak: options.onBreak }),
      maxCalls,
      ...judgmentCallBudget(db, workspaceId, resolved, now),
    });
  } catch {
    // A provider that throws something other than a JudgmentError is still not
    // a reason for anything here to fail.
    return null;
  }

  /*
   * A row records the version that answered, as the provider reported it, and
   * nothing else will do. Falling back to the configured model could store an
   * alias such as `jev-latest` as a version, which `currentJudgmentModel` would
   * treat as the alias's resolved version and match against nothing. An answer
   * whose version is unknown is not stored; the next run can ask again.
   *
   * It is the version *that call* reported, not the run's last:
   * an alias that moves between two calls would otherwise put the first call's
   * answers under the second call's version.
   */
  let unstored = 0;
  const rows: (typeof judgments.$inferInsert)[] = [];
  for (const [id, answer] of result.answers) {
    const entry = state.get(id);
    if (entry === undefined) continue;
    const answeredBy = result.models.get(id) ?? null;
    if (answeredBy === null) {
      unstored += 1;
      continue;
    }
    const [a, b] =
      entry.pair.a <= entry.pair.b ? [entry.pair.a, entry.pair.b] : [entry.pair.b, entry.pair.a];
    rows.push({
      aIdentityId: a,
      bIdentityId: b,
      provider: resolved.id,
      model: answeredBy,
      // What the request named, pin or alias, as this instance spelled it.
      requestedModel: resolved.provider.model,
      question: PAIR_QUESTION,
      probability: answer.probability,
      confidence: answer.confidence,
      stateHash: entry.hash,
      createdAt: now,
    });
  }
  // 5. The rows, in a last short transaction. Erasure retains identity rows,
  //    so a foreign key cannot stop an old evidence hash from reappearing.
  //    Check the current members under the same graph fence as erasure and
  //    persist only eligible pairs. Discarded answers still cost a call, but
  //    count as unasked because no reusable judgment was kept.
  let inserted = 0;
  for (const slice of chunk(rows, 500)) {
    if (slice.length === 0) continue;
    try {
      const kept = await db.tenant(workspaceId, async (tx) => {
        await lockWorkspace(tx, 'exclusive', 'judgment.record');
        const ids = [...new Set(slice.flatMap((row) => [row.aIdentityId, row.bIdentityId]))];
        const identities = await tx
          .select({ id: schema.identities.id, memberId: schema.identities.memberId })
          .from(schema.identities)
          .where(inArray(schema.identities.id, ids));
        const erased = await erasedGraphMembers(
          tx,
          identities.map((identity) => identity.memberId),
        );
        // An erased person's account on a live member is erased too.
        const twins = await erasedTwinIdentities(
          tx,
          identities.map(({ id }) => id),
        );
        const live = new Set(
          identities
            .filter((identity) => !erased.has(identity.memberId) && !twins.has(identity.id))
            .map(({ id }) => id),
        );
        const eligible = slice.filter(
          (row) => live.has(row.aIdentityId) && live.has(row.bIdentityId),
        );
        if (eligible.length > 0) await tx.insert(judgments).values(eligible);
        return eligible.length;
      });
      inserted += kept;
      unstored += slice.length - kept;
    } catch {
      /* a shadow row is not worth an error anybody sees */
      unstored += slice.length;
    }
  }
  return {
    provider: resolved.id,
    model: result.model,
    models: [...new Set(result.models.values())],
    pairs: subjects.length + reused + skipped + notReached,
    reused,
    judged: inserted,
    calls: result.calls,
    failures: result.failures,
    breakerOpen: result.breakerOpen,
    unasked: result.unasked + notReached + skipped + unstored,
  };
}

// ---------------------------------------------------------------------------
// Reading them back
// ---------------------------------------------------------------------------

export interface JudgmentView {
  id: string;
  aIdentityId: string;
  bIdentityId: string;
  provider: string;
  /** The version that answered, as the provider reported it. */
  model: string;
  /**
   * What the request named, pin or alias; null when not recorded.
   * Under a pin this, not `model`, is what reuse compares.
   */
  requestedModel: string | null;
  question: string;
  probability: number;
  confidence: number | null;
  createdAt: string;
  redacted: boolean;
}

export interface ListJudgmentsOptions {
  /** Both identity ids of one pair, in either order. */
  pair?: readonly [string, string];
  /** Every judgment touching this identity. */
  identityId?: string;
  limit?: number;
}

export async function listJudgments(
  tx: TenantTx,
  options: ListJudgmentsOptions = {},
): Promise<{ judgments: JudgmentView[] }> {
  const limit = Math.max(1, Math.min(200, options.limit ?? 25));
  const filters = [];
  if (options.pair !== undefined) {
    // UUID comparison must use the same lowercase spelling PostgreSQL stores.
    const pair = [options.pair[0].toLowerCase(), options.pair[1].toLowerCase()] as const;
    const [a, b] = pair[0] <= pair[1] ? pair : [pair[1], pair[0]];
    filters.push(and(eq(judgments.aIdentityId, a), eq(judgments.bIdentityId, b)));
  }
  if (options.identityId !== undefined) {
    filters.push(
      or(
        eq(judgments.aIdentityId, options.identityId),
        eq(judgments.bIdentityId, options.identityId),
      ),
    );
  }
  const rows = await tx
    .select()
    .from(judgments)
    .where(filters.length === 0 ? undefined : and(...filters))
    .orderBy(sql`${judgments.createdAt} desc nulls last`)
    .limit(limit);
  return {
    judgments: rows.map((r) => ({
      id: r.id,
      aIdentityId: r.aIdentityId,
      bIdentityId: r.bIdentityId,
      provider: r.provider,
      model: r.model,
      requestedModel: r.requestedModel,
      question: r.question,
      probability: r.probability,
      confidence: r.confidence,
      createdAt: r.createdAt.toISOString(),
      redacted: r.redactedAt !== null,
    })),
  };
}

/** The newest live judgment about one pair, as the surfaces that show it need it. */
export interface PairJudgment {
  provider: string;
  model: string;
  /** The model the request named; null when not recorded. */
  requestedModel: string | null;
  question: string;
  probability: number;
  confidence: number | null;
  /** Null once an erasure cleared it; the answer is no longer about known evidence. */
  stateHash: string | null;
  createdAt: string;
}

/** Pairs one lookup statement carries; a shadow pass's whole window fits in one. */
export const JUDGMENT_LOOKUP_PAIRS = 1000;

/**
 * The newest live judgment per pair, for a set of pairs, keyed `a|b`.
 *
 * Used by the review queue's optional `jev` sort and card line, by
 * `explain_link`, and by `evaluate_judgment` and the shadow pass, which prefer
 * a stored answer to a paid one when `storedJudgmentStands` says it still does.
 *
 * One statement per thousand pairs, returning at most one row per pair.
 * Filtering only by the first identity would read unrelated pairs and their
 * entire history on every window. The pairs travel as two arrays, zipped by
 * `unnest`, and `DISTINCT ON` keeps the newest per pair, walking
 * `judgments_pair_idx`.
 */
export async function judgmentsForPairs(
  tx: TenantTx,
  pairs: readonly { a: string; b: string }[],
): Promise<Map<string, PairJudgment>> {
  const out = new Map<string, PairJudgment>();
  const wanted = [...new Set(pairs.map(({ a, b }) => (a <= b ? `${a}|${b}` : `${b}|${a}`)))];
  for (const slice of chunk(wanted, JUDGMENT_LOOKUP_PAIRS)) {
    const as = slice.map((key) => key.slice(0, key.indexOf('|')));
    const bs = slice.map((key) => key.slice(key.indexOf('|') + 1));
    /*
     * The pair question, and only it. `judgments` is one table for every
     * question a provider is ever asked (ADR 0035's decision 6 plans four
     * more), and a card that read "Jev: 0.91 likely the same" off an answer to
     * "same employer?" would be a wrong answer with a provenance line on it.
     * The provider is not filtered: an answer from the stand-in is labelled
     * `fake` on the row and on every surface that shows it.
     */
    const rows = await tx
      .selectDistinctOn([judgments.aIdentityId, judgments.bIdentityId], {
        aIdentityId: judgments.aIdentityId,
        bIdentityId: judgments.bIdentityId,
        provider: judgments.provider,
        model: judgments.model,
        requestedModel: judgments.requestedModel,
        question: judgments.question,
        probability: judgments.probability,
        confidence: judgments.confidence,
        stateHash: judgments.stateHash,
        createdAt: judgments.createdAt,
      })
      .from(judgments)
      .where(
        and(
          sql`(${judgments.aIdentityId}, ${judgments.bIdentityId}) in (select * from unnest(${sql.param(as)}::uuid[], ${sql.param(bs)}::uuid[]))`,
          eq(judgments.question, PAIR_QUESTION),
          isNull(judgments.redactedAt),
        ),
      )
      .orderBy(judgments.aIdentityId, judgments.bIdentityId, desc(judgments.createdAt));
    for (const r of rows) {
      out.set(`${r.aIdentityId}|${r.bIdentityId}`, {
        provider: r.provider,
        model: r.model,
        requestedModel: r.requestedModel,
        question: r.question,
        probability: r.probability,
        confidence: r.confidence,
        stateHash: r.stateHash,
        createdAt: new Date(r.createdAt).toISOString(),
      });
    }
  }
  return out;
}

/**
 * Erasure (ADR 0016): clear the hash of the evidence, keep the row.
 *
 * The same shape as a review item's erasure, which keeps its score and loses
 * its breakdown: what a model said about a pair on a day is history, and the
 * description of the person it said it about is not ours to keep. The two
 * columns are the only ones the app role may update at all (migration 0094).
 */
export async function eraseJudgments(
  tx: TenantTx,
  identityIds: readonly string[],
  now: Date,
): Promise<number> {
  let cleared = 0;
  for (const slice of chunk([...new Set(identityIds)])) {
    if (slice.length === 0) continue;
    const rows = await tx
      .update(judgments)
      .set({ stateHash: null, redactedAt: now })
      .where(
        and(
          or(inArray(judgments.aIdentityId, slice), inArray(judgments.bIdentityId, slice)),
          isNull(judgments.redactedAt),
        ),
      )
      .returning({ id: judgments.id });
    cleared += rows.length;
  }
  return cleared;
}

/** A handle the eval uses to open its own short transactions around network I/O. */
export type JudgmentDb = TenantDb;
