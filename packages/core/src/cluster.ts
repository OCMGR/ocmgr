/**
 * Clustering: a member is a connected component of open links (ADR 0002).
 *
 * `identities[].memberId` is a cache; links are the truth. Linking two identities
 * merges their members, unlinking re-splits one, and both return the audit records
 * and events the engine persists and publishes.
 *
 * There are two ways in, over one implementation:
 *
 * - `ClusterIndex` is a mutable index. Every operation costs work proportional to
 *   the clusters it touches, never to the size of the graph, so a run that applies
 *   25,000 links stays linear overall instead of quadratic. It returns a
 *   `ClusterDelta` — exactly the rows that changed — so a caller does not have to
 *   diff two snapshots to find out what to write.
 * - `applyLink` / `removeLink` / `splitIdentity` / `undo` are the pure functions
 *   over an immutable `ClusterState`: they build an index from the state, run the
 *   operation and return the new state. Convenient when the state is one member's
 *   worth of rows (`@ocmgr/db` loads exactly that); the cost is the O(state)
 *   copy in and out, so anything applying many links should hold a
 *   `ClusterIndex` instead.
 *
 * Membership follows the `memberId` cache, not the link graph: two identities that
 * share a member are treated as one cluster even if no link joins them (the
 * nightly `verifyCache` is what reports that disagreement). Ids for new members
 * and links come from the `ids` option so the caller controls determinism (the
 * defaults are counters over the state, which is enough for tests and replay).
 *
 * The matcher never removes links; only humans and undo do. Undo is composed from
 * the two primitives so it works under any interleaving.
 */

import { compareInstants, compareStrings } from './compare.js';
import type { Actor, Link, NegativeAssertion } from './types.js';

export interface ClusterIdentity {
  id: string;
  memberId: string;
  /** Activity used for survivor selection (e.g. total events). Default 0. */
  activity?: number;
}

export interface ClusterMember {
  id: string;
  /** ISO time; older members win ties. */
  createdAt?: string;
  status: 'active' | 'tombstone';
  /** Stable representative for a member explicitly named in a manual merge. */
  anchorIdentityId?: string;
  mergedInto?: string;
}

export interface ClusterState {
  identities: ReadonlyMap<string, ClusterIdentity>;
  members: ReadonlyMap<string, ClusterMember>;
  /** Every link ever applied; open links have no `removedAt`. */
  links: readonly Link[];
}

export type ClusterEvent =
  | { type: 'member.merged'; survivor: string; loser: string; moved: string[]; linkId: string }
  | { type: 'member.split'; from: string; to: string[]; linkId: string };

export type AuditRecord =
  | {
      action: 'member.merged';
      linkId: string;
      survivor: string;
      loser: string;
      moved: string[];
      actor: Actor;
      at?: string;
    }
  | {
      action: 'member.split';
      linkId: string;
      from: string;
      to: string[];
      /**
       * Which accounts went to which new member, and which stayed on `from`:
       * the same record `member.merged` keeps in `moved`, so which accounts
       * any member id held at any moment can be read back from
       * the audit log. Identity ids only — never an address or a name.
       */
      moves: SplitMove[];
      kept: string[];
      /** The removed link's endpoints, so undo can re-link them. */
      a: string;
      b: string;
      actor: Actor;
      reason?: string;
      at?: string;
    }
  | { action: 'link.added'; linkId: string; a: string; b: string; actor: Actor; at?: string }
  | {
      action: 'link.removed';
      linkId: string;
      a: string;
      b: string;
      actor: Actor;
      reason?: string;
      at?: string;
    }
  | {
      action: 'identity.split';
      identityId: string;
      from: string;
      to: string;
      removedLinkIds: string[];
      /**
       * Every account the split moved off `from`, by the member it ended on,
       * and every account that stayed — including the other components the
       * removed links cut loose, which `to` does not name.
       */
      moves: SplitMove[];
      kept: string[];
      negativeGroupId?: string;
      actor: Actor;
      at?: string;
    };

/** One destination of a split: the member created and the accounts it took. */
export interface SplitMove {
  to: string;
  identities: string[];
}

