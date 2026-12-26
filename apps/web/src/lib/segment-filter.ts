/**
 * The filter language, as this bundle understands it (ADR 0025).
 *
 * `@ocmgr/core` owns the language and its shared sentence renderer;
 * `packages/engine` compiles it to SQL. This file owns editor node IDs,
 * unfinished form state and legacy conversion for the builder. The browser-safe
 * sentence functions are re-exported from core, so every surface uses the same words.
 */
import type {
  SegmentCondition,
  SegmentConditionValue,
  SegmentFieldDescriptor,
  SegmentFilter,
  SegmentDefinition as StoredSegmentDefinition,
} from '@ocmgr/core/filter-types';
import { sourceName } from '@ocmgr/core/segment-description';

export type {
  ActivityWhere,
  SegmentCondition,
  SegmentConditionValue,
  SegmentFieldDescriptor,
  SegmentFieldType,
  SegmentFilter,
} from '@ocmgr/core/filter-types';
export type SegmentFieldGroup = SegmentFieldDescriptor['group'];

/**
 * A segment's saved filter, both vocabularies.
 *
 * Legacy definitions carry four flat keys, in snake case over `/v1`
 * (`seen_since`) and camel case inside the engine (`activeSince`). Accept
 * both so reading a saved definition does not silently drop its filter.
 */
export type SegmentDefinition = StoredSegmentDefinition & {
  seen_since?: StoredSegmentDefinition['activeSince'];
};

export const CUSTOM_FIELD_PREFIX = 'contact.custom.';

/** The legacy keys, in the order `legacyToFilter` emits them. */
export const LEGACY_KEYS = ['source', 'company', 'seen_since', 'tags', 'query'] as const;

// ---------------------------------------------------------------------------
// Reading the tree
// ---------------------------------------------------------------------------

export function isAll(node: SegmentFilter): node is { all: SegmentFilter[] } {
  return Array.isArray((node as { all?: unknown }).all);
}

export function isAny(node: SegmentFilter): node is { any: SegmentFilter[] } {
  return Array.isArray((node as { any?: unknown }).any);
}

export function isNot(node: SegmentFilter): node is { not: SegmentFilter } {
  const not = (node as { not?: unknown }).not;
  return typeof not === 'object' && not !== null;
}

export function isCondition(node: SegmentFilter): node is SegmentCondition {
  return typeof (node as { field?: unknown }).field === 'string';
}

/** Every condition in a tree, in reading order. Used for the 50-condition cap. */
export function conditionsOf(node: SegmentFilter | undefined): SegmentCondition[] {
  if (node === undefined) return [];
  if (isAll(node)) return node.all.flatMap(conditionsOf);
  if (isAny(node)) return node.any.flatMap(conditionsOf);
  if (isNot(node)) return conditionsOf(node.not);
  return isCondition(node) ? [node] : [];
}

/**
 * Is every condition in this tree finished enough to be worth asking about?
 *
 * A multi-value operator on a field with no suggestions — `contact.tags` before
 * the workspace has any — starts with no values in it, and `{"op": "any_of",
 * "value": []}` is refused by the language. Previewing it would answer 400
 * before somebody has finished typing, which reads as "your filter is wrong"
 * rather than "keep going".
 *
 * Empty strings are held too: `defaultValueFor` resets a text row's box to
 * `''` when the operator changes. Previewing that value would produce a type
 * error for an unfinished row. "Has no company" is `is_empty`, not a blank
 * string.
 *
 * A `where` nobody has filled in is not in this list: `activity.count` says
 * what it needs — 'needs a "where" saying what to count' — and that is worth
 * showing.
 */
export function filterIsReady(filter: SegmentFilter | undefined | null): boolean {
  return conditionsOf(filter ?? undefined).every((condition) => {
    if (condition.value === '') return false;
    return !(Array.isArray(condition.value) && condition.value.length === 0);
  });
}

/** Does this definition carry any of the four flat keys? */
export function hasLegacy(definition: SegmentDefinition | undefined | null): boolean {
  return legacyRows(definition).length > 0;
}

