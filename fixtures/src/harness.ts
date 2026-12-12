/**
 * Precision/recall harness: the in-memory equivalent of `match.full` over a
 * generated fixture, measured against its ground truth.
 *
 * Pipeline: blocking keys → key counts → candidate pairs (with seeded negative
 * assertions) → `scorePair` → deterministic and probabilistic auto-links, applied
 * in confidence order under the cluster-size gate and member-level negative
 * checks → review items ordered by the queue rule → an oracle that accepts an
 * item iff both sides are the same human. Membership is maintained incrementally
 * by core's `ClusterIndex` as links land, and cross-checked at two checkpoints
 * against `components()`, which rebuilds the partition from the whole link list
 * with its own union-find. The two are different algorithms over different
 * structures — incremental repointing to a surviving member versus a batch
 * replay — so the check still witnesses something, which it would not if the
 * harness merely re-asked the index what it had just been told.
 *
 * Metrics: cluster-pairwise precision on auto-links (co-membered pairs sharing a
 * human / all co-membered pairs, so a chained cluster is punished for every
 * wrong pair it implies), recall with the oracle (truth pairs co-membered / truth
 * pairs), CSV auto-link policy, seeded negatives, and the empirical
 * log-likelihood ratio of every signal variant next to its configured weight.
 */

import {
  type ActivityShape,
  activityShape,
  blockingKeys,
  ClusterIndex,
  candidatePairs,
  companyDomainFromEmail,
  compareStrings,
  components,
  DEFAULT_SCORING,
  emailSourceCounts,
  employerDomainsFromKeys,
  type Identity,
  type IdentityKey,
  joinWindowShares,
  keyId,
  type Link,
  type NegativeAssertion,
  orderQueue,
  type ReviewItem,
  type ScoreBreakdown,
  type ScoringConfig,
  type ScoringContext,
  scorePair,
  upsertReviewItem,
} from '@ocmgr/core';
import type { Fixture, GenerateStats } from './generate.js';
import { Rng } from './rng.js';

export interface HarnessOptions {
  scoring?: ScoringConfig;
  /** Truth pairs to protect with negative assertions before the run. Default 200. */
  seededNegatives?: number;
  /** Corporate domains on more identities than this are excluded from `domain_name`. */
  excludedDomainThreshold?: number;
  /** How many wrong auto-links to keep as samples. Default 25. */
  sampleLimit?: number;
}

export interface SignalLlr {
  signal: string;
  variant: string;
  outcome: 'agree' | 'disagree';
  /** Configured raw weight (before rarity scaling). */
  configured: number;
  /** ln(P(outcome | same human) / P(outcome | different humans)) over scored pairs. */
  empirical: number;
  same: number;
  different: number;
}

export interface LinkSample {
  a: string;
  b: string;
  method: string;
  p: number;
  evidence: string[];
}