/**
 * The audit actions that change which member an account belongs to, and so
 * the ones that must say which accounts moved where. `link.added`
 * and `link.removed` never do on their own: a merge or a split beside them is
 * what records the change. `cache.rebuilt` is written by `@ocmgr/db`'s nightly
 * repair rather than by this module, and is listed here so the list is whole.
 */
export const MEMBERSHIP_ACTIONS = [
  'member.merged',
  'member.split',
  'identity.split',
  'cache.rebuilt',
] as const;

/** Moves grouped by destination, both levels sorted, so the record is canonical. */
function splitMoves(moved: ReadonlyMap<string, string>): SplitMove[] {
  const byMember = new Map<string, string[]>();
  for (const [identity, to] of moved) {
    const list = byMember.get(to);
    if (list === undefined) byMember.set(to, [identity]);
    else list.push(identity);
  }
  return [...byMember]
    .map(([to, identities]) => ({ to, identities: identities.sort(compareStrings) }))
    .sort((x, y) => compareStrings(x.to, y.to));
}

export interface ClusterResult {
  state: ClusterState;
  events: ClusterEvent[];
  audit: AuditRecord[];
}

/**
 * What one operation changed, and nothing else. A caller that persists the graph
 * writes these rows directly instead of diffing two `ClusterState`s.
 */
export interface ClusterDelta {
  events: ClusterEvent[];
  audit: AuditRecord[];
  /** Identities whose cached `memberId` changed. */
  moved: { identityId: string; from: string; to: string }[];
  /** Members created by the operation, in creation order. */
  createdMembers: ClusterMember[];
  /** Members tombstoned by the operation. */
  tombstoned: { memberId: string; mergedInto: string }[];
  /** Links inserted by the operation. */
  addedLinks: Link[];
  /** Links soft-removed by the operation, in their post-removal form. */
  removedLinks: Link[];
}

export interface ClusterOptions {
  /** ISO timestamp stamped on created/removed links and audit rows. */
  now?: string;
  ids?: {
    member?: (state: ClusterState) => string;
    link?: (state: ClusterState) => string;
  };
}

const defaultMemberId = (s: ClusterState): string => `m${s.members.size + 1}`;
const defaultLinkId = (s: ClusterState): string => `l${s.links.length + 1}`;

function emptyDelta(): ClusterDelta {
  return {
    events: [],
    audit: [],
    moved: [],
    createdMembers: [],
    tombstoned: [],
    addedLinks: [],
    removedLinks: [],
  };
}

export function emptyState(): ClusterState {
  return { identities: new Map(), members: new Map(), links: [] };
}

/** Build a state where every identity is its own member unless told otherwise. */
export function stateFrom(
  identities: readonly { id: string; memberId?: string; activity?: number }[],
  members: readonly ClusterMember[] = [],
  links: readonly Link[] = [],
): ClusterState {
  const ms = new Map<string, ClusterMember>(members.map((m) => [m.id, m]));
  const is = new Map<string, ClusterIdentity>();
  for (const i of identities) {
    const memberId = i.memberId ?? i.id;
    if (!ms.has(memberId)) ms.set(memberId, { id: memberId, status: 'active' });
    is.set(i.id, {
      id: i.id,
      memberId,
      ...(i.activity !== undefined ? { activity: i.activity } : {}),
    });
  }
  return { identities: is, members: ms, links: [...links] };
}

// ---------------------------------------------------------------------------
// Union-find (whole-graph rebuild; the incremental path is ClusterIndex)
// ---------------------------------------------------------------------------

class UnionFind {
  private readonly parent = new Map<string, string>();

  constructor(ids: Iterable<string>) {
    for (const id of ids) this.parent.set(id, id);
  }

  find(x: string): string {
    let root = x;
    let p = this.parent.get(root);
    while (p !== undefined && p !== root) {
      root = p;
      p = this.parent.get(root);
    }
    // Path compression.
    let cur = x;
    while (cur !== root) {
      const next = this.parent.get(cur) as string;
      this.parent.set(cur, root);
      cur = next;
    }
    return root;
  }

  union(a: string, b: string): void {
    if (!this.parent.has(a) || !this.parent.has(b)) return;
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra === rb) return;
    // Deterministic: smaller root id becomes the parent.
    if (ra < rb) this.parent.set(rb, ra);
    else this.parent.set(ra, rb);
  }
}