/** The legacy keys that are set, as `{key, label, value}` for a read-only row. */
export function legacyRows(
  definition: SegmentDefinition | undefined | null,
  referenceLabels: Readonly<Record<string, string>> = {},
): { key: string; label: string; value: string }[] {
  const d = definition ?? {};
  const activeSince = d.seen_since ?? d.activeSince;
  const rows: { key: string; label: string; value: string }[] = [];
  if (d.source !== undefined)
    rows.push({ key: 'source', label: 'Source', value: sourceName(d.source) });
  if (d.company !== undefined && d.company !== '') {
    rows.push({ key: 'company', label: 'Company', value: d.company });
  }
  if (activeSince !== undefined) {
    rows.push({ key: 'seen_since', label: 'Seen since', value: activeSince });
  }
  if (d.tags !== undefined && d.tags.length > 0) {
    rows.push({
      key: 'tags',
      label: 'Tags',
      value: d.tags.map((id) => referenceLabels[id] ?? id).join(', '),
    });
  }
  if (d.query !== undefined && d.query.trim() !== '') {
    rows.push({ key: 'query', label: 'Search', value: d.query });
  }
  return rows;
}

/**
 * The four flat keys as a filter, exactly as `packages/engine`'s
 * `legacyToFilter` builds it — same fields, same operators, same order, and the
 * same `null` for a definition that carries none of them.
 *
 * The order matters more than it looks: it is what the builder renders and what
 * a person then saves, so a mapping that agreed on the *set* of conditions and
 * not on their order would rewrite every converted segment's JSON on first
 * open. `test/segment-filter.test.ts` pins one example per key.
 */
export function legacyToFilter(
  definition: SegmentDefinition | undefined | null,
): SegmentFilter | null {
  const d = definition ?? {};
  const conditions: SegmentCondition[] = [];
  if (d.source !== undefined) {
    conditions.push({ field: 'contact.sources', op: 'any_of', value: [d.source] });
  }
  if (d.company !== undefined && d.company !== '') {
    conditions.push({ field: 'contact.company', op: 'contains', value: d.company });
  }
  const activeSince = d.seen_since ?? d.activeSince;
  if (activeSince !== undefined) {
    conditions.push({ field: 'contact.last_seen', op: 'after', value: activeSince });
  }
  if (d.tags !== undefined && d.tags.length > 0) {
    conditions.push({ field: 'contact.tags', op: 'any_of', value: [...d.tags] });
  }
  const q = d.query?.trim();
  if (d.query !== undefined && q !== '') {
    conditions.push({ field: 'contact.search', op: 'contains', value: d.query });
  }
  if (conditions.length === 0) return null;
  return conditions.length === 1 ? (conditions[0] as SegmentCondition) : { all: conditions };
}

// ---------------------------------------------------------------------------
// Saying it out loud
// ---------------------------------------------------------------------------

export {
  customFieldName,
  describeCondition,
  describeDefinition,
  describeFilter,
  describeWhere,
  fieldLabel,
  filterDateInput,
  shortDate,
} from '@ocmgr/core/segment-description';

// ---------------------------------------------------------------------------
// The builder's own shape
// ---------------------------------------------------------------------------

export type MatchKind = 'all' | 'any' | 'none';

export type BuilderNode =
  | { kind: 'group'; id: string; match: MatchKind; children: BuilderNode[] }
  | { kind: 'condition'; id: string; condition: SegmentCondition };

let counter = 0;
/** A key React can hold on to while a row's field, operator and value all change. */
export function nodeId(): string {
  counter += 1;
  return `n${counter}`;
}

export function emptyGroup(match: MatchKind = 'all'): BuilderNode {
  return { kind: 'group', id: nodeId(), match, children: [] };
}

// ---------------------------------------------------------------------------
// How deep the builder may go
// ---------------------------------------------------------------------------

/**
 * The builder's wire depth limit matches `MAX_FILTER_DEPTH` in `@ocmgr/core`.
 *
 * A tree deeper than this is refused by `parseSegmentFilter` — "a filter may
 * nest 4 levels deep; this is deeper" — at the call that tried to save it. The
 * builder's job is to never offer one, because a control that produces a filter
 * the server refuses, with a message about a nesting level nothing on screen
 * shows, is a dead end somebody has to guess their way out of.
 */