export interface HarnessReport {
  noise: string;
  seed: string;
  humans: number;
  identities: number;
  fixture: GenerateStats;
  candidates: number;
  droppedKeys: number;
  droppedByKind: Record<string, number>;
  excludedDomains: number;
  autoLinks: {
    total: number;
    byMethod: Record<string, number>;
    redundant: number;
    forcedToReview: number;
    blockedByNegative: number;
  };
  precision: {
    value: number;
    samePairs: number;
    coMemberedPairs: number;
    /** Auto-built clusters holding at least two identities. */
    clusters: number;
    /** Auto-built clusters containing more than one human — a wrong merge. */
    impureClusters: number;
    /**
     * Identities sitting in an impure cluster. Pair precision already weighs a
     * big wrong cluster more heavily than a small one; this says how many
     * people are actually inside the ones that are wrong, so an eight-identity
     * merge cannot hide behind the same count as a two-identity one.
     */
    impureIdentities: number;
    /** Distinct truth humans sharing a member with another human. */
    humansWronglyMerged: number;
    /** 1 − impureClusters / clusters: the share of built members that are clean. */
    memberPrecision: number;
    largestCluster: number;
  };
  recall: {
    oracle: number;
    autoOnly: number;
    /** Truth pairs, excluding the seeded negative pairs themselves. */
    truthPairs: number;
    coMemberedTruthPairsAuto: number;
    coMemberedTruthPairsOracle: number;
  };
  review: { items: number; accepted: number; rejected: number; stale: number; blocked: number };
  csv: { autoLinks: number; violations: number };
  negatives: {
    seeded: number;
    inCandidates: number;
    inLinks: number;
    inReview: number;
    coMembered: number;
  };
  prior: { configured: number; empirical: number; samePairs: number; differentPairs: number };
  llr: SignalLlr[];
  /** Why truth pairs were not co-membered after the oracle pass, by source pair and cause. */
  recallLoss: {
    byCause: Record<string, number>;
    bySourcePair: Record<string, { truth: number; missed: number }>;
    /**
     * Truth pairs the avatar `disagree` weight alone pushed under the review
     * floor: scored `ignore`, carrying an avatar disagreement, and back above
     * the floor with that one contribution removed.
     *
     * This isolates the same-person, different-photograph case. Recall loss to `ignore` does not distinguish
     * it, because most of that loss is pairs with no avatar evidence at all.
     */
    ignoredOnAvatarDisagree: number;
  };
  /** Up to `sampleLimit` wrong auto-links with their evidence, for tuning. */
  samples: {
    wrongAutoLinks: LinkSample[];
    csvViolations: LinkSample[];
    /** Truth pairs that were candidates but scored below the review floor. */
    ignoredTruthPairs: LinkSample[];
  };
  /**
   * `components()`, rebuilding the partition from the whole link list, agreed
   * with the incrementally maintained `ClusterIndex` at both checkpoints.
   */
  clusterCheck: boolean;
  timings: Record<string, number>;
  totalMs: number;
}

/**
 * Separator that cannot appear in an identity id. Written as an escape, never as
 * a literal NUL byte: git classifies a file holding one as binary, hiding its
 * content from `git diff`.
 */
const SEP = '\u0000';

function pairKey(a: string, b: string): string {
  return a < b ? `${a}${SEP}${b}` : `${b}${SEP}${a}`;
}

function choose2(n: number): number {
  return (n * (n - 1)) / 2;
}

interface PairwiseMetrics {
  same: number;
  total: number;
  /** Clusters holding at least two identities — the denominator of `memberPrecision`. */
  clusters: number;
  impure: number;
  /** Identities sitting in an impure cluster. A cluster of 8 is worse than one of 2. */
  impureIdentities: number;
  /** Distinct truth humans sharing a member with another human. */
  humansWronglyMerged: number;
  largest: number;
}

function pairwise(
  comps: readonly (readonly string[])[],
  truth: ReadonlyMap<string, string>,
): PairwiseMetrics {
  let same = 0;
  let total = 0;
  let clusters = 0;
  let impure = 0;
  let impureIdentities = 0;
  let largest = 0;
  const merged = new Set<string>();
  const perHuman = new Map<string, number>();
  for (const c of comps) {
    if (c.length < 2) continue;
    clusters += 1;
    largest = Math.max(largest, c.length);
    total += choose2(c.length);
    perHuman.clear();
    for (const id of c) {
      const h = truth.get(id) ?? id;
      perHuman.set(h, (perHuman.get(h) ?? 0) + 1);
    }
    if (perHuman.size > 1) {
      impure += 1;
      impureIdentities += c.length;
      for (const h of perHuman.keys()) merged.add(h);
    }
    for (const k of perHuman.values()) same += choose2(k);
  }
  return {
    same,
    total,
    clusters,
    impure,
    impureIdentities,
    humansWronglyMerged: merged.size,
    largest,
  };
}

/**
 * Does the incremental index hold the same partition as a whole-graph rebuild?
 *
 * `components()` replays every open link into its own union-find; `ClusterIndex`
 * instead repoints identities onto a surviving member as each link is applied.
 * Agreement between the two is a real assertion about the incremental path, not
 * a restatement of it. `comps` partitions every id, so checking that each
 * component maps to a distinct member of the same size — and that every id in it
 * reports that member — is a bijection in both directions.
 */
function agrees(comps: readonly (readonly string[])[], ix: ClusterIndex): boolean {
  const seen = new Set<string>();
  for (const c of comps) {
    const member = ix.memberIdOf(c[0] as string);
    if (seen.has(member)) return false;
    seen.add(member);
    if (ix.clusterSize(c[0] as string) !== c.length) return false;
    for (const id of c) if (ix.memberIdOf(id) !== member) return false;
  }
  return true;
}