/**
 * Connected components of `ids` over the open links among them. Components and
 * their members are sorted, so the output is canonical for a given input.
 *
 * O(ids + links): it walks every link, so it is the whole-graph rebuild the
 * nightly verifier wants, not something to call once per mutation.
 */
export function components(ids: Iterable<string>, links: readonly Link[]): string[][] {
  const all = [...ids];
  const uf = new UnionFind(all);
  for (const l of links) {
    if (l.removedAt !== undefined) continue;
    uf.union(l.aIdentityId, l.bIdentityId);
  }
  const groups = new Map<string, string[]>();
  for (const id of all) {
    const r = uf.find(id);
    const g = groups.get(r);
    if (g === undefined) groups.set(r, [id]);
    else g.push(id);
  }
  return [...groups.values()]
    .map((g) => g.sort(compareStrings))
    .sort((x, y) => compareStrings(x[0] as string, y[0] as string));
}

// ---------------------------------------------------------------------------
// Survivorship between two members
// ---------------------------------------------------------------------------

interface SurvivorSide {
  id: string;
  activity: number;
  createdAt: string;
}

/** Higher total activity wins; tie → older `createdAt` (absent = newest); tie → smaller id. */
function survivorOf(x: SurvivorSide, y: SurvivorSide): { survivor: string; loser: string } {
  if (x.activity !== y.activity) {
    return x.activity > y.activity
      ? { survivor: x.id, loser: y.id }
      : { survivor: y.id, loser: x.id };
  }
  if (x.createdAt !== y.createdAt) {
    if (x.createdAt === '') return { survivor: y.id, loser: x.id };
    if (y.createdAt === '') return { survivor: x.id, loser: y.id };
    const age = compareInstants(x.createdAt, y.createdAt);
    if (age !== 0)
      return age < 0 ? { survivor: x.id, loser: y.id } : { survivor: y.id, loser: x.id };
  }
  return compareStrings(x.id, y.id) < 0
    ? { survivor: x.id, loser: y.id }
    : { survivor: y.id, loser: x.id };
}

// ---------------------------------------------------------------------------
// The index
// ---------------------------------------------------------------------------

export type NewLink = Omit<Link, 'id' | 'createdAt' | 'removedAt' | 'removedBy'> & { id?: string };

/**
 * A mutable cluster graph. Every operation touches only the clusters involved:
 * adding a link is O(identities of the losing member) — the rows that genuinely
 * have to move — and removing one is O(identities of that member + links between
 * them). Neither depends on how many identities or links the workspace holds.
 *
 * Build one per run (`ClusterIndex.from(state)`, or `new ClusterIndex()` and
 * `add()` as identities arrive), apply links to it, and persist each returned
 * `ClusterDelta`. `state` is a live view of the index, so read it, do not keep it.
 */
export class ClusterIndex {
  private readonly identityRecords = new Map<string, ClusterIdentity>();
  private readonly memberRecords = new Map<string, ClusterMember>();
  private readonly linkList: Link[] = [];
  /** Link id → position in `linkList`. */
  private readonly linkPos = new Map<string, number>();
  /** Identity id → ids of the open links touching it. */
  private readonly openLinks = new Map<string, Set<string>>();
  /** Member id → its identity ids. */
  private readonly memberIdentities = new Map<string, Set<string>>();
  /** Member id → summed activity of its identities. */
  private readonly memberActivity = new Map<string, number>();
  /** Member id → itself plus every member merged into it. */
  private readonly memberAliases = new Map<string, Set<string>>();

  static from(state: ClusterState): ClusterIndex {
    const ix = new ClusterIndex();
    for (const m of state.members.values()) ix.putMember(m);
    for (const i of state.identities.values()) ix.add(i);
    for (const l of state.links) ix.recordLink(l);
    return ix;
  }

  /** A live view of the index as a `ClusterState`. Not a snapshot: it mutates. */
  get state(): ClusterState {
    return {
      identities: this.identityRecords,
      members: this.memberRecords,
      links: this.linkList,
    };
  }