export const FILTER_DEPTH_LIMIT = 4;

/**
 * Wire levels: two for `none`, one for other groups or `none` of a single `all`.
 *
 * `none` is one position of one switch to the person using it and
 * `{not: {any: […]}}` on the wire — two nodes, because the language has no
 * "none of" and composing it out of the two it does have is what keeps the
 * compiler simple. A `none` root with a `none` group and a condition inside
 * costs five levels and must not be offered. A single `all` child needs no
 * synthetic `any`, so that `none` group costs only one level.
 */
export function groupCost(match: MatchKind, children: readonly BuilderNode[] = []): number {
  // not(all(...)) needs no synthetic any wrapper around its single group.
  const singleAll =
    children.length === 1 && children[0]?.kind === 'group' && children[0].match === 'all';
  return match === 'none' && !singleAll ? 2 : 1;
}

/** The deepest path through this node once `toFilter` has written it out. */
export function wireDepth(node: BuilderNode): number {
  if (node.kind === 'condition') return 1;
  const children = node.children.map(wireDepth);
  // An empty group is dropped on the way out, but it is about to hold a
  // condition, and offering a control that only fails once it is used is worse
  // than not offering it.
  return groupCost(node.match, node.children) + (children.length === 0 ? 1 : Math.max(...children));
}

/**
 * Fields whose values name this workspace's own tags or segments. Their
 * example ("champion", "Champions") is somebody else's data and could fail
 * preview or save with "unknown tag". These fields start empty so the row
 * asks for a value from this workspace.
 */
const REFERENCE_FIELDS = new Set(['contact.tags', 'contact.segments', 'organisation.tags']);

/**
 * A field's first condition: its own `example`'s operator and shape, so a
 * number, a date window or an activity clause starts valid.
 *
 * Free text and free-text lists start empty, with the example as a
 * placeholder (`exampleHint`), so applying a condition cannot filter for a
 * company nobody typed. Apply waits until the row has a value.
 */
export function conditionFor(field: SegmentFieldDescriptor): SegmentCondition {
  const op = field.example.op ?? field.operators[0] ?? 'is';
  const base: SegmentCondition = { field: field.id, op };
  if (REFERENCE_FIELDS.has(field.id)) return { ...base, value: [] };
  if (field.example.field === field.id) {
    const value = field.example.value;
    const madeUp =
      typeof value === 'string' ||
      (Array.isArray(value) && value.some((v) => !(field.values ?? []).includes(String(v))));
    if (madeUp) {
      const start = defaultValueFor(field, op);
      if (start !== undefined) base.value = start;
    } else if (value !== undefined) base.value = value;
    if (field.example.where !== undefined) {
      /*
       * The example's source, types and channel name somebody else's data.
       * Start on any source and type, keeping only the period, so the initial
       * count does not depend on a connection the workspace may not have.
       */
      const { source: _source, types: _types, channel: _channel, ...neutral } = field.example.where;
      if (Object.keys(neutral).length > 0) base.where = neutral;
    }
    return base;
  }
  const value = defaultValueFor(field, op);
  if (value !== undefined) base.value = value;
  return base;
}

/** "e.g. acme": a field's example value, offered as a placeholder rather than a value. */
export function exampleHint(field: SegmentFieldDescriptor): string | undefined {
  if (field.example.field !== field.id) return undefined;
  const value = field.example.value;
  if (typeof value === 'string' && value !== '') return `e.g. ${value}`;
  if (Array.isArray(value) && typeof value[0] === 'string') return `e.g. ${value[0]}`;
  return undefined;
}

export function isDayWindow(op: string): boolean {
  return op === 'within_last' || op === 'not_within_last' || op === 'within_next';
}

// The number displayed in the editor must also be the value sent on save.
export function dayWindowValue(value?: SegmentConditionValue): { days: number } {
  return typeof value === 'object' && !Array.isArray(value) ? value : { days: 30 };
}