interface Scored {
  a: string;
  b: string;
  bd: ScoreBreakdown;
}

/** Run the full pipeline over a fixture and measure it against the truth. */
export function runHarness(fixture: Fixture, options: HarnessOptions = {}): HarnessReport {
  const cfg = options.scoring ?? DEFAULT_SCORING;
  const seededNegatives = options.seededNegatives ?? 200;
  const excludedDomainThreshold = options.excludedDomainThreshold ?? 500;
  const sampleLimit = options.sampleLimit ?? 25;
  const timings: Record<string, number> = {};
  const started = performance.now();
  let last = started;
  const mark = (label: string): void => {
    const now = performance.now();
    timings[label] = Math.round(now - last);
    last = now;
  };

  const { identities, truth } = fixture;
  const byId = new Map<string, Identity>();
  for (const i of identities) byId.set(i.id, i);
  const ids = identities.map((i) => i.id);

  // -- activity per identity -------------------------------------------------
  // Two things come out of the same pass: the event *count*, which is the review
  // queue's priority multiplier, and the *shape* (first event, active weeks,
  // topic tokens) the scorer reads through `ScoringContext.activity`. The engine
  // does the same from `activity_events`; see `packages/engine/src/match.ts`.
  const activity = new Map<string, number>();
  const eventsOf = new Map<string, typeof fixture.activity>();
  const byExternal = new Map<string, string>();
  for (const i of identities) byExternal.set(`${i.connectionId}:${i.externalId}`, i.id);
  for (const e of fixture.activity) {
    const id = byExternal.get(`${e.connectionId}:${e.identityExternalId}`);
    if (id === undefined) continue;
    activity.set(id, (activity.get(id) ?? 0) + 1);
    const list = eventsOf.get(id);
    if (list === undefined) eventsOf.set(id, [e]);
    else list.push(e);
  }
  const shapes = new Map<string, ActivityShape>();
  for (const [id, events] of eventsOf) shapes.set(id, activityShape(events));
  const joinWindowShare = joinWindowShares(identities, shapes);

  // -- excluded domains ------------------------------------------------------
  const domainCounts = new Map<string, number>();
  for (const i of identities) {
    const seen = new Set<string>();
    for (const o of i.observations) {
      if (o.field !== 'email' && o.field !== 'commit_email') continue;
      const d = companyDomainFromEmail(o.value);
      if (d !== null) seen.add(d);
    }
    for (const d of seen) domainCounts.set(d, (domainCounts.get(d) ?? 0) + 1);
  }
  const excludedDomains = new Set<string>();
  for (const [d, n] of domainCounts) if (n > excludedDomainThreshold) excludedDomains.add(d);

  // -- keys, counts ----------------------------------------------------------
  const keys: IdentityKey[] = [];
  const keysOf = new Map<string, Set<string>>();
  const counts = new Map<string, number>();
  for (const i of identities) {
    const ks = blockingKeys(i, { excludedDomains });
    const set = new Set<string>();
    for (const k of ks) {
      keys.push(k);
      const kid = keyId(k.kind, k.value);
      set.add(kid);
      counts.set(kid, (counts.get(kid) ?? 0) + 1);
    }
    keysOf.set(i.id, set);
  }
  // The same function the database path calls: per population and
  // per account, and computed once so the fixture cannot measure a guard the
  // engine does not apply.
  const emailCounts = emailSourceCounts(identities);
  mark('keys');

  // -- seeded negatives on truth pairs that share a blocking key ------------
  const idsOfHuman = new Map<string, string[]>();
  for (const id of ids) {
    const h = truth.get(id) ?? id;
    const list = idsOfHuman.get(h);
    if (list === undefined) idsOfHuman.set(h, [id]);
    else list.push(id);
  }
  const negativeCandidates: Array<[string, string]> = [];
  for (const list of idsOfHuman.values()) {
    if (list.length < 2) continue;
    for (let x = 0; x < list.length; x += 1) {
      for (let y = x + 1; y < list.length; y += 1) {
        const a = list[x] as string;
        const b = list[y] as string;
        const ka = keysOf.get(a) as Set<string>;
        const kb = keysOf.get(b) as Set<string>;
        let shared = false;
        for (const k of ka) {
          if (kb.has(k)) {
            shared = true;
            break;
          }
        }
        if (shared) negativeCandidates.push(a < b ? [a, b] : [b, a]);
      }
    }
  }
  const negRng = Rng.from(`${fixture.options.seed}/negatives`);
  negRng.shuffle(negativeCandidates);
  const negatives: NegativeAssertion[] = negativeCandidates
    .slice(0, seededNegatives)
    .map(([a, b], i) => ({
      aIdentityId: a,
      bIdentityId: b,
      author: { type: 'user', id: 'oracle' },
      groupId: `neg-${i}`,
      reason: 'seeded by harness',
    }));
  const negativePairs = new Set(negatives.map((n) => pairKey(n.aIdentityId, n.bIdentityId)));
  const negByIdentity = new Map<string, string[]>();
  for (const n of negatives) {
    for (const [x, y] of [
      [n.aIdentityId, n.bIdentityId],
      [n.bIdentityId, n.aIdentityId],
    ] as const) {
      const list = negByIdentity.get(x);
      if (list === undefined) negByIdentity.set(x, [y]);
      else list.push(y);
    }
  }

  // -- candidates ------------------------------------------------------------
  const cand = candidatePairs(identities, keys, counts, { negatives });
  const droppedByKind: Record<string, number> = {};
  for (const d of cand.dropped) droppedByKind[d.kind] = (droppedByKind[d.kind] ?? 0) + 1;
  mark('pairs');

  // -- scoring ---------------------------------------------------------------
  const ctx: ScoringContext = {
    keyCounts: counts,
    employerDomains: employerDomainsFromKeys(keys),
    emailSourceCounts: emailCounts,
    activity: shapes,
    joinWindowShare,
  };
  const tallies = new Map<
    string,
    {
      signal: string;
      variant: string;
      outcome: 'agree' | 'disagree';
      configured: number;
      same: number;
      different: number;
    }
  >();
  let priorSame = 0;
  let priorDifferent = 0;
  let negativesInCandidates = 0;
  const autos: Scored[] = [];
  const reviews: Scored[] = [];
  const wrongAutoLinks: LinkSample[] = [];
  const csvViolationSamples: LinkSample[] = [];
  const ignoredTruthPairs: LinkSample[] = [];
  /** Logit of the review floor, for the avatar-disagreement counterfactual below. */
  const reviewLogit = Math.log(cfg.reviewThreshold / (1 - cfg.reviewThreshold));
  let ignoredOnAvatarDisagree = 0;
  const sample = (a: string, b: string, method: string, bd: ScoreBreakdown): LinkSample => ({
    a,
    b,
    method,
    p: bd.p,
    evidence: [
      ...bd.evidence,
      ...bd.guards.map((g) => `guard: ${g}`),
      ...bd.forcedReview.map((f) => `forced: ${f}`),
    ],
  });
  /** pairKey → decision at scoring time, for truth pairs only (recall-loss analysis). */
  const truthDecision = new Map<string, string>();
  for (const p of cand.pairs) {
    const same = truth.get(p.a) === truth.get(p.b);
    if (negativePairs.has(pairKey(p.a, p.b))) negativesInCandidates += 1;
    const bd = scorePair(byId.get(p.a) as Identity, byId.get(p.b) as Identity, ctx, cfg);
    if (same) priorSame += 1;
    else priorDifferent += 1;
    if (bd.tier === 'probabilistic') {
      for (const s of bd.signals) {
        if (s.outcome === 'missing') continue;
        const variant = s.variant ?? '';
        const k = `${s.signal}|${variant}|${s.outcome}`;
        let t = tallies.get(k);
        if (t === undefined) {
          t = {
            signal: s.signal,
            variant,
            outcome: s.outcome,
            configured: s.rawWeight,
            same: 0,
            different: 0,
          };
          tallies.set(k, t);
        }
        if (same) t.same += 1;
        else t.different += 1;
      }
    }
    if (same) {
      truthDecision.set(pairKey(p.a, p.b), bd.decision);
      if (bd.decision === 'ignore') {
        if (ignoredTruthPairs.length < sampleLimit) {
          ignoredTruthPairs.push(sample(p.a, p.b, 'ignore', bd));
        }
        const av = bd.signals.find((s) => s.signal === 'avatar' && s.outcome === 'disagree');
        if (av !== undefined && bd.logit - av.weight >= reviewLogit) ignoredOnAvatarDisagree += 1;
      }
    }
    if (bd.decision === 'auto') autos.push({ a: p.a, b: p.b, bd });
    else if (bd.decision === 'review') reviews.push({ a: p.a, b: p.b, bd });
  }
  mark('score');

  // -- auto-link pass --------------------------------------------------------
  const ix = new ClusterIndex();
  for (const id of ids) ix.add({ id, activity: activity.get(id) ?? 0 });
  const memberBlocked = (a: string, b: string): boolean => {
    const [small, other] = ix.clusterSize(a) <= ix.clusterSize(b) ? [a, b] : [b, a];
    for (const x of ix.clusterOf(small)) {
      const partners = negByIdentity.get(x);
      if (partners === undefined) continue;
      for (const y of partners) if (ix.has(y) && ix.sameCluster(y, other)) return true;
    }
    return false;
  };

  autos.sort((x, y) => {
    if (x.bd.tier !== y.bd.tier) return x.bd.tier === 'deterministic' ? -1 : 1;
    if (x.bd.pinned !== y.bd.pinned) return x.bd.pinned ? -1 : 1;
    return y.bd.p - x.bd.p || compareStrings(x.a, y.a) || compareStrings(x.b, y.b);
  });

  const links: Link[] = [];
  const byMethod: Record<string, number> = {};
  let redundant = 0;
  let forcedToReview = 0;
  let csvAutoLinks = 0;
  let csvViolations = 0;
  let negativesInLinks = 0;
  let blockedByNegative = 0;
  const addLink = (
    a: string,
    b: string,
    bd: ScoreBreakdown,
    method: Link['method'],
    by: Link['createdBy'],
  ): void => {
    if (
      by.type === 'system' &&
      truth.get(a) !== truth.get(b) &&
      wrongAutoLinks.length < sampleLimit
    ) {
      wrongAutoLinks.push(sample(a, b, method, bd));
    }
    const [x, y] = compareStrings(a, b) <= 0 ? [a, b] : [b, a];
    const link: Link & { id: string } = {
      id: `l${links.length + 1}`,
      aIdentityId: x,
      bIdentityId: y,
      confidence: bd.p,
      method,
      evidence: { evidence: bd.evidence },
      createdBy: by,
      pinned: bd.pinned,
    };
    // One link row, held once: `ix` records its own copy for the graph, the
    // array is what `components()` replays.
    links.push(link);
    if (negativePairs.has(pairKey(a, b))) negativesInLinks += 1;
    ix.link(link);
  };

  for (const s of autos) {
    if (ix.sameCluster(s.a, s.b)) {
      redundant += 1;
      continue;
    }
    if (memberBlocked(s.a, s.b)) {
      blockedByNegative += 1;
      continue;
    }
    const sa = ix.clusterSize(s.a);
    const sb = ix.clusterSize(s.b);
    let bd = s.bd;
    if (sa > 1 || sb > 1) {
      bd = scorePair(
        byId.get(s.a) as Identity,
        byId.get(s.b) as Identity,
        { ...ctx, clusterSizeA: sa, clusterSizeB: sb },
        cfg,
      );
    }
    if (bd.decision !== 'auto') {
      forcedToReview += 1;
      reviews.push({ a: s.a, b: s.b, bd });
      continue;
    }
    const method: Link['method'] =
      bd.tier === 'deterministic' ? `deterministic:${bd.rule ?? 'unknown'}` : 'probabilistic';
    byMethod[method] = (byMethod[method] ?? 0) + 1;
    const csv =
      (byId.get(s.a) as Identity).sourceKind === 'csv' ||
      (byId.get(s.b) as Identity).sourceKind === 'csv';
    if (csv) {
      csvAutoLinks += 1;
      if (method !== 'deterministic:verified_email') {
        csvViolations += 1;
        if (csvViolationSamples.length < sampleLimit)
          csvViolationSamples.push(sample(s.a, s.b, method, bd));
      }
    }
    addLink(s.a, s.b, bd, method, { type: 'system' });
  }
  const autoLinkTotal = links.length;
  mark('link');

  const compsAuto = components(ids, links);
  const autoMetrics = pairwise(compsAuto, truth);
  let clusterCheck = agrees(compsAuto, ix);
  mark('components');

  // -- review pass with oracle ----------------------------------------------
  const seenReview = new Set<string>();
  const items: ReviewItem[] = [];
  let negativesInReview = 0;
  for (const s of reviews) {
    const pk = pairKey(s.a, s.b);
    if (seenReview.has(pk)) continue;
    seenReview.add(pk);
    if (negativePairs.has(pk)) negativesInReview += 1;
    const r = upsertReviewItem({
      aIdentityId: s.a,
      bIdentityId: s.b,
      breakdown: s.bd,
      activityA90d: activity.get(s.a) ?? 0,
      activityB90d: activity.get(s.b) ?? 0,
    });
    items.push(r.item);
  }
  let accepted = 0;
  let rejected = 0;
  let stale = 0;
  let blocked = 0;
  for (const item of orderQueue(items)) {
    if (ix.sameCluster(item.aIdentityId, item.bIdentityId)) {
      stale += 1;
      continue;
    }
    if (memberBlocked(item.aIdentityId, item.bIdentityId)) {
      blocked += 1;
      continue;
    }
    if (truth.get(item.aIdentityId) === truth.get(item.bIdentityId)) {
      accepted += 1;
      addLink(item.aIdentityId, item.bIdentityId, item.breakdown, 'review', {
        type: 'user',
        id: 'oracle',
      });
    } else {
      rejected += 1;
    }
  }
  mark('review');

  const compsFinal = components(ids, links);
  clusterCheck = clusterCheck && agrees(compsFinal, ix);
  let negativesCoMembered = 0;
  for (const n of negatives)
    if (ix.sameCluster(n.aIdentityId, n.bIdentityId)) negativesCoMembered += 1;

  const byCause: Record<string, number> = {};
  const bySourcePair: Record<string, { truth: number; missed: number }> = {};
  let truthPairsScored = 0;
  let coMemberedOracle = 0;
  for (const list of idsOfHuman.values()) {
    if (list.length < 2) continue;
    for (let x = 0; x < list.length; x += 1) {
      for (let y = x + 1; y < list.length; y += 1) {
        const a = list[x] as string;
        const b = list[y] as string;
        const pk = pairKey(a, b);
        if (negativePairs.has(pk)) continue; // deliberately forbidden; not a recall question
        truthPairsScored += 1;
        const sp = [(byId.get(a) as Identity).sourceKind, (byId.get(b) as Identity).sourceKind]
          .sort()
          .join('-');
        let bucket = bySourcePair[sp];
        if (bucket === undefined) {
          bucket = { truth: 0, missed: 0 };
          bySourcePair[sp] = bucket;
        }
        bucket.truth += 1;
        if (ix.sameCluster(a, b)) {
          coMemberedOracle += 1;
          continue;
        }
        bucket.missed += 1;
        const cause = memberBlocked(a, b)
          ? 'blocked_by_negative'
          : (truthDecision.get(pk) ?? 'not_candidate');
        byCause[cause] = (byCause[cause] ?? 0) + 1;
      }
    }
  }
  mark('final');

  // -- empirical log-likelihood ratios --------------------------------------
  const llr: SignalLlr[] = [...tallies.values()]
    .map((t) => ({
      signal: t.signal,
      variant: t.variant,
      outcome: t.outcome,
      configured: t.configured,
      empirical: Math.log(
        (t.same + 0.5) / (priorSame + 1) / ((t.different + 0.5) / (priorDifferent + 1)),
      ),
      same: t.same,
      different: t.different,
    }))
    .sort(
      (x, y) =>
        // `compareStrings`, not `localeCompare`: the latter reads the host's ICU
        // locale data, so two machines can order the same report differently —
        // the hazard `packages/core/src/compare.ts` exists to name.
        compareStrings(x.signal, y.signal) ||
        compareStrings(x.outcome, y.outcome) ||
        compareStrings(x.variant, y.variant),
    );

  return {
    noise: fixture.options.noise,
    seed: fixture.options.seed,
    humans: fixture.stats.humans + fixture.stats.extraHumans,
    identities: identities.length,
    fixture: fixture.stats,
    candidates: cand.pairs.length,
    droppedKeys: cand.dropped.length,
    droppedByKind,
    excludedDomains: excludedDomains.size,
    autoLinks: { total: autoLinkTotal, byMethod, redundant, forcedToReview, blockedByNegative },
    precision: {
      value: autoMetrics.total === 0 ? 1 : autoMetrics.same / autoMetrics.total,
      samePairs: autoMetrics.same,
      coMemberedPairs: autoMetrics.total,
      clusters: autoMetrics.clusters,
      impureClusters: autoMetrics.impure,
      impureIdentities: autoMetrics.impureIdentities,
      humansWronglyMerged: autoMetrics.humansWronglyMerged,
      memberPrecision:
        autoMetrics.clusters === 0 ? 1 : 1 - autoMetrics.impure / autoMetrics.clusters,
      largestCluster: autoMetrics.largest,
    },
    recall: {
      oracle: truthPairsScored === 0 ? 1 : coMemberedOracle / truthPairsScored,
      autoOnly: truthPairsScored === 0 ? 1 : autoMetrics.same / truthPairsScored,
      truthPairs: truthPairsScored,
      coMemberedTruthPairsAuto: autoMetrics.same,
      coMemberedTruthPairsOracle: coMemberedOracle,
    },
    review: { items: items.length, accepted, rejected, stale, blocked },
    csv: { autoLinks: csvAutoLinks, violations: csvViolations },
    negatives: {
      seeded: negatives.length,
      inCandidates: negativesInCandidates,
      inLinks: negativesInLinks,
      inReview: negativesInReview,
      coMembered: negativesCoMembered,
    },
    prior: {
      configured: cfg.prior,
      empirical: Math.log((priorSame + 0.5) / (priorDifferent + 0.5)),
      samePairs: priorSame,
      differentPairs: priorDifferent,
    },
    llr,
    recallLoss: { byCause, bySourcePair, ignoredOnAvatarDisagree },
    samples: { wrongAutoLinks, csvViolations: csvViolationSamples, ignoredTruthPairs },
    clusterCheck,
    timings,
    totalMs: Math.round(performance.now() - started),
  };
}