  /** An independent copy, safe to hold across further mutations. */
  snapshot(): ClusterState {
    return {
      identities: new Map(this.identityRecords),
      members: new Map(this.memberRecords),
      links: [...this.linkList],
    };
  }

  // -- population ------------------------------------------------------------

  /** Add an identity (and its member, if new). Re-adding a known identity is a no-op. */
  add(identity: { id: string; memberId?: string; activity?: number }): void {
    if (this.identityRecords.has(identity.id)) return;
    const memberId = identity.memberId ?? identity.id;
    if (!this.memberRecords.has(memberId)) {
      this.putMember({ id: memberId, status: 'active' });
    }
    this.identityRecords.set(identity.id, {
      id: identity.id,
      memberId,
      ...(identity.activity !== undefined ? { activity: identity.activity } : {}),
    });
    this.identitiesOfMember(memberId).add(identity.id);
    this.memberActivity.set(
      memberId,
      (this.memberActivity.get(memberId) ?? 0) + (identity.activity ?? 0),
    );
  }

  /** Record a member row (status, `createdAt`, `mergedInto`) without any identity. */
  putMember(member: ClusterMember): void {
    this.memberRecords.set(member.id, member);
    if (!this.memberIdentities.has(member.id)) this.memberIdentities.set(member.id, new Set());
    if (!this.memberAliases.has(member.id)) this.memberAliases.set(member.id, new Set([member.id]));
  }

  /**
   * Record a link row without merging anything. A repeated link id keeps the
   * first position, so `unlink` consistently targets the first stored row.
   */
  private recordLink(link: Link): void {
    const id = link.id;
    if (id === undefined) throw new Error('link has no id');
    if (!this.linkPos.has(id)) this.linkPos.set(id, this.linkList.length);
    this.linkList.push(link);
    if (link.removedAt === undefined) {
      this.openLinksOf(link.aIdentityId).add(id);
      this.openLinksOf(link.bIdentityId).add(id);
    }
  }

  // -- reads -----------------------------------------------------------------

  has(identityId: string): boolean {
    return this.identityRecords.has(identityId);
  }

  /** The member id an identity currently belongs to. */
  memberIdOf(identityId: string): string {
    return this.requireIdentity(identityId).memberId;
  }

  /** How many identities the identity's member holds. */
  clusterSize(identityId: string): number {
    return this.identitiesOfMember(this.memberIdOf(identityId)).size;
  }

  /** The identities of the identity's member, sorted. */
  clusterOf(identityId: string): string[] {
    return [...this.identitiesOfMember(this.memberIdOf(identityId))].sort(compareStrings);
  }

  /** Summed activity of the identity's member. */
  clusterActivity(identityId: string): number {
    return this.memberActivity.get(this.memberIdOf(identityId)) ?? 0;
  }

  /**
   * Every member id this cluster has answered to: its current one plus every
   * member tombstoned into it. A caller holding member-level facts (negative
   * assertions, cached counts) looks them up under all of these.
   */
  memberIdsOf(identityId: string): string[] {
    const m = this.memberIdOf(identityId);
    return [...(this.memberAliases.get(m) ?? new Set([m]))].sort(compareStrings);
  }

  /** True when both identities are already in one member. */
  sameCluster(a: string, b: string): boolean {
    return this.memberIdOf(a) === this.memberIdOf(b);
  }

  /** The stored link row, or `undefined` when the id is unknown. */
  linkById(linkId: string): Link | undefined {
    const pos = this.linkPos.get(linkId);
    return pos === undefined ? undefined : this.linkList[pos];
  }

  // -- mutations -------------------------------------------------------------

