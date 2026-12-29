/**
 * Survivorship: the per-field golden record for a member, with a `why` record per
 * field that names the winner, the rule it won on, and every candidate it beat.
 *
 * Rule order: override > source rank > observed_at desc > completeness. Multi-valued
 * fields (emails, commit emails, URLs, cross-references) union every distinct value
 * with per-value provenance. Pure and idempotent: same observations, same profile.
 *
 * The record is what the member *is*, not everything observed about them:
 * `NON_PROFILE_FIELDS` never appears in it.
 *
 * `retractions` is what an identity's source has since explicitly cleared. Its
 * observations up to that instant stop being candidates, and stay in `why`
 * with `lost_on: 'source_cleared'`, so the history is explained rather than
 * dropped. Other identities' values for the field are untouched.
 */

import { compareInstants, compareStrings } from './compare.js';
import { canonicalUrl, samePageKey } from './normalise/url.js';
import {
  type Identity,
  type MemberProfile,
  MULTI_VALUED_FIELDS,
  NON_PROFILE_FIELDS,
  type Observation,
  type ObservationField,
  type ProfileOverride,
  SOURCE_RANK,
  type SourceKind,
  type WhyConsidered,
  type WhyRecord,
  type WhyRule,
} from './types.js';

export interface SurvivorshipInput {
  memberId: string;
  identities: readonly Identity[];
  /** Overrides for this member; removed ones (`removedAt` set) are ignored. */
  overrides?: readonly ProfileOverride[];
  /** Fields to compute; default = every field with at least one observation or override. */
  fields?: readonly ObservationField[];
  /** Override the default source ranking. */
  sourceRank?: Readonly<Record<SourceKind, number>>;
  version?: number;
  retractions?: SourceRetractions;
}

/** identity id → field → the instant at or before which its observations are retracted. */
export type SourceRetractions = ReadonlyMap<string, ReadonlyMap<ObservationField, string>>;

interface Candidate {
  obsId: string;
  identityId: string;
  source: SourceKind;
  rank: number;
  value: string;
  norm: string;
  observedAt: string;
  completeness: number;
}

function completenessOf(field: ObservationField, value: string): number {
  const v = value.trim();
  if (field === 'name') return v.split(/\s+/).filter((t) => t.length > 0).length * 100 + v.length;
  return v.length;
}

function normOf(o: Observation): string {
  // The stored URL key already folds the host. Folding the path loses distinct links.
  if (o.field === 'url')
    return samePageKey(o.valueNorm.trim() || canonicalUrl(o.value) || o.value.trim().toLowerCase());
  return (o.valueNorm.length > 0 ? o.valueNorm : o.value).trim().toLowerCase();
}

/** Latest observation per (identity, field), or per (identity, field, value) for multi-valued fields. */
function candidatesFor(
  field: ObservationField,
  identities: readonly Identity[],
  rank: Readonly<Record<SourceKind, number>>,
  retractions?: SourceRetractions,
): { current: Candidate[]; retracted: Candidate[] } {
  const multi = MULTI_VALUED_FIELDS.has(field);
  const latest = new Map<string, Candidate>();
  const withdrawn = new Map<string, Candidate>();
  for (const identity of identities) {
    const clearedAt = retractions?.get(identity.id)?.get(field);
    identity.observations.forEach((o, i) => {
      if (o.field !== field || o.value.trim().length === 0) return;
      const c: Candidate = {
        obsId: o.id ?? `${identity.id}:${field}:${i}`,
        identityId: identity.id,
        source: identity.sourceKind,
        rank: rank[identity.sourceKind],
        value: o.value.trim(),
        norm: normOf(o),
        observedAt: o.observedAt,
        completeness: completenessOf(field, o.value),
      };
      const key = multi ? JSON.stringify([identity.id, c.norm]) : identity.id;
      const into =
        clearedAt !== undefined && compareInstants(o.observedAt, clearedAt) <= 0
          ? withdrawn
          : latest;
      const prev = into.get(key);
      // Equal-time observations can arrive in any order (for example, multiple
      // records in one connector page). Apply the same completeness and stable
      // ID tie-breaks here as between identities, before discarding a candidate.
      if (prev === undefined || compareCandidates(c, prev) < 0) {
        into.set(key, c);
      }
    });
  }
  // A newer value from the same identity already replaces what it retracted.
  for (const key of latest.keys()) withdrawn.delete(key);
  return { current: [...latest.values()], retracted: [...withdrawn.values()] };
}

/** Best-first: rank asc, observed_at desc, completeness desc, then stable ids. */
function compareCandidates(x: Candidate, y: Candidate): number {
  return (
    x.rank - y.rank ||
    compareInstants(y.observedAt, x.observedAt) ||
    y.completeness - x.completeness ||
    compareStrings(x.identityId, y.identityId) ||
    compareStrings(x.obsId, y.obsId)
  );
}

