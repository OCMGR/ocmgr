/**
 * Spike summary: the matching numbers read back from the graph after a full ingest → match → profiles run, plus an optional
 * ground-truth check for fixture communities.
 */
import { compareStrings } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { isNull, sql } from 'drizzle-orm';

const { identities, links, members, reviewItems } = schema;

export interface SignalTally {
  signal: string;
  variant: string;
  /** Agreeing occurrences in open auto-links' evidence. */
  links: number;
  /** Agreeing occurrences in open review items' breakdowns. */
  review: number;
}

export interface SpikeSummary {
  identities_by_source: Record<string, number>;
  deterministic_links: { total: number; by_rule: Record<string, number> };
  probabilistic_auto_links: number;
  /** Links created by a human decision (`review`, `manual`, `undo`, `import`). */
  other_links: Record<string, number>;
  review_open: number;
  review_by_status: Record<string, number>;
  /** Active members. */
  members: number;
  /** Active members with exactly one identity. */
  singletons: number;
  /** Active members with more than one identity, and the largest. */
  multi_identity_members: number;
  largest_member: number;
  top_signals: SignalTally[];
}

interface LinkEvidence {
  signals?: Array<{ signal: string; variant?: string; outcome: string }>;
}

interface ReviewBreakdown {
  signals?: Array<{ signal: string; variant?: string; outcome: string }>;
}

export async function spikeSummary(tx: TenantTx, topSignals = 15): Promise<SpikeSummary> {
  const n = sql<number>`count(*)::int`;
  const bySource = await tx
    .select({ source: identities.sourceKind, n })
    .from(identities)
    .groupBy(identities.sourceKind)
    .orderBy(identities.sourceKind);
  const byMethod = await tx
    .select({ method: links.method, n })
    .from(links)
    .where(isNull(links.removedAt))
    .groupBy(links.method)
    .orderBy(links.method);
  const byStatus = await tx
    .select({ status: reviewItems.status, n })
    .from(reviewItems)
    .groupBy(reviewItems.status)
    .orderBy(reviewItems.status);
  const sizes = await tx
    .select({ size: sql<number>`count(*)::int` })
    .from(identities)
    .innerJoin(members, sql`${members.id} = ${identities.memberId}`)
    .where(sql`${members.status} = 'active'`)
    .groupBy(identities.memberId);
  let activeMembers = 0;
  let singletons = 0;
  let multi = 0;
  let largest = 0;
  for (const r of sizes) {
    activeMembers += 1;
    if (r.size === 1) singletons += 1;
    else multi += 1;
    if (r.size > largest) largest = r.size;
  }

  const tallies = new Map<string, SignalTally>();
  const tally = (
    signals: Array<{ signal: string; variant?: string; outcome: string }> | undefined,
    where: 'links' | 'review',
  ): void => {
    for (const s of signals ?? []) {
      if (s.outcome !== 'agree') continue;
      const key = `${s.signal}|${s.variant ?? ''}`;
      let t = tallies.get(key);
      if (t === undefined) {
        t = { signal: s.signal, variant: s.variant ?? '', links: 0, review: 0 };
        tallies.set(key, t);
      }
      t[where] += 1;
    }
  };
  const linkRows = await tx
    .select({ evidence: links.evidence })
    .from(links)
    .where(sql`${links.removedAt} is null and ${links.method} = 'probabilistic'`);
  for (const r of linkRows) tally((r.evidence as LinkEvidence).signals, 'links');
  const reviewRows = await tx
    .select({ breakdown: reviewItems.breakdown })
    .from(reviewItems)
    .where(sql`${reviewItems.status} = 'open'`);
  for (const r of reviewRows) tally((r.breakdown as ReviewBreakdown).signals, 'review');

  const det: Record<string, number> = {};
  const other: Record<string, number> = {};
  let detTotal = 0;
  let prob = 0;
  for (const r of byMethod) {
    if (r.method.startsWith('deterministic:')) {
      det[r.method.slice('deterministic:'.length)] = r.n;
      detTotal += r.n;
    } else if (r.method === 'probabilistic') prob = r.n;
    else other[r.method] = r.n;
  }

  return {
    identities_by_source: Object.fromEntries(bySource.map((r) => [r.source, r.n])),
    deterministic_links: { total: detTotal, by_rule: det },
    probabilistic_auto_links: prob,
    other_links: other,
    review_open: byStatus.find((r) => r.status === 'open')?.n ?? 0,
    review_by_status: Object.fromEntries(byStatus.map((r) => [r.status, r.n])),
    members: activeMembers,
    singletons,
    multi_identity_members: multi,
    largest_member: largest,
    top_signals: [...tallies.values()]
      .sort(
        (x, y) =>
          y.links + y.review - (x.links + x.review) ||
          compareStrings(x.signal, y.signal) ||
          compareStrings(x.variant, y.variant),
      )
      .slice(0, topSignals),
  };
}

export interface TruthCheck {
  /** Identities whose `source:externalId` was found in the truth map. */
  covered: number;
  uncovered: number;
  /** Cluster-pairwise precision over members: co-membered pairs sharing a human / all co-membered pairs. */
  precision: number;
  same_pairs: number;
  co_membered_pairs: number;
  /** Members holding more than one human. */
  impure_members: number;
  /** Truth pairs co-membered / truth pairs among covered identities (auto-links only; no oracle). */
  recall_auto: number;
  truth_pairs: number;
}

function choose2(n: number): number {
  return (n * (n - 1)) / 2;
}

/**
 * Measure the graph against a ground truth keyed by `source:externalId`
 * (fixture communities only). Precision is cluster-pairwise, as in the harness.
 */
export async function truthCheck(
  tx: TenantTx,
  truth: ReadonlyMap<string, string>,
): Promise<TruthCheck> {
  const rows = await tx
    .select({
      source: identities.sourceKind,
      externalId: identities.externalId,
      memberId: identities.memberId,
    })
    .from(identities);
  const byMember = new Map<string, string[]>();
  const perHuman = new Map<string, number>();
  let covered = 0;
  let uncovered = 0;
  for (const r of rows) {
    const human = truth.get(`${r.source}:${r.externalId}`);
    if (human === undefined) {
      uncovered += 1;
      continue;
    }
    covered += 1;
    perHuman.set(human, (perHuman.get(human) ?? 0) + 1);
    const list = byMember.get(r.memberId);
    if (list === undefined) byMember.set(r.memberId, [human]);
    else list.push(human);
  }
  let same = 0;
  let total = 0;
  let impure = 0;
  const counts = new Map<string, number>();
  for (const humans of byMember.values()) {
    if (humans.length < 2) continue;
    total += choose2(humans.length);
    counts.clear();
    for (const h of humans) counts.set(h, (counts.get(h) ?? 0) + 1);
    if (counts.size > 1) impure += 1;
    for (const k of counts.values()) same += choose2(k);
  }
  let truthPairs = 0;
  for (const k of perHuman.values()) truthPairs += choose2(k);
  return {
    covered,
    uncovered,
    precision: total === 0 ? 1 : same / total,
    same_pairs: same,
    co_membered_pairs: total,
    impure_members: impure,
    recall_auto: truthPairs === 0 ? 1 : same / truthPairs,
    truth_pairs: truthPairs,
  };
}