  /**
   * Add a link. Across two members this merges them: the survivor keeps its id,
   * the loser's identities are repointed and the loser is tombstoned with
   * `mergedInto`. Within one member it only records the link.
   */
  link(link: NewLink, options: ClusterOptions = {}): ClusterDelta {
    const a = this.requireIdentity(link.aIdentityId);
    const b = this.requireIdentity(link.bIdentityId);
    if (a.id === b.id) throw new Error(`cannot link ${a.id} to itself`);
    const linkId = link.id ?? (options.ids?.link ?? defaultLinkId)(this.state);
    const stored: Link = {
      ...link,
      id: linkId,
      ...(options.now !== undefined ? { createdAt: options.now } : {}),
    };
    const at = options.now !== undefined ? { at: options.now } : {};
    const delta = emptyDelta();
    delta.audit.push({
      action: 'link.added',
      linkId,
      a: a.id,
      b: b.id,
      actor: link.createdBy,
      ...at,
    });
    this.recordLink(stored);
    delta.addedLinks.push(stored);
    if (a.memberId === b.memberId) return delta;

    const { survivor, loser } = survivorOf(
      this.survivorSide(a.memberId),
      this.survivorSide(b.memberId),
    );
    const losing = this.identitiesOfMember(loser);
    const moved = [...losing].sort(compareStrings);
    const surviving = this.identitiesOfMember(survivor);
    for (const id of moved) {
      this.identityRecords.set(id, { ...this.requireIdentity(id), memberId: survivor });
      surviving.add(id);
      delta.moved.push({ identityId: id, from: loser, to: survivor });
    }
    losing.clear();
    this.memberActivity.set(
      survivor,
      (this.memberActivity.get(survivor) ?? 0) + (this.memberActivity.get(loser) ?? 0),
    );
    this.memberActivity.set(loser, 0);
    const aliases = this.aliasesOf(survivor);
    for (const alias of this.aliasesOf(loser)) aliases.add(alias);
    this.memberRecords.set(loser, {
      ...this.requireMember(loser),
      status: 'tombstone',
      mergedInto: survivor,
    });
    delta.tombstoned.push({ memberId: loser, mergedInto: survivor });
    delta.audit.push({
      action: 'member.merged',
      linkId,
      survivor,
      loser,
      moved,
      actor: link.createdBy,
      ...at,
    });
    delta.events.push({ type: 'member.merged', survivor, loser, moved, linkId });
    return delta;
  }

  /**
   * Soft-remove a link, then recompute the components of the member it belonged
   * to. The component holding its anchor keeps the member id; the others get fresh
   * members. Removing an already-removed link is a no-op; removing a redundant
   * link records the removal but changes no cluster.
   */
  unlink(
    linkId: string,
    by: Actor,
    options: ClusterOptions & { reason?: string } = {},
  ): ClusterDelta {
    const pos = this.linkPos.get(linkId);
    if (pos === undefined) throw new Error(`unknown link ${linkId}`);
    const link = this.linkList[pos] as Link;
    const delta = emptyDelta();
    if (link.removedAt !== undefined) return delta;

    const at = options.now !== undefined ? { at: options.now } : {};
    const reason = options.reason !== undefined ? { reason: options.reason } : {};
    const removed: Link = {
      ...link,
      removedAt: options.now ?? 'removed',
      removedBy: by,
      ...reason,
    };
    this.linkList[pos] = removed;
    this.openLinksOf(link.aIdentityId).delete(linkId);
    this.openLinksOf(link.bIdentityId).delete(linkId);
    delta.removedLinks.push(removed);
    delta.audit.push({
      action: 'link.removed',
      linkId,
      a: link.aIdentityId,
      b: link.bIdentityId,
      actor: by,
      ...reason,
      ...at,
    });

    const memberId = this.requireIdentity(link.aIdentityId).memberId;
    const comps = this.componentsOfMember(memberId);
    if (comps.length <= 1) return delta;

    // A saved member reference must keep naming the same account after a split.
    const anchor = this.requireMember(memberId).anchorIdentityId;
    // Prefer the anchored component; unanchored legacy states fall back to
    // activity, then the smallest identity id.
    const ranked = comps
      .map((c) => ({
        c,
        activity: c.reduce((acc, id) => acc + (this.requireIdentity(id).activity ?? 0), 0),
      }))
      .sort(
        (x, y) =>
          Number(anchor !== undefined && y.c.includes(anchor)) -
            Number(anchor !== undefined && x.c.includes(anchor)) ||
          y.activity - x.activity ||
          compareStrings(x.c[0] as string, y.c[0] as string),
      );
    const keeping = ranked[0] as { c: string[]; activity: number };
    const to: string[] = [];
    const moved = new Map<string, string>();
    const staying = this.identitiesOfMember(memberId);
    for (const { c, activity } of ranked.slice(1)) {
      const newId = (options.ids?.member ?? defaultMemberId)(this.state);
      const member: ClusterMember = {
        id: newId,
        status: 'active',
        ...(anchor !== undefined ? { anchorIdentityId: c[0] as string } : {}),
        ...(options.now !== undefined ? { createdAt: options.now } : {}),
      };
      this.putMember(member);
      delta.createdMembers.push(member);
      const holding = this.identitiesOfMember(newId);
      for (const id of c) {
        this.identityRecords.set(id, { ...this.requireIdentity(id), memberId: newId });
        staying.delete(id);
        holding.add(id);
        moved.set(id, newId);
        delta.moved.push({ identityId: id, from: memberId, to: newId });
      }
      this.memberActivity.set(newId, activity);
      to.push(newId);
    }
    this.memberActivity.set(memberId, keeping.activity);
    delta.audit.push({
      action: 'member.split',
      linkId,
      from: memberId,
      to,
      moves: splitMoves(moved),
      kept: [...keeping.c].sort(compareStrings),
      a: link.aIdentityId,
      b: link.bIdentityId,
      actor: by,
      ...reason,
      ...at,
    });
    delta.events.push({ type: 'member.split', from: memberId, to, linkId });
    return delta;
  }

