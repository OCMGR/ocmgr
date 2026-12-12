/**
 * What an identity's activity says about *who it is*.
 *
 * The matcher reads observations — names, handles, emails, avatars — and every
 * one of them is something a person typed into a profile. An export-only Slack
 * workspace has almost none of it: no email, one display name, one handle the
 * name predicts. What it does have, in quantity,
 * is `activity_events`: when this account was present and where.
 *
 * `activityShape` reduces those events to three facts small enough to hand the
 * scorer for every identity in a workspace at once:
 *
 * - `first` — the earliest event. A **join proxy** for the sources that publish
 *   no join date, which is both Slack connectors and the Discourse importer;
 *   only GitHub (`created_at`) and a mapped CSV column carry a real one.
 * - `weeks` — the distinct weeks the identity was active in. Two accounts of
 *   one person overlap here; two strangers who happen to share a name do not,
 *   unless they were both around the same weeks, which is what the weight has
 *   to be priced against rather than assumed away.
 * - `topics` — tokens from the activity's `ref`: the Slack channel, the
 *   Discourse category, the GitHub repository. One vocabulary across sources,
 *   so "posts in #billing" and "commits to org/billing" are comparable.
 *
 * Everything here is derived, never stored: the engine recomputes it from
 * `activity_events` per match run, the harness from the fixture's events, and
 * both hand it to `scorePair` through `ScoringContext.activity`. Nothing is
 * written back as an observation, which would be a second copy of a fact the
 * events already hold and would grow without bound (ADR 0016 — observations are
 * append-only).
 */

import type { Identity } from './types.js';

const WEEK = 7 * 86_400_000;

/** Derived per-identity activity facts. Compact: three small arrays per identity. */
export interface ActivityShape {
  /** Earliest activity, ms since the epoch, or `undefined` when there is none. */
  first: number | undefined;
  /** Distinct week numbers (`floor(ms / 7d)`) with activity, ascending. */
  weeks: readonly number[];
  /** Distinct topic tokens from the activity refs, sorted. */
  topics: readonly string[];
}

export const EMPTY_ACTIVITY_SHAPE: ActivityShape = { first: undefined, weeks: [], topics: [] };

/**
 * Refs that locate an activity without saying anything about its subject.
 * `#general` is where a community says hello; two people both posting there is
 * not a shared interest, and admitting it would make the topic overlap of any
 * two chatty accounts look identical.
 */
const GENERIC_REFS: ReadonlySet<string> = new Set([
  'general',
  'random',
  'help',
  'support',
  'off-topic',
  'offtopic',
  'lounge',
  'chat',
  'introductions',
  'intros',
  'announcements',
  'main',
  'master',
  'test',
  'tests',
  'www',
  'com',
  'org',
  'github',
  'slack',
]);

/** Shortest token worth reading as a topic. */
const MIN_TOKEN = 3;

/**
 * Topic tokens for one activity ref.
 *
 * A ref is a channel (`#billing`, `billing`), a category (`api-design`) or a
 * repository (`org/webhooks-sdk`, and occasionally a full URL). The owner is
 * dropped — every repo in a one-org backfill shares it, so it discriminates
 * nothing — and what is left is split on the separators people actually use.
 */
