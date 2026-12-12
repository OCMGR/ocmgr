import { describe, expect, it } from 'vitest';
import {
  type AuditRecord,
  applyLink,
  ClusterIndex,
  components,
  type NewLink,
  pickSurvivor,
  removeLink,
  splitIdentity,
  stateFrom,
  undo,
  verifyCache,
} from '../src/cluster.js';
import type { Actor, Link } from '../src/types.js';

const system: Actor = { type: 'system' };
const user: Actor = { type: 'user', id: 'u1' };

const link = (a: string, b: string, extra: { method?: Link['method'] } = {}): NewLink => ({
  aIdentityId: a,
  bIdentityId: b,
  confidence: 0.95,
  method: extra.method ?? 'probabilistic',
  evidence: {},
  createdBy: system,
  pinned: false,
});

const memberOf = (s: ReturnType<typeof stateFrom>, id: string) => s.identities.get(id)?.memberId;

describe('components', () => {
  it('unions over open links only and returns canonical output', () => {
    const links: Link[] = [
      { ...link('a', 'b'), id: 'l1' },
      { ...link('c', 'd'), id: 'l2' },
      { ...link('b', 'c'), id: 'l3', removedAt: '2026-01-01T00:00:00Z' },
    ];
    expect(components(['d', 'c', 'b', 'a', 'e'], links)).toEqual([['a', 'b'], ['c', 'd'], ['e']]);
  });
  it('ignores links to identities outside the set', () => {
    expect(components(['a'], [{ ...link('a', 'zzz'), id: 'l1' }])).toEqual([['a']]);
  });
});

describe('applyLink', () => {
  it('merges two members; survivor is the higher-activity one', () => {
    const s0 = stateFrom([
      { id: 'sl', activity: 10 },
      { id: 'gh', activity: 50 },
    ]);
    const r = applyLink(s0, link('sl', 'gh'), { now: '2026-03-01T00:00:00Z' });
    expect(memberOf(r.state, 'sl')).toBe('gh');
    expect(memberOf(r.state, 'gh')).toBe('gh');
    expect(r.state.members.get('sl')).toMatchObject({ status: 'tombstone', mergedInto: 'gh' });
    expect(r.events).toEqual([
      { type: 'member.merged', survivor: 'gh', loser: 'sl', moved: ['sl'], linkId: 'l1' },
    ]);
    expect(r.audit.map((a) => a.action)).toEqual(['link.added', 'member.merged']);
    expect(r.state.links[0]).toMatchObject({ id: 'l1', createdAt: '2026-03-01T00:00:00Z' });
    // input untouched
    expect(memberOf(s0, 'sl')).toBe('sl');
    expect(s0.links).toHaveLength(0);
  });

  it('breaks activity ties by age, then by id', () => {
    const s = stateFrom(
      [{ id: 'a' }, { id: 'b' }],
      [
        { id: 'a', status: 'active', createdAt: '2026-02-01T00:00:00Z' },
        { id: 'b', status: 'active', createdAt: '2026-01-01T00:00:00Z' },
      ],
    );
    expect(pickSurvivor(s, 'a', 'b')).toEqual({ survivor: 'b', loser: 'a' });
    const s2 = stateFrom([{ id: 'x' }, { id: 'y' }]);
    expect(pickSurvivor(s2, 'y', 'x')).toEqual({ survivor: 'x', loser: 'y' });
  });

  it('records but does not merge a link inside one member', () => {
    const s1 = applyLink(stateFrom([{ id: 'a' }, { id: 'b' }]), link('a', 'b')).state;
    const r = applyLink(s1, link('a', 'b', { method: 'manual' }));
    expect(r.events).toEqual([]);
    expect(r.state.links).toHaveLength(2);
  });

  it.each(['2026-01-01T00:00:00.000Z', '2026-01-01T01:00:00+01:00'])(
    'breaks equal instants by id regardless of timestamp spelling: %s',
    (createdAt) => {
      const state = stateFrom(
        [{ id: 'a' }, { id: 'b' }],
        [
          { id: 'a', status: 'active', createdAt: '2026-01-01T00:00:00Z' },
          { id: 'b', status: 'active', createdAt },
        ],
      );
      for (const [a, b] of [
        ['a', 'b'],
        ['b', 'a'],
      ] as const) {
        expect(pickSurvivor(state, a, b)).toEqual({ survivor: 'a', loser: 'b' });
        expect(applyLink(state, link(a, b)).events[0]).toMatchObject({
          survivor: 'a',
          loser: 'b',
        });
      }
    },
  );

  it('moves every identity of the loser', () => {
    let s = stateFrom([
      { id: 'a', activity: 1 },
      { id: 'b', activity: 1 },
      { id: 'c', activity: 5 },
    ]);
    s = applyLink(s, link('a', 'b')).state; // a+b → member a (tie → older? no createdAt → smaller id)
    const r = applyLink(s, link('b', 'c'));
    expect(r.events[0]).toMatchObject({
      type: 'member.merged',
      survivor: 'c',
      loser: 'a',
      moved: ['a', 'b'],
    });
    expect(['a', 'b', 'c'].map((i) => memberOf(r.state, i))).toEqual(['c', 'c', 'c']);
  });

  it('rejects self-links and unknown identities', () => {
    const s = stateFrom([{ id: 'a' }]);
    expect(() => applyLink(s, link('a', 'a'))).toThrow(/itself/);
    expect(() => applyLink(s, link('a', 'nope'))).toThrow(/unknown identity/);
  });
});