function rankCandidates(cs: Candidate[]): Candidate[] {
  return [...cs].sort(compareCandidates);
}

function lostOn(winner: Candidate, c: Candidate): WhyConsidered['lost_on'] {
  if (c.rank !== winner.rank) return 'source_rank';
  if (compareInstants(c.observedAt, winner.observedAt) !== 0) return 'observed_at';
  if (c.completeness !== winner.completeness) return 'completeness';
  return 'tie';
}

function considered(c: Candidate, lost: WhyConsidered['lost_on']): WhyConsidered {
  return { obs: c.obsId, source: `${c.source}:${c.identityId}`, value: c.value, lost_on: lost };
}

function singleValued(
  field: ObservationField,
  cs: Candidate[],
  override: ProfileOverride | undefined,
  memberId: string,
): WhyRecord | null {
  const ranked = rankCandidates(cs);
  if (override !== undefined) {
    return {
      value: override.value,
      rule: 'override',
      chosen_obs: `override:${memberId}:${field}`,
      considered: ranked.map((c) => considered(c, 'override')),
    };
  }
  const winner = ranked[0];
  if (winner === undefined) return null;
  const rest = ranked.slice(1);
  // The rule is the first criterion that separated the winner from the runner-up.
  let rule: WhyRule = 'only_candidate';
  const runnerUp = rest[0];
  if (runnerUp !== undefined) {
    const first = lostOn(winner, runnerUp);
    rule = first === 'tie' || first === 'won' ? 'completeness' : first;
  }
  return {
    value: winner.value,
    rule,
    chosen_obs: winner.obsId,
    considered: [considered(winner, 'won'), ...rest.map((c) => considered(c, lostOn(winner, c)))],
  };
}

function multiValued(
  field: ObservationField,
  cs: Candidate[],
  override: ProfileOverride | undefined,
  memberId: string,
): WhyRecord | null {
  const ranked = rankCandidates(cs);
  if (override !== undefined) {
    return {
      value: [override.value],
      rule: 'override',
      chosen_obs: `override:${memberId}:${field}`,
      considered: ranked.map((c) => considered(c, 'override')),
    };
  }
  if (ranked.length === 0) return null;
  // One representative per distinct normalised value: the best-ranked observation of it.
  const byNorm = new Map<string, Candidate>();
  for (const c of ranked) if (!byNorm.has(c.norm)) byNorm.set(c.norm, c);
  const reps = [...byNorm.values()];
  const repIds = new Set(reps.map((r) => r.obsId));
  return {
    value: reps.map((r) => r.value),
    rule: 'union',
    chosen_obs: reps.map((r) => r.obsId),
    considered: ranked.map((c) => {
      if (repIds.has(c.obsId)) return considered(c, 'won');
      const rep = byNorm.get(c.norm) as Candidate;
      return considered(c, lostOn(rep, c));
    }),
  };
}

/** Build the golden record for a member. */
export function buildProfile(input: SurvivorshipInput): MemberProfile {
  const rank = input.sourceRank ?? SOURCE_RANK;
  const overrides = new Map<ObservationField, ProfileOverride>();
  for (const o of input.overrides ?? []) {
    if (o.memberId !== input.memberId || o.removedAt !== undefined) continue;
    const prev = overrides.get(o.field);
    if (prev === undefined || compareInstants(o.createdAt ?? '', prev.createdAt ?? '') > 0) {
      overrides.set(o.field, o);
    }
  }

  let fields: ObservationField[];
  if (input.fields !== undefined) fields = [...input.fields];
  else {
    // `NON_PROFILE_FIELDS` is skipped here and only here: an explicit `fields`
    // list is a caller asking for exactly what it named, and an override the
    // member's own operator wrote is their data by definition.
    const seen = new Set<ObservationField>(overrides.keys());
    for (const i of input.identities) {
      for (const o of i.observations) if (!NON_PROFILE_FIELDS.has(o.field)) seen.add(o.field);
    }
    fields = [...seen];
  }
  fields.sort();

  const attrs: MemberProfile['attrs'] = {};
  const why: MemberProfile['why'] = {};
  for (const field of fields) {
    const { current, retracted } = candidatesFor(field, input.identities, rank, input.retractions);
    const record = MULTI_VALUED_FIELDS.has(field)
      ? multiValued(field, current, overrides.get(field), input.memberId)
      : singleValued(field, current, overrides.get(field), input.memberId);
    const cleared = rankCandidates(retracted).map((c) => considered(c, 'source_cleared'));
    if (record === null) {
      // Nothing current, but there is a reason to give: no attribute, one `why`.
      if (cleared.length > 0)
        why[field] = { value: [], rule: 'source_cleared', chosen_obs: [], considered: cleared };
      continue;
    }
    attrs[field] = record.value;
    why[field] =
      cleared.length > 0 ? { ...record, considered: [...record.considered, ...cleared] } : record;
  }
  return { memberId: input.memberId, attrs, why, version: input.version ?? 0 };
}