  /**
   * "Split this identity out": remove every open link touching the identity and,
   * optionally, write negative assertions between it and each remaining identity
   * under one group id. One audit event.
   */
  splitIdentity(
    identityId: string,
    by: Actor,
    options: ClusterOptions & { negativeGroupId?: string; reason?: string } = {},
  ): ClusterDelta & { negatives: NegativeAssertion[] } {
    const from = this.requireIdentity(identityId).memberId;
    const held = [...this.identitiesOfMember(from)].sort(compareStrings);
    const siblings = held.filter((id) => id !== identityId);
    const delta = emptyDelta();
    const removedLinkIds: string[] = [];
    for (const id of [...this.openLinksOf(identityId)]) {
      const r = this.unlink(id, by, options);
      delta.events.push(...r.events);
      delta.moved.push(...r.moved);
      delta.createdMembers.push(...r.createdMembers);
      delta.tombstoned.push(...r.tombstoned);
      delta.removedLinks.push(...r.removedLinks);
      removedLinkIds.push(id);
    }
    const to = this.requireIdentity(identityId).memberId;
    const negatives: NegativeAssertion[] = [];
    if (options.negativeGroupId !== undefined) {
      for (const s of siblings) {
        negatives.push({
          aIdentityId: compareStrings(identityId, s) < 0 ? identityId : s,
          bIdentityId: compareStrings(identityId, s) < 0 ? s : identityId,
          author: by,
          groupId: options.negativeGroupId,
          ...(options.reason !== undefined ? { reason: options.reason } : {}),
          ...(options.now !== undefined ? { createdAt: options.now } : {}),
        });
      }
    }
    // The net effect of every removal above: an account can be cut loose by one
    // removal and cut again by the next, and only where it ended up is a fact
    // the graph was ever in once this call returns.
    const moved = new Map<string, string>();
    const kept: string[] = [];
    for (const id of held) {
      const now = this.requireIdentity(id).memberId;
      if (now === from) kept.push(id);
      else moved.set(id, now);
    }
    delta.audit.push({
      action: 'identity.split',
      identityId,
      from,
      to,
      removedLinkIds,
      moves: splitMoves(moved),
      kept,
      ...(options.negativeGroupId !== undefined
        ? { negativeGroupId: options.negativeGroupId }
        : {}),
      actor: by,
      ...(options.now !== undefined ? { at: options.now } : {}),
    });
    return { ...delta, negatives };
  }