describe('removeLink', () => {
  it('splits a member when the link was a bridge; the busier component keeps the id', () => {
    let s = stateFrom([
      { id: 'a', activity: 1 },
      { id: 'b', activity: 1 },
      { id: 'c', activity: 9 },
    ]);
    s = applyLink(s, link('a', 'b')).state;
    s = applyLink(s, link('b', 'c')).state; // member c
    const r = removeLink(s, 'l2', user, {
      now: '2026-04-01T00:00:00Z',
      reason: 'not the same person',
    });
    expect(r.events).toEqual([{ type: 'member.split', from: 'c', to: ['m4'], linkId: 'l2' }]);
    expect(memberOf(r.state, 'c')).toBe('c');
    expect(memberOf(r.state, 'a')).toBe('m4');
    expect(memberOf(r.state, 'b')).toBe('m4');
    expect(r.state.members.get('m4')).toMatchObject({
      status: 'active',
      createdAt: '2026-04-01T00:00:00Z',
    });
    expect(r.state.links[1]).toMatchObject({
      removedAt: '2026-04-01T00:00:00Z',
      removedBy: user,
      reason: 'not the same person',
    });
    expect(r.audit.at(-1)).toMatchObject({
      action: 'member.split',
      a: 'b',
      b: 'c',
      from: 'c',
      to: ['m4'],
    });
  });

  it('does not split when another path still connects the identities', () => {
    let s = stateFrom([{ id: 'a' }, { id: 'b' }, { id: 'c' }]);
    s = applyLink(s, link('a', 'b')).state;
    s = applyLink(s, link('b', 'c')).state;
    s = applyLink(s, link('a', 'c')).state;
    const r = removeLink(s, 'l2', user);
    expect(r.events).toEqual([]);
    expect(new Set(['a', 'b', 'c'].map((i) => memberOf(r.state, i))).size).toBe(1);
  });

  it('is a no-op for an already-removed link and throws for an unknown one', () => {
    let s = stateFrom([{ id: 'a' }, { id: 'b' }]);
    s = applyLink(s, link('a', 'b')).state;
    const once = removeLink(s, 'l1', user);
    const twice = removeLink(once.state, 'l1', user);
    expect(twice.events).toEqual([]);
    expect(twice.audit).toEqual([]);
    expect(twice.state).toBe(once.state);
    expect(() => removeLink(s, 'nope', user)).toThrow(/unknown link/);
  });

  it('can split into more than two members and uses caller-supplied ids', () => {
    let s = stateFrom([{ id: 'hub', activity: 5 }, { id: 'x' }, { id: 'y' }]);
    s = applyLink(s, link('hub', 'x')).state;
    s = applyLink(s, link('hub', 'y')).state;
    // Remove both spokes: first removal splits y off, second splits x off.
    const ids = {
      member: (st: { members: ReadonlyMap<string, unknown> }) => `fresh-${st.members.size}`,
    };
    const r1 = removeLink(s, 'l2', user, { ids });
    expect(r1.events[0]).toMatchObject({ type: 'member.split', from: 'hub', to: ['fresh-3'] });
    const r2 = removeLink(r1.state, 'l1', user, { ids });
    expect(r2.events[0]).toMatchObject({ type: 'member.split', from: 'hub', to: ['fresh-4'] });
    expect(['hub', 'x', 'y'].map((i) => memberOf(r2.state, i))).toEqual([
      'hub',
      'fresh-4',
      'fresh-3',
    ]);
  });
});

