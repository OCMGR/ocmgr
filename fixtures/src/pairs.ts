/**
 * Scored candidate pairs with their ground truth, for a measurement that is not
 * the gate.
 *
 * `runHarness` is what prices the weights and holds the ratchets; it reports
 * aggregates and does not hand back a breakdown per pair, which is exactly what
 * a calibration run needs (ADR 0035, Phase A). This is its scoring preamble —
 * activity shapes, excluded domains, blocking keys, counts, email-source counts
 * and `scorePair` — with the seeded negative assertions left out, because a
 * calibration measures the model against the truth rather than against a
 * simulated reviewer's corrections.
 *
 * It is deliberately a sibling of the harness rather than a refactor of it: the
 * harness's numbers gate every weight change in the product, and nothing that
 * only feeds a report is worth the risk of moving one of them by accident.
 * `test/pairs.test.ts` asserts the two agree on the candidate set.
 */
import {
  type ActivityShape,
  activityShape,
  blockingKeys,
  candidatePairs,
  companyDomainFromEmail,
  DEFAULT_SCORING,
  emailSourceCounts,
  employerDomainsFromKeys,
  type Identity,
  type IdentityKey,
  joinWindowShares,
  keyId,
  type ScoreBreakdown,
  type ScoringConfig,
  type ScoringContext,
  scorePair,
} from '@ocmgr/core';
import type { Fixture } from './generate.js';

export interface FixturePair {
  a: string;
  b: string;
  /** Ground truth: the two accounts belong to one generated human. */
  same: boolean;
  breakdown: ScoreBreakdown;
}

export interface FixturePairsResult {
  byId: Map<string, Identity>;
  pairs: FixturePair[];
}

export interface FixturePairsOptions {
  scoring?: ScoringConfig;
  excludedDomainThreshold?: number;
}

export function fixturePairs(
  fixture: Fixture,
  options: FixturePairsOptions = {},
): FixturePairsResult {
  const cfg = options.scoring ?? DEFAULT_SCORING;
  const excludedDomainThreshold = options.excludedDomainThreshold ?? 500;
  const { identities, truth } = fixture;
  const byId = new Map<string, Identity>(identities.map((i) => [i.id, i]));

  const eventsOf = new Map<string, typeof fixture.activity>();
  const byExternal = new Map<string, string>();
  for (const i of identities) byExternal.set(`${i.connectionId}:${i.externalId}`, i.id);
  for (const e of fixture.activity) {
    const id = byExternal.get(`${e.connectionId}:${e.identityExternalId}`);
    if (id === undefined) continue;
    const list = eventsOf.get(id);
    if (list === undefined) eventsOf.set(id, [e]);
    else list.push(e);
  }
  const shapes = new Map<string, ActivityShape>();
  for (const [id, events] of eventsOf) shapes.set(id, activityShape(events));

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

  const keys: IdentityKey[] = [];
  const counts = new Map<string, number>();
  for (const i of identities) {
    for (const k of blockingKeys(i, { excludedDomains })) {
      keys.push(k);
      const kid = keyId(k.kind, k.value);
      counts.set(kid, (counts.get(kid) ?? 0) + 1);
    }
  }

  const ctx: ScoringContext = {
    keyCounts: counts,
    employerDomains: employerDomainsFromKeys(keys),
    emailSourceCounts: emailSourceCounts(identities),
    activity: shapes,
    joinWindowShare: joinWindowShares(identities, shapes),
  };
  const cand = candidatePairs(identities, keys, counts, { negatives: [] });
  const pairs: FixturePair[] = [];
  for (const p of cand.pairs) {
    const a = byId.get(p.a);
    const b = byId.get(p.b);
    if (a === undefined || b === undefined) continue;
    pairs.push({
      a: p.a,
      b: p.b,
      same: truth.get(p.a) === truth.get(p.b),
      breakdown: scorePair(a, b, ctx, cfg),
    });
  }
  return { byId, pairs };
}