  /**
   * Undo an audit record. Undo merge = remove the link that caused it. Undo split
   * = add a link with `method: 'undo'` between the removed link's endpoints, which
   * re-merges through the normal path.
   */
  undo(record: AuditRecord, by: Actor, options: ClusterOptions = {}): ClusterDelta {
    switch (record.action) {
      case 'member.merged':
      case 'link.added':
        return this.unlink(record.linkId, by, { ...options, reason: `undo:${record.action}` });
      case 'member.split':
      case 'link.removed':
        return this.link(undoLink(record.a, record.b, record.linkId, by), options);
      case 'identity.split': {
        const delta = emptyDelta();
        for (const linkId of record.removedLinkIds) {
          const l = this.linkById(linkId);
          if (l === undefined) continue;
          const r = this.link(undoLink(l.aIdentityId, l.bIdentityId, linkId, by), options);
          delta.events.push(...r.events);
          delta.audit.push(...r.audit);
          delta.moved.push(...r.moved);
          delta.createdMembers.push(...r.createdMembers);
          delta.tombstoned.push(...r.tombstoned);
          delta.addedLinks.push(...r.addedLinks);
        }
        return delta;
      }
      default:
        return emptyDelta();
    }
  }

  // -- internals -------------------------------------------------------------

  private requireIdentity(id: string): ClusterIdentity {
    const i = this.identityRecords.get(id);
    if (i === undefined) throw new Error(`unknown identity ${id}`);
    return i;
  }

  private requireMember(id: string): ClusterMember {
    const m = this.memberRecords.get(id);
    if (m === undefined) throw new Error(`unknown member ${id}`);
    return m;
  }

  private identitiesOfMember(memberId: string): Set<string> {
    let s = this.memberIdentities.get(memberId);
    if (s === undefined) {
      s = new Set();
      this.memberIdentities.set(memberId, s);
    }
    return s;
  }

  private openLinksOf(identityId: string): Set<string> {
    let s = this.openLinks.get(identityId);
    if (s === undefined) {
      s = new Set();
      this.openLinks.set(identityId, s);
    }
    return s;
  }

  private aliasesOf(memberId: string): Set<string> {
    let s = this.memberAliases.get(memberId);
    if (s === undefined) {
      s = new Set([memberId]);
      this.memberAliases.set(memberId, s);
    }
    return s;
  }

  private survivorSide(memberId: string): SurvivorSide {
    return {
      id: memberId,
      activity: this.memberActivity.get(memberId) ?? 0,
      createdAt: this.requireMember(memberId).createdAt ?? '',
    };
  }

  /**
   * Components of one member, over the open links between its own identities.
   * Canonical (each component sorted, components ordered by first element), and
   * O(identities of the member + links between them).
   */
  private componentsOfMember(memberId: string): string[][] {
    const ids = this.identitiesOfMember(memberId);
    const seen = new Set<string>();
    const comps: string[][] = [];
    for (const start of ids) {
      if (seen.has(start)) continue;
      const comp: string[] = [];
      const queue = [start];
      seen.add(start);
      while (queue.length > 0) {
        const cur = queue.pop() as string;
        comp.push(cur);
        for (const linkId of this.openLinksOf(cur)) {
          const l = this.linkById(linkId) as Link;
          const other = l.aIdentityId === cur ? l.bIdentityId : l.aIdentityId;
          if (!ids.has(other) || seen.has(other)) continue;
          seen.add(other);
          queue.push(other);
        }
      }
      comps.push(comp.sort(compareStrings));
    }
    return comps.sort((x, y) => compareStrings(x[0] as string, y[0] as string));
  }
}

// ---------------------------------------------------------------------------
// Pure API over an immutable state
// ---------------------------------------------------------------------------

/** Survivor of two members: higher total activity, tie → older createdAt, tie → smaller id. */
export function pickSurvivor(
  state: ClusterState,
  x: string,
  y: string,
): { survivor: string; loser: string } {
  const side = (id: string): SurvivorSide => {
    const member = state.members.get(id);
    if (member === undefined) throw new Error(`unknown member ${id}`);
    let activity = 0;
    for (const i of state.identities.values()) {
      if (i.memberId === id) activity += i.activity ?? 0;
    }
    return { id, activity, createdAt: member.createdAt ?? '' };
  };
  return survivorOf(side(x), side(y));
}

function withIndex(
  state: ClusterState,
  run: (ix: ClusterIndex) => { events: ClusterEvent[]; audit: AuditRecord[] },
): ClusterResult {
  const ix = ClusterIndex.from(state);
  const delta = run(ix);
  // The index owns fresh copies of the caller's maps, so its live view can be
  // handed back as the new immutable state.
  return { state: ix.state, events: delta.events, audit: delta.audit };
}