describe('merge → split → undo round-trips', () => {
  it('undoing a merge splits, and undoing that split re-merges through a normal link', () => {
    const s0 = stateFrom([
      { id: 'sl', activity: 10 },
      { id: 'gh', activity: 50 },
    ]);
    const merged = applyLink(s0, link('sl', 'gh'));
    const mergeAudit = merged.audit.find((a) => a.action === 'member.merged') as AuditRecord;

    const unmerged = undo(merged.state, mergeAudit, user);
    expect(unmerged.events[0]).toMatchObject({ type: 'member.split', from: 'gh', to: ['m3'] });
    expect(memberOf(unmerged.state, 'sl')).toBe('m3');
    expect(memberOf(unmerged.state, 'gh')).toBe('gh');
    expect(unmerged.state.links[0]?.removedAt).toBeDefined();

    const splitAudit = unmerged.audit.find((a) => a.action === 'member.split') as AuditRecord;
    const remerged = undo(unmerged.state, splitAudit, user);
    expect(remerged.events[0]).toMatchObject({
      type: 'member.merged',
      survivor: 'gh',
      loser: 'm3',
      moved: ['sl'],
    });
    expect(remerged.state.links.at(-1)).toMatchObject({
      method: 'undo',
      evidence: { undoes: 'l1' },
    });
    expect(memberOf(remerged.state, 'sl')).toBe('gh');
    expect(verifyCache(remerged.state)).toEqual([]);
  });

  it('is deterministic: the same sequence yields identical states', () => {
    const run = () => {
      let s = stateFrom([
        { id: 'a', activity: 3 },
        { id: 'b', activity: 2 },
        { id: 'c', activity: 1 },
      ]);
      s = applyLink(s, link('a', 'b')).state;
      s = applyLink(s, link('b', 'c')).state;
      s = removeLink(s, 'l1', user).state;
      return s;
    };
    const x = run();
    const y = run();
    expect([...x.identities.entries()]).toEqual([...y.identities.entries()]);
    expect([...x.members.entries()]).toEqual([...y.members.entries()]);
    expect(x.links).toEqual(y.links);
  });
});

describe('splitIdentity', () => {
  it('removes every link touching the identity, writes negatives to each sibling, one audit event', () => {
    let s = stateFrom([{ id: 'a', activity: 9 }, { id: 'b' }, { id: 'c' }]);
    s = applyLink(s, link('a', 'b')).state;
    s = applyLink(s, link('a', 'c')).state;
    s = applyLink(s, link('b', 'c')).state;
    const r = splitIdentity(s, 'a', user, {
      negativeGroupId: 'g1',
      now: '2026-05-01T00:00:00Z',
      reason: 'wrong person',
    });
    expect(memberOf(r.state, 'a')).not.toBe(memberOf(r.state, 'b'));
    expect(memberOf(r.state, 'b')).toBe(memberOf(r.state, 'c'));
    expect(r.audit).toHaveLength(1);
    expect(r.audit[0]).toMatchObject({
      action: 'identity.split',
      identityId: 'a',
      from: 'a',
      removedLinkIds: ['l1', 'l2'],
      negativeGroupId: 'g1',
    });
    expect(r.negatives).toEqual([
      expect.objectContaining({
        aIdentityId: 'a',
        bIdentityId: 'b',
        groupId: 'g1',
        reason: 'wrong person',
      }),
      expect.objectContaining({ aIdentityId: 'a', bIdentityId: 'c', groupId: 'g1' }),
    ]);
    // undo of an identity split re-links through the normal path
    const back = undo(r.state, r.audit[0] as AuditRecord, user);
    expect(new Set(['a', 'b', 'c'].map((i) => memberOf(back.state, i))).size).toBe(1);
  });
});

describe('verifyCache', () => {
  it('reports identities whose cached member disagrees with the link structure', () => {
    const s = stateFrom(
      [
        { id: 'a', memberId: 'm1' },
        { id: 'b', memberId: 'm2' },
      ],
      [],
      [{ ...link('a', 'b'), id: 'l1' }],
    );
    expect(verifyCache(s).map((d) => d.identityId)).toEqual(['a', 'b']);
    const split = stateFrom([
      { id: 'a', memberId: 'm1' },
      { id: 'b', memberId: 'm1' },
    ]);
    expect(verifyCache(split).map((d) => d.identityId)).toEqual(['a', 'b']);
    const ok = stateFrom(
      [
        { id: 'a', memberId: 'm1' },
        { id: 'b', memberId: 'm1' },
      ],
      [],
      [{ ...link('a', 'b'), id: 'l1' }],
    );
    expect(verifyCache(ok)).toEqual([]);
  });
});

