/**
 * The Members chips as one filter tree, for "Save as segment" (ADR 0036).
 *
 * Most chips are flat parameters on `/v1/members`. The rolling last-seen
 * window uses the same filter language for both the table and the segment.
 * Saving what is on screen as a segment translates them into one definition:
 * every chip as its condition in the segment vocabulary, `all`-ed with the
 * tree the builder holds.
 *
 * Nothing here compiles anything. The tree is handed to the create form, which
 * previews it through `POST /v1/segments/preview` — the one compiler — before
 * anybody presses Create.
 */
import { safeParseSegmentFilter } from '@ocmgr/core/segment-filter';
import {
  conditionsOf,
  FILTER_DEPTH_LIMIT,
  isAll,
  isAny,
  isNot,
  type SegmentCondition,
  type SegmentFilter,
} from './segment-filter.js';
import { daysAgo } from './since.js';

export interface MemberChips {
  q?: string | undefined;
  source?: string | undefined;
  tag?: string | undefined;
  organisation?: string | undefined;
  /** `true` includes the team; absent is the default, the community. */
  team?: true | 'only' | undefined;
  seen?: number | undefined;
  /** A segment id: membership of it, as the language says it. */
  segment?: string | undefined;
}

/**
 * The organisation chip as the vocabulary says it: `organisation.key`, which
 * takes exactly what the table's `organisation` parameter takes — a key or an
 * id — and means exactly one organisation.
 *
 * Separate `organisation.kind` and `organisation.name` conditions would each
 * use an EXISTS and could match different organisations: another GitHub org
 * and a corporate domain with the same derived name (`acme.io` is "Acme").
 * `packages/engine/test/community-parity.test.ts` runs this function against
 * the table, chip by chip.
 */
function organisationCondition(key: string): SegmentFilter | undefined {
  const value = key.trim();
  if (value === '') return undefined;
  return { field: 'organisation.key', op: 'any_of', value: [value] };
}

/**
 * Whether the organisation chip holds a row id rather than a key. Every key is
 * `kind:value` (`domain:acme.io`, `github:acme`) and an id is a uuid, so the
 * colon is the whole test. The chip can carry an id: the organisation page is
 * addressed by either, and its "View in Members" hands on what it was given.
 * The table reads both, but a *saved* segment should name the key, because a
 * re-derivation can give the same company a new id and leave a segment that
 * named the old one matching nobody.
 */
export function isOrganisationId(value: string): boolean {
  const v = value.trim();
  return v !== '' && !v.includes(':');
}

/** The chips and the builder's tree as the one definition a segment would save. */
export function chipsToFilter(
  chips: MemberChips,
  tree: SegmentFilter | undefined,
): SegmentFilter | null {
  const parts: SegmentFilter[] = [];
  if (chips.team !== true)
    parts.push({ field: 'contact.is_team', op: 'is', value: chips.team === 'only' });
  const q = chips.q?.trim();
  if (q !== undefined && q !== '') {
    parts.push({ field: 'contact.search', op: 'contains', value: q } as SegmentCondition);
  }
  if (chips.source !== undefined) {
    parts.push({ field: 'contact.sources', op: 'any_of', value: [chips.source] });
  }
  if (chips.tag !== undefined) {
    parts.push({ field: 'contact.tags', op: 'any_of', value: [chips.tag] });
  }
  if (chips.organisation !== undefined) {
    const org = organisationCondition(chips.organisation);
    if (org !== undefined) parts.push(org);
  }
  if (chips.segment !== undefined) {
    parts.push({ field: 'contact.segments', op: 'any_of', value: [chips.segment] });
  }
  if (chips.seen !== undefined) {
    parts.push({ field: 'contact.last_seen', op: 'within_last', value: { days: chips.seen } });
  }
  // An `all` at the top of the tree is flattened into this one, so the chips
  // do not cost the tree a level of the four it is allowed.
  if (tree !== undefined) {
    if (isAll(tree)) parts.push(...tree.all);
    else if (parts.length === 0) return tree;
    else return withChips(parts, tree);
  }
  if (parts.length === 0) return null;
  return parts.length === 1 ? (parts[0] as SegmentFilter) : { all: parts };
}

/**
 * Use the server's rolling cutoff for the list, counts and export, just as
 * for a saved segment. Team scope already has its own query parameter.
 * Keep legacy URLs that exceed the segment language's day or tree limits
 * readable through their original flat date parameter.
 */
export function memberTableFilter(
  seen: number | undefined,
  tree: SegmentFilter | undefined,
): { filter?: SegmentFilter; seenSince?: string } {
  if (seen !== undefined) {
    const combined = chipsToFilter({ team: true, seen }, tree);
    if (combined && safeParseSegmentFilter(combined).ok) return { filter: combined };
  }
  return {
    ...(tree !== undefined ? { filter: tree } : {}),
    ...(seen !== undefined ? { seenSince: daysAgo(seen) } : {}),
  };
}

/** Levels on the wire, counted the way `parseSegmentFilter` counts them. */
function depthOf(node: SegmentFilter): number {
  if (isAll(node)) return 1 + Math.max(...node.all.map(depthOf));
  if (isAny(node)) return 1 + Math.max(...node.any.map(depthOf));
  if (isNot(node)) return 1 + depthOf(node.not);
  return 1;
}

/**
 * The chips `and`-ed with a tree whose root is not an `all`.
 *
 * Wrapping is the plain answer — `{all: [...chips, tree]}` — and it costs the
 * tree a level. The Members builder offers a tree four levels deep under an
 * `any` or a "none of" root, because the table `and`s its chips in SQL rather
 * than in the tree. Wrapping that filter for "Save as segment" would exceed
 * the four-level limit. When the plain wrap would be refused, the same
 * conjunction is written without the extra level: the chips distributed into
 * each branch of an `any`, and a "none of" opened into one negation per branch
 * (De Morgan; every leaf is two-valued in the compiler, so both rewrites
 * select exactly the same people).
 */
function withChips(chips: SegmentFilter[], tree: SegmentFilter): SegmentFilter {
  const plain: SegmentFilter = { all: [...chips, tree] };
  if (depthOf(plain) <= FILTER_DEPTH_LIMIT) return plain;
  const rewritten = distribute(chips, tree);
  return depthOf(rewritten) <= FILTER_DEPTH_LIMIT &&
    conditionsOf(rewritten).length <= MAX_CONDITIONS
    ? rewritten
    : plain;
}

/** `MAX_FILTER_CONDITIONS` from `@ocmgr/core`. */
const MAX_CONDITIONS = 50;

function distribute(chips: SegmentFilter[], node: SegmentFilter): SegmentFilter {
  if (isAll(node)) return { all: [...chips, ...node.all] };
  if (isAny(node)) return { any: flattenAny(node).map((branch) => distribute(chips, branch)) };
  if (isNot(node) && isAny(node.not)) {
    return { all: [...chips, ...flattenAny(node.not).map(negate)] };
  }
  return { all: [...chips, node] };
}

/** `any` inside `any` is the same `any`, a level shallower. */
function flattenAny(node: { any: SegmentFilter[] }): SegmentFilter[] {
  return node.any.flatMap((branch) => (isAny(branch) ? flattenAny(branch) : [branch]));
}

function negate(node: SegmentFilter): SegmentFilter {
  return isNot(node) ? node.not : { not: node };
}