/**
 * Add a link. Across two members this merges them: the survivor keeps its id,
 * the loser's identities are repointed and the loser is tombstoned with
 * `mergedInto`. Within one member it only records the link.
 *
 * Copies the state in and out; hold a `ClusterIndex` when applying many links.
 */
export function applyLink(
  state: ClusterState,
  link: NewLink,
  options: ClusterOptions = {},
): ClusterResult {
  return withIndex(state, (ix) => ix.link(link, options));
}

/**
 * Soft-remove a link, then recompute the components of the member it belonged to.
 * The component holding its anchor keeps the member id; the others get fresh
 * members. Removing an already-removed link is a no-op; removing a redundant
 * link records the removal but changes no cluster.
 */
export function removeLink(
  state: ClusterState,
  linkId: string,
  by: Actor,
  options: ClusterOptions & { reason?: string } = {},
): ClusterResult {
  const existing = state.links.find((l) => l.id === linkId);
  if (existing === undefined) throw new Error(`unknown link ${linkId}`);
  if (existing.removedAt !== undefined) return { state, events: [], audit: [] };
  return withIndex(state, (ix) => ix.unlink(linkId, by, options));
}

/**
 * "Split this identity out": remove every open intra-member link touching the
 * identity and, optionally, write negative assertions between it and each
 * remaining identity under one group id. One audit event.
 */
export function splitIdentity(
  state: ClusterState,
  identityId: string,
  by: Actor,
  options: ClusterOptions & { negativeGroupId?: string; reason?: string } = {},
): ClusterResult & { negatives: NegativeAssertion[] } {
  const ix = ClusterIndex.from(state);
  const delta = ix.splitIdentity(identityId, by, options);
  return {
    state: ix.state,
    events: delta.events,
    audit: delta.audit,
    negatives: delta.negatives,
  };
}

function undoLink(a: string, b: string, undoes: string, by: Actor): NewLink {
  return {
    aIdentityId: a,
    bIdentityId: b,
    confidence: 1,
    method: 'undo',
    evidence: { undoes },
    createdBy: by,
    pinned: false,
  };
}

/**
 * Undo an audit record. Undo merge = remove the link that caused it. Undo split =
 * add a link with `method: 'undo'` between the removed link's endpoints, which
 * re-merges through the normal path.
 */
export function undo(
  state: ClusterState,
  record: AuditRecord,
  by: Actor,
  options: ClusterOptions = {},
): ClusterResult {
  if (record.action === 'member.merged' || record.action === 'link.added') {
    return removeLink(state, record.linkId, by, { ...options, reason: `undo:${record.action}` });
  }
  return withIndex(state, (ix) => ix.undo(record, by, options));
}

// ---------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------

export interface CacheDiff {
  identityId: string;
  cached: string;
  /** Identities in the recomputed component; the cache should map them to one member. */
  component: string[];
}

/**
 * Rebuild components from open links and report identities whose cached
 * `memberId` disagrees with the component structure: a component whose
 * identities point at different members, or a member spanning several
 * components. Used by the nightly verifier.
 */
export function verifyCache(state: ClusterState): CacheDiff[] {
  const comps = components([...state.identities.keys()], state.links);
  const memberComponents = new Map<string, Set<number>>();
  const bad = new Set<number>();
  const memberOf = (id: string): string => {
    const i = state.identities.get(id);
    if (i === undefined) throw new Error(`unknown identity ${id}`);
    return i.memberId;
  };
  comps.forEach((c, idx) => {
    const cached = new Set(c.map(memberOf));
    if (cached.size > 1) bad.add(idx);
    for (const m of cached) {
      let s = memberComponents.get(m);
      if (s === undefined) {
        s = new Set();
        memberComponents.set(m, s);
      }
      s.add(idx);
    }
  });
  for (const s of memberComponents.values()) {
    if (s.size > 1) for (const idx of s) bad.add(idx);
  }
  const diffs: CacheDiff[] = [];
  for (const idx of bad) {
    const c = comps[idx] as string[];
    for (const id of c) diffs.push({ identityId: id, cached: memberOf(id), component: c });
  }
  return diffs.sort((x, y) => compareStrings(x.identityId, y.identityId));
}