describe('ordering and degenerate inputs', () => {
  it('orders components and split candidates by code unit, not by host locale', () => {
    // Under ICU collation '_x' sorts before 'A' and 'é' next to 'e'; by code unit
    // uppercase precedes '_' precedes lowercase. Canonical output must not depend
    // on where it was computed.
    const ids = ['é', 'e', 'a', '_x', 'A'];
    expect(components(ids, [])).toEqual([['A'], ['_x'], ['a'], ['e'], ['é']]);
    expect(components(ids, [{ ...link('é', 'A'), id: 'l1' }])).toEqual([
      ['A', 'é'],
      ['_x'],
      ['a'],
      ['e'],
    ]);
  });

  it('breaks an activity tie between split components by code-unit order', () => {
    let s = stateFrom([{ id: 'a' }, { id: 'B' }, { id: '_c' }]);
    s = applyLink(s, link('a', 'B')).state; // l1
    s = applyLink(s, link('B', '_c')).state; // l2
    const r = removeLink(s, 'l2', user);
    // Components {B, a} and {_c} both have activity 0; 'B' < '_c' by code unit,
    // so the component holding 'B' keeps the member id and '_c' is moved out.
    expect(memberOf(r.state, '_c')).not.toBe(memberOf(r.state, 'B'));
    expect(memberOf(r.state, 'B')).toBe(memberOf(r.state, 'a'));
    expect(r.events).toEqual([{ type: 'member.split', from: 'B', to: ['m4'], linkId: 'l2' }]);
  });

  it('is a no-op for a duplicate link between identities already in one member', () => {
    let s = stateFrom([{ id: 'a' }, { id: 'b' }]);
    s = applyLink(s, link('a', 'b')).state;
    const again = applyLink(s, link('b', 'a'));
    expect(again.events).toEqual([]);
    expect(again.audit.map((x) => x.action)).toEqual(['link.added']);
    expect(again.state.members.get('a')).toMatchObject({ status: 'active' });
    // Removing one of two parallel links leaves the member whole.
    expect(removeLink(again.state, 'l1', user).events).toEqual([]);
  });

  it('reports a cache diff for every identity of a disagreeing component, sorted', () => {
    const s = stateFrom(
      [
        { id: 'é', memberId: 'm1' },
        { id: 'A', memberId: 'm2' },
        { id: '_c', memberId: 'm2' },
      ],
      [],
      [{ ...link('é', 'A'), id: 'l1' }],
    );
    expect(verifyCache(s).map((d) => d.identityId)).toEqual(['A', '_c', 'é']);
  });
});

