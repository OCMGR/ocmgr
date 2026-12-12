/**
 * Every operation that changes which member an account belongs to says so in
 * its audit records: the accounts named in a `MEMBERSHIP_ACTIONS`
 * record are exactly the accounts the operation moved, from where to where,
 * and nothing else. Driven over random sequences of links, removals, identity
 * splits and undos, so a new operation or record shape that forgets its moves
 * fails here before it reaches the database.
 */
import { describe, expect, it } from 'vitest';
import {
  type AuditRecord,
  type ClusterDelta,
  ClusterIndex,
  MEMBERSHIP_ACTIONS,
  type NewLink,
} from '../src/cluster.js';
import type { Actor } from '../src/types.js';

const system: Actor = { type: 'system' };

/** Net account moves an operation's audit records claim, in record order. */
function claimed(audit: readonly AuditRecord[], before: ReadonlyMap<string, string>) {
  const net = new Map<string, string>();
  for (const r of audit) {
    if (!(MEMBERSHIP_ACTIONS as readonly string[]).includes(r.action)) continue;
    const moves =
      r.action === 'member.merged'
        ? r.moved.map((identity) => ({ identity, from: r.loser, to: r.survivor }))
        : r.action === 'member.split' || r.action === 'identity.split'
          ? r.moves.flatMap((m) =>
              m.identities.map((identity) => ({ identity, from: r.from, to: m.to })),
            )
          : [];
    for (const m of moves) {
      expect(net.get(m.identity) ?? before.get(m.identity)).toBe(m.from);
      net.set(m.identity, m.to);
    }
    if (r.action === 'member.split' || r.action === 'identity.split')
      for (const identity of r.kept) expect(net.get(identity) ?? before.get(identity)).toBe(r.from);
  }
  return net;
}

/** A small deterministic generator, so a failure names its seed. */
function random(seed: number) {
  let s = seed >>> 0;
  return (n: number) => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s % n;
  };
}

describe('membership moves in audit records', () => {
  for (const seed of [1, 2, 3, 5, 8, 13, 21, 34]) {
    it(`records exactly the accounts each operation moved (seed ${seed})`, () => {
      const next = random(seed);
      const ix = new ClusterIndex();
      const ids = Array.from({ length: 12 }, (_, i) => `i${String(i).padStart(2, '0')}`);
      for (const [i, id] of ids.entries()) ix.add({ id, activity: (i * 7) % 5 });
      let counter = 0;
      const options = () => ({
        now: `2026-01-01T00:00:${String(counter % 60).padStart(2, '0')}Z`,
        ids: { member: () => `m${++counter}`, link: () => `l${++counter}` },
      });
      const history: AuditRecord[] = [];
      for (let op = 0; op < 60; op++) {
        const before = new Map(ids.map((id) => [id, ix.memberIdOf(id)]));
        let delta: ClusterDelta;
        const kind = next(4);
        const open = ix.state.links.filter((l) => l.removedAt === undefined);
        if (kind === 0 || open.length === 0) {
          const a = ids[next(ids.length)] as string;
          const b = ids[next(ids.length)] as string;
          if (a === b) continue;
          const link: NewLink = {
            aIdentityId: a,
            bIdentityId: b,
            confidence: 0.9,
            method: 'probabilistic',
            evidence: {},
            createdBy: system,
            pinned: false,
          };
          delta = ix.link(link, options());
        } else if (kind === 1) {
          delta = ix.unlink(open[next(open.length)]?.id as string, system, options());
        } else if (kind === 2) {
          delta = ix.splitIdentity(ids[next(ids.length)] as string, system, options());
        } else {
          const record = history[next(Math.max(1, history.length))];
          if (record === undefined) continue;
          delta = ix.undo(record, system, options());
        }
        history.push(...delta.audit);
        const net = claimed(delta.audit, before);
        for (const id of ids) expect(net.get(id) ?? before.get(id)).toBe(ix.memberIdOf(id));
        // A delta that moved anything carries at least one record saying so.
        if (delta.moved.some((m) => m.from !== m.to))
          expect(
            delta.audit.some((r) => (MEMBERSHIP_ACTIONS as readonly string[]).includes(r.action)),
          ).toBe(true);
      }
    });
  }
});