/** Keep the original cutoff or window when only the date comparison changes. */
export function defaultValueFor(
  field: SegmentFieldDescriptor,
  op: string,
  previous?: SegmentConditionValue,
): SegmentConditionValue | undefined {
  if (op === 'is_empty' || op === 'is_not_empty') return undefined;
  if (op === 'between') return [0, 0];
  if (isDayWindow(op)) return dayWindowValue(previous);
  if (op === 'any_of' || op === 'none_of') {
    const first = field.values?.[0];
    return first === undefined ? [] : [first];
  }
  if (op === 'before' || op === 'after') {
    if (typeof previous === 'string') return previous;
    // Match a day chosen explicitly in the date input.
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    return today.toISOString();
  }
  if (['eq', 'ne', 'gt', 'gte', 'lt', 'lte'].includes(op)) return 0;
  if (field.type === 'boolean') return true;
  return '';
}

/** Whether an operator takes a value at all. */
export function takesValue(op: string): boolean {
  return op !== 'is_empty' && op !== 'is_not_empty';
}

// ---------------------------------------------------------------------------
// Between the builder's shape and the wire's
// ---------------------------------------------------------------------------

/**
 * A saved filter as a tree the builder can edit.
 *
 * `{not: {any: […]}}` comes back as one **none** group rather than as a `not`
 * wrapping an `any`, because that is what the person who built it chose: three
 * controls deep for a thing they picked from a three-way switch would be a
 * round trip that loses the shape of their own filter.
 */
export function toBuilder(filter: SegmentFilter | undefined | null): BuilderNode {
  if (filter === undefined || filter === null) return emptyGroup('all');
  if (isNot(filter)) {
    const inner = filter.not;
    if (isAny(inner)) {
      return { kind: 'group', id: nodeId(), match: 'none', children: inner.any.map(toBuilder) };
    }
    return { kind: 'group', id: nodeId(), match: 'none', children: [toBuilder(inner)] };
  }
  if (isAll(filter)) {
    return { kind: 'group', id: nodeId(), match: 'all', children: filter.all.map(toBuilder) };
  }
  if (isAny(filter)) {
    return { kind: 'group', id: nodeId(), match: 'any', children: filter.any.map(toBuilder) };
  }
  if (isCondition(filter)) return { kind: 'condition', id: nodeId(), condition: filter };
  return emptyGroup('all');
}

/** A root node the builder can always edit: the tree, or an empty `all` group. */
export function toBuilderRoot(filter: SegmentFilter | undefined | null): BuilderNode {
  const node = toBuilder(filter);
  if (node.kind === 'group') return node;
  return { kind: 'group', id: nodeId(), match: 'all', children: [node] };
}

/**
 * The tree back on the wire, or `null` when there is nothing in it.
 *
 * `null` rather than `{all: []}` for the reason `segmentPredicate` returns it:
 * an empty group is not "match nobody", it is "no filter", and a segment with
 * no filter is a perfectly good segment of the people somebody added by hand.
 * Empty groups are dropped on the way out for the same reason — a group
 * somebody opened and did not fill in should not narrow anything.
 */
export function toFilter(node: BuilderNode): SegmentFilter | null {
  if (node.kind === 'condition') return node.condition;
  const children = node.children
    .map((c) => toFilter(c))
    .filter((c): c is SegmentFilter => c !== null);
  if (children.length === 0) return null;
  if (node.match === 'all') return { all: children };
  if (node.match === 'any') return { any: children };
  if (children.length === 1 && children[0] && isAll(children[0])) return { not: children[0] };
  return { not: { any: children } };
}

// ---------------------------------------------------------------------------
// Editing the tree
// ---------------------------------------------------------------------------

/** Replace the node with this id, or drop it when `next` is `null`. */
export function replaceNode(
  node: BuilderNode,
  id: string,
  next: BuilderNode | null,
): BuilderNode | null {
  if (node.id === id) return next;
  if (node.kind !== 'group') return node;
  const children = node.children
    .map((c) => replaceNode(c, id, next))
    .filter((c): c is BuilderNode => c !== null);
  return { ...node, children };
}

/** Append a child to the group with this id. */
export function appendTo(node: BuilderNode, groupId: string, child: BuilderNode): BuilderNode {
  if (node.kind !== 'group') return node;
  if (node.id === groupId) return { ...node, children: [...node.children, child] };
  return { ...node, children: node.children.map((c) => appendTo(c, groupId, child)) };
}