describe('ClusterIndex', () => {
  it('agrees with the pure functions over a mixed sequence of operations', () => {
    const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
    const seed = () => stateFrom(ids.map((id, n) => ({ id, activity: (n * 7) % 5 })));
    const ops: Array<['link', string, string] | ['unlink', string]> = [
      ['link', 'a', 'b'],
      ['link', 'c', 'd'],
      ['link', 'b', 'c'],
      ['link', 'e', 'f'],
      ['unlink', 'l3'],
      ['link', 'd', 'e'],
      ['link', 'a', 'f'],
      ['unlink', 'l2'],
      ['unlink', 'l2'],
    ];

    let pure = seed();
    const pureEvents = [];
    for (const op of ops) {
      const r =
        op[0] === 'link'
          ? applyLink(pure, link(op[1], op[2] as string), { now: '2026-06-01T00:00:00Z' })
          : removeLink(pure, op[1], user, { now: '2026-06-01T00:00:00Z' });
      pure = r.state;
      pureEvents.push(...r.events);
    }

    const ix = ClusterIndex.from(seed());
    const indexEvents = [];
    for (const op of ops) {
      const d =
        op[0] === 'link'
          ? ix.link(link(op[1], op[2] as string), { now: '2026-06-01T00:00:00Z' })
          : ix.unlink(op[1], user, { now: '2026-06-01T00:00:00Z' });
      indexEvents.push(...d.events);
    }

    expect([...ix.state.identities.entries()]).toEqual([...pure.identities.entries()]);
    expect([...ix.state.members.entries()]).toEqual([...pure.members.entries()]);
    expect(ix.state.links).toEqual(pure.links);
    expect(indexEvents).toEqual(pureEvents);
    expect(verifyCache(ix.state)).toEqual([]);
  });

  it('reports only what changed', () => {
    const ix = ClusterIndex.from(
      stateFrom([
        { id: 'a', activity: 1 },
        { id: 'b', activity: 1 },
        { id: 'c', activity: 9 },
      ]),
    );
    ix.link(link('a', 'b'));
    const merge = ix.link(link('b', 'c'), { now: '2026-07-01T00:00:00Z' });
    expect(merge.moved).toEqual([
      { identityId: 'a', from: 'a', to: 'c' },
      { identityId: 'b', from: 'a', to: 'c' },
    ]);
    expect(merge.tombstoned).toEqual([{ memberId: 'a', mergedInto: 'c' }]);
    expect(merge.createdMembers).toEqual([]);
    expect(merge.addedLinks.map((l) => l.id)).toEqual(['l2']);
    expect(merge.removedLinks).toEqual([]);

    const split = ix.unlink('l2', user, { now: '2026-07-02T00:00:00Z' });
    expect(split.createdMembers).toEqual([
      { id: 'm4', status: 'active', createdAt: '2026-07-02T00:00:00Z' },
    ]);
    expect(split.moved).toEqual([
      { identityId: 'a', from: 'c', to: 'm4' },
      { identityId: 'b', from: 'c', to: 'm4' },
    ]);
    expect(split.removedLinks.map((l) => l.removedAt)).toEqual(['2026-07-02T00:00:00Z']);
    expect(split.addedLinks).toEqual([]);
    // A second removal of the same link changes nothing.
    expect(ix.unlink('l2', user)).toMatchObject({ events: [], audit: [], moved: [] });
  });

  it('answers cluster questions without rebuilding the graph', () => {
    const ix = new ClusterIndex();
    ix.add({ id: 'sl', memberId: 'm1', activity: 10 });
    ix.add({ id: 'gh', memberId: 'm2', activity: 50 });
    ix.add({ id: 'dc', memberId: 'm3' });
    expect(ix.sameCluster('sl', 'gh')).toBe(false);
    expect(ix.clusterSize('sl')).toBe(1);
    ix.link(link('sl', 'gh'));
    ix.link(link('gh', 'dc'));
    expect(ix.sameCluster('sl', 'dc')).toBe(true);
    expect(ix.memberIdOf('sl')).toBe('m2');
    expect(ix.clusterSize('sl')).toBe(3);
    expect(ix.clusterOf('dc')).toEqual(['dc', 'gh', 'sl']);
    expect(ix.clusterActivity('dc')).toBe(60);
    // Negative assertions and cached counts are keyed by the member ids the
    // cluster has answered to, not only its current one.
    expect(ix.memberIdsOf('sl')).toEqual(['m1', 'm2', 'm3']);
    expect(ix.has('nope')).toBe(false);
    expect(() => ix.memberIdOf('nope')).toThrow(/unknown identity/);
  });

  it('stays linear: 25k links over 50k identities', () => {
    // The pure API copies the identity map and link array per call, so this
    // sequence would require ~1.25e9 map writes through that API.
    const n = 50_000;
    const ix = new ClusterIndex();
    for (let i = 0; i < n; i += 1) ix.add({ id: `i${i}`, activity: i % 3 });
    const started = Date.now();
    for (let i = 0; i + 1 < n; i += 2) {
      const d = ix.link(link(`i${i}`, `i${i + 1}`));
      expect(d.events).toHaveLength(1);
    }
    const elapsed = Date.now() - started;
    expect(ix.state.links).toHaveLength(n / 2);
    expect(ix.clusterSize('i0')).toBe(2);
    expect(elapsed).toBeLessThan(5_000);
  });
});

it('keeps the original account anchor when another component becomes more active', () => {
  const state = stateFrom(
    [
      { id: 'a', memberId: 'm', activity: 0 },
      { id: 'b', memberId: 'm', activity: 100 },
    ],
    [{ id: 'm', status: 'active', anchorIdentityId: 'a' }],
    [{ ...link('a', 'b'), id: 'edge' }],
  );
  const result = removeLink(state, 'edge', user);
  expect(memberOf(result.state, 'a')).toBe('m');
  expect(memberOf(result.state, 'b')).not.toBe('m');
});