function fmt(n: number): string {
  return n.toLocaleString('en-US');
}

function padEnd(s: string, n: number): string {
  return s.length >= n ? s : s + ' '.repeat(n - s.length);
}

function padStart(s: string, n: number): string {
  return s.length >= n ? s : ' '.repeat(n - s.length) + s;
}

/** Human-readable report: summary lines plus the per-signal LLR table. */
export function formatReport(r: HarnessReport): string {
  const lines: string[] = [];
  lines.push(
    `noise=${r.noise} seed=${r.seed} humans=${fmt(r.humans)} identities=${fmt(r.identities)} candidates=${fmt(r.candidates)} dropped_keys=${fmt(r.droppedKeys)} excluded_domains=${r.excludedDomains}`,
  );
  const f = r.fixture;
  const src = f.identitiesBySource;
  lines.push(
    `fixture: slack ${fmt(src.slack)} (2nd workspace ${fmt(f.secondWorkspaceIdentities)}) · discourse ${fmt(src.discourse)} (2nd forum ${fmt(src.discourse2)}) · github ${fmt(src.github)} · csv ${fmt(src.csv)} · dup slack ${fmt(f.duplicateSlackAccounts)} · sharing full name ${((100 * f.humansSharingFullName) / Math.max(1, f.humans)).toFixed(1)}% · non-latin ${fmt(f.nonLatinHumans)} · pseudonym ${fmt(f.pseudonymHumans)} · corporate ${fmt(f.corporateHumans)} · logo avatars ${fmt(f.logoAvatarHumans)} · photo identities ${fmt(f.photoAvatarIdentities)} (different photo ${((100 * f.differentPhotoIdentities) / Math.max(1, f.photoAvatarIdentities)).toFixed(1)}%) · csv wrong/dup/homonym/trap ${fmt(f.csvWrongEmailRows)}/${fmt(f.csvDuplicateRows)}/${fmt(f.csvHomonymRows)}/${fmt(f.csvTrapRows)} · activity ${fmt(f.activityEvents)}`,
  );
  const methods = Object.entries(r.autoLinks.byMethod)
    .sort(([a], [b]) => compareStrings(a, b))
    .map(([m, n]) => `${m} ${fmt(n)}`)
    .join(' · ');
  lines.push(
    `auto links ${fmt(r.autoLinks.total)}: ${methods} (redundant ${fmt(r.autoLinks.redundant)}, forced to review ${fmt(r.autoLinks.forcedToReview)}, blocked by negative ${fmt(r.autoLinks.blockedByNegative)})`,
  );
  lines.push(
    `precision (auto, cluster-pairwise) ${r.precision.value.toFixed(4)}  ${fmt(r.precision.samePairs)} / ${fmt(r.precision.coMemberedPairs)} pairs, largest ${r.precision.largestCluster}`,
  );
  lines.push(
    `wrong merges: impure clusters ${fmt(r.precision.impureClusters)} / ${fmt(r.precision.clusters)} (member precision ${r.precision.memberPrecision.toFixed(4)}) · identities in them ${fmt(r.precision.impureIdentities)} · humans wrongly merged ${fmt(r.precision.humansWronglyMerged)}`,
  );
  lines.push(
    `recall auto-only ${r.recall.autoOnly.toFixed(4)} · with oracle ${r.recall.oracle.toFixed(4)}  ${fmt(r.recall.coMemberedTruthPairsOracle)} / ${fmt(r.recall.truthPairs)} truth pairs`,
  );
  lines.push(
    `review items ${fmt(r.review.items)} → accepted ${fmt(r.review.accepted)} · rejected ${fmt(r.review.rejected)} · stale ${fmt(r.review.stale)} · blocked ${fmt(r.review.blocked)}`,
  );
  lines.push(`csv auto-links ${fmt(r.csv.autoLinks)} · not verified-email ${r.csv.violations}`);
  lines.push(
    `negatives seeded ${r.negatives.seeded} · in candidates ${r.negatives.inCandidates} · in links ${r.negatives.inLinks} · in review ${r.negatives.inReview} · co-membered ${r.negatives.coMembered}`,
  );
  lines.push(`cluster check ${r.clusterCheck ? 'ok' : 'MISMATCH'}`);
  const causes = Object.entries(r.recallLoss.byCause)
    .sort(([, a], [, b]) => b - a)
    .map(([k, v]) => `${k} ${fmt(v)}`)
    .join(' · ');
  lines.push(
    `recall loss by cause: ${causes} · of which ignored on avatar disagreement alone ${fmt(r.recallLoss.ignoredOnAvatarDisagree)}`,
  );
  const sourcePairs = Object.entries(r.recallLoss.bySourcePair)
    .sort(([a], [b]) => compareStrings(a, b))
    .map(([k, v]) => `${k} ${(1 - v.missed / Math.max(1, v.truth)).toFixed(3)} (${fmt(v.truth)})`)
    .join(' · ');
  lines.push(`recall by source pair: ${sourcePairs}`);
  lines.push(
    `prior configured ${r.prior.configured.toFixed(2)} · empirical ${r.prior.empirical.toFixed(2)}  (${fmt(r.prior.samePairs)} same / ${fmt(r.prior.differentPairs)} different)`,
  );
  lines.push('');
  lines.push(
    `${padEnd('signal', 20)}${padEnd('variant', 16)}${padEnd('outcome', 10)}${padStart('weight', 8)}${padStart('emp. LLR', 10)}${padStart('n_same', 10)}${padStart('n_diff', 10)}`,
  );
  for (const s of r.llr) {
    lines.push(
      `${padEnd(s.signal, 20)}${padEnd(s.variant, 16)}${padEnd(s.outcome, 10)}${padStart(s.configured.toFixed(1), 8)}${padStart(s.empirical.toFixed(2), 10)}${padStart(fmt(s.same), 10)}${padStart(fmt(s.different), 10)}`,
    );
  }
  const sampleBlock = (title: string, samples: readonly LinkSample[]): void => {
    if (samples.length === 0) return;
    lines.push('');
    lines.push(`${title} (first ${samples.length}):`);
    for (const w of samples) {
      lines.push(`  ${w.a} ~ ${w.b} ${w.method} p=${w.p.toFixed(3)}`);
      for (const e of w.evidence) lines.push(`      ${e}`);
    }
  };
  sampleBlock('wrong auto-links', r.samples.wrongAutoLinks);
  sampleBlock('csv auto-links not via verified email', r.samples.csvViolations);
  sampleBlock('truth pairs scored below the review floor', r.samples.ignoredTruthPairs);
  lines.push('');
  const t = Object.entries(r.timings)
    .map(([k, v]) => `${k} ${fmt(v)}ms`)
    .join(' · ');
  lines.push(`timings: ${t} · total ${fmt(r.totalMs)}ms`);
  return lines.join('\n');
}