export function topicTokens(ref: string | null | undefined): string[] {
  if (ref === null || ref === undefined) return [];
  let s = ref.trim().toLowerCase();
  if (s.length === 0) return [];
  s = s.replace(/^https?:\/\//, '');
  // A path keeps its last segment: `org/repo` is the repo, `forum.example.org/c/api` the category.
  const segments = s.split('/').filter((x) => x.length > 0);
  const tail = (segments[segments.length - 1] ?? s).replace(/^#/, '');
  if (GENERIC_REFS.has(tail)) return [];
  const out: string[] = [];
  for (const token of tail.split(/[^a-z0-9]+/)) {
    if (token.length < MIN_TOKEN) continue;
    if (GENERIC_REFS.has(token)) continue;
    if (/^\d+$/.test(token)) continue;
    if (!out.includes(token)) out.push(token);
  }
  return out;
}

/** One activity event, as much of it as the shape reads. */
export interface ActivityRow {
  occurredAt: string | number | Date;
  ref?: string | null | undefined;
}

function ms(at: ActivityRow['occurredAt']): number | undefined {
  const t = at instanceof Date ? at.getTime() : typeof at === 'number' ? at : Date.parse(at);
  return Number.isFinite(t) ? t : undefined;
}

/** Reduce one identity's activity events to its shape. */
export function activityShape(rows: Iterable<ActivityRow>): ActivityShape {
  let first: number | undefined;
  const weeks = new Set<number>();
  const topics = new Set<string>();
  for (const row of rows) {
    const t = ms(row.occurredAt);
    if (t === undefined) continue;
    if (first === undefined || t < first) first = t;
    weeks.add(Math.floor(t / WEEK));
    for (const token of topicTokens(row.ref)) topics.add(token);
  }
  return {
    first,
    weeks: [...weeks].sort((a, b) => a - b),
    topics: [...topics].sort(),
  };
}

/** `|a ∩ b| / |a ∪ b|` over two sorted, deduplicated numeric arrays. */
export function jaccard(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  let i = 0;
  let j = 0;
  let shared = 0;
  while (i < a.length && j < b.length) {
    const x = a[i] as number;
    const y = b[j] as number;
    if (x === y) {
      shared += 1;
      i += 1;
      j += 1;
    } else if (x < y) i += 1;
    else j += 1;
  }
  const union = a.length + b.length - shared;
  return union === 0 ? 0 : shared / union;
}

/** Shared members of two sorted, deduplicated string arrays. */
export function sharedTokens(a: readonly string[], b: readonly string[]): string[] {
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const x = a[i] as string;
    const y = b[j] as string;
    if (x === y) {
      out.push(x);
      i += 1;
      j += 1;
    } else if (x < y) i += 1;
    else j += 1;
  }
  return out;
}

/** Number of shared weeks between two shapes. */
export function sharedWeeks(a: readonly number[], b: readonly number[]): number {
  let i = 0;
  let j = 0;
  let shared = 0;
  while (i < a.length && j < b.length) {
    const x = a[i] as number;
    const y = b[j] as number;
    if (x === y) {
      shared += 1;
      i += 1;
      j += 1;
    } else if (x < y) i += 1;
    else j += 1;
  }
  return shared;
}

/**
 * Earliest stated join date of an identity, else its first activity — the same
 * order `scorePair` reads them in, exported so the counting pass below and the
 * scorer cannot drift apart.
 */
export function identityStart(
  identity: Identity,
  shape: ActivityShape | undefined,
): number | undefined {
  let joined: number | undefined;
  for (const o of identity.observations) {
    if (o.field !== 'joined_at') continue;
    const t = Date.parse(o.value);
    if (!Number.isNaN(t) && (joined === undefined || t < joined)) joined = t;
  }
  return joined ?? shape?.first;
}

/**
 * `${sourceKind}:${week}` → the share of that source's identities that started
 * in that week, for `ScoringContext.joinWindowShare`.
 *
 * The denominator is the source, not the workspace: a Slack export whose first
 * day is the same for four hundred people says nothing about GitHub, and
 * dividing by everything would hide it.
 */
export function joinWindowShares(
  identities: readonly Identity[],
  activity: ReadonlyMap<string, ActivityShape> = new Map(),
): Map<string, number> {
  const perSource = new Map<string, number>();
  const counts = new Map<string, number>();
  for (const identity of identities) {
    const at = identityStart(identity, activity.get(identity.id));
    if (at === undefined) continue;
    perSource.set(identity.sourceKind, (perSource.get(identity.sourceKind) ?? 0) + 1);
    const key = `${identity.sourceKind}:${Math.floor(at / WEEK)}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const out = new Map<string, number>();
  for (const [key, n] of counts) {
    const source = key.slice(0, key.lastIndexOf(':'));
    const total = perSource.get(source) ?? n;
    out.set(key, total === 0 ? 0 : n / total);
  }
  return out;
}
