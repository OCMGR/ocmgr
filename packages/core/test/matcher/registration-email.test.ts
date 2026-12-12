/**
 * `registration_email` (ADR 0008 amendment): two
 * registrations on one per-registration connection that share an address and
 * agree on the name are one person, automatically — and nothing about that
 * reaches a comparison with any other connection.
 */
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SCORING,
  emailSourceCounts,
  emailSourceKey,
  registrantAccount,
  scorePair,
} from '../../src/score.js';
import type { Identity } from '../../src/types.js';
import { ident, type ObsSpec } from '../helpers.js';

const ZOOM = 'conn-zoom';

/** One Zoom registration, as the engine loads it from a `piece:zoom` connection. */
const registration = (id: string, obs: ObsSpec[], perRegistrationIds = true): Identity => ({
  ...ident(id, 'generic', obs, { connectionId: ZOOM, externalId: `registrant:${id}` }),
  ...(perRegistrationIds ? { perRegistrationIds: true } : {}),
});

const ctxFor = (ids: Identity[]) => ({ emailSourceCounts: emailSourceCounts(ids) });

describe('registration_email', () => {
  it('links two registrations of one person on one connection', () => {
    const a = registration('r1', [
      ['email', 'ada@example.org'],
      ['name', 'Ada Lovelace'],
    ]);
    const b = registration('r2', [
      ['email', 'Ada@Example.org'],
      ['name', 'Ada Lovelace'],
    ]);
    const r = scorePair(a, b, ctxFor([a, b]));
    expect(r).toMatchObject({
      tier: 'deterministic',
      rule: 'registration_email',
      decision: 'auto',
      pinned: false,
    });
  });

  it('is not the rule without the mapping flag: today’s review pair', () => {
    const a = registration(
      'r1',
      [
        ['email', 'ada@example.org'],
        ['name', 'Ada Lovelace'],
      ],
      false,
    );
    const b = registration(
      'r2',
      [
        ['email', 'ada@example.org'],
        ['name', 'Ada Lovelace'],
      ],
      false,
    );
    const r = scorePair(a, b, ctxFor([a, b]));
    expect(r.tier).toBe('probabilistic');
    expect(r.rule).not.toBe('registration_email');
  });

  it('accepts a side with no name, and a nickname', () => {
    const named = registration('r1', [
      ['email', 'bob@example.org'],
      ['name', 'Robert Hale'],
    ]);
    const nameless = registration('r2', [['email', 'bob@example.org']]);
    const nick = registration('r3', [
      ['email', 'bob@example.org'],
      ['name', 'Bob Hale'],
    ]);
    const all = [named, nameless, nick];
    expect(scorePair(named, nameless, ctxFor(all)).rule).toBe('registration_email');
    expect(scorePair(named, nick, ctxFor(all)).rule).toBe('registration_email');
  });

  it('refuses different names on one address', () => {
    const a = registration('r1', [
      ['email', 'pa@corp.example'],
      ['name', 'Priya Raman'],
    ]);
    const b = registration('r2', [
      ['email', 'pa@corp.example'],
      ['name', 'Lena Fischer'],
    ]);
    const r = scorePair(a, b, ctxFor([a, b]));
    expect(r.tier).toBe('probabilistic');
    expect(r.guards).toContain('registration_email: names_differ');
    // A person decides it: the disagreeing name alone would have dropped it.
    expect(r.decision).toBe('review');
    expect(r.gate.some((g) => g.startsWith('registration_names_differ'))).toBe(true);
    const plain = scorePair(
      { ...a, perRegistrationIds: undefined },
      { ...b, perRegistrationIds: undefined },
      ctxFor([a, b]),
    );
    expect(plain.decision).toBe('ignore');
  });

  it('refuses a role mailbox', () => {
    const a = registration('r1', [
      ['email', 'info@corp.example'],
      ['name', 'Ada Lovelace'],
    ]);
    const b = registration('r2', [
      ['email', 'info@corp.example'],
      ['name', 'Ada Lovelace'],
    ]);
    const r = scorePair(a, b, ctxFor([a, b]));
    expect(r.tier).toBe('probabilistic');
    expect(r.guards).toContain('registration_email: role_mailbox');
  });

  it('refuses an address over the shared-mailbox cap, counted per registrant name', () => {
    const names = ['Priya Raman', 'Lena Fischer', 'Tomas Okafor'];
    const regs = names.map((n, i) =>
      registration(`r${i}`, [
        ['email', 'pa@corp.example'],
        ['name', n],
      ]),
    );
    // A fourth registration under the first name agrees with the first, but the
    // address is held by three registrants, over `maxEmailPerSource`.
    const again = registration('r9', [
      ['email', 'pa@corp.example'],
      ['name', 'Priya Raman'],
    ]);
    const all = [...regs, again];
    const counts = emailSourceCounts(all);
    expect(counts.get(emailSourceKey(ZOOM, 'pa@corp.example'))).toBe(3);
    const r = scorePair(regs[0] as Identity, again, { emailSourceCounts: counts });
    expect(r.tier).toBe('probabilistic');
    expect(r.guards).toContain(
      `registration_email: email_on_gt${DEFAULT_SCORING.maxEmailPerSource}_in_generic`,
    );
  });

  it('counts ten registrations under one name as one account', () => {
    const regs = Array.from({ length: 10 }, (_, i) =>
      registration(`w${i}`, [
        ['email', 'ada@example.org'],
        ['name', 'Ada Lovelace'],
      ]),
    );
    expect(emailSourceCounts(regs).get(emailSourceKey(ZOOM, 'ada@example.org'))).toBe(1);
    expect(registrantAccount(['Lovelace Ada'])).toBe(registrantAccount(['ada  lovelace']));
  });

  it('never spans two connections, even two of the same mapping', () => {
    const a = registration('r1', [
      ['email', 'ada@example.org'],
      ['name', 'Ada Lovelace'],
    ]);
    const b = {
      ...registration('r2', [
        ['email', 'ada@example.org'],
        ['name', 'Ada Lovelace'],
      ]),
      connectionId: 'conn-zoom-2',
    };
    expect(scorePair(a, b, ctxFor([a, b])).rule).not.toBe('registration_email');
  });

  it('leaves a cross-source comparison exactly as it was', () => {
    // The regular's Slack account, with a verified copy of the same address.
    const slack = ident('sl', 'slack', [
      ['email', 'ada@example.org', { verified: true }],
      ['name', 'Ada Lovelace'],
    ]);
    const flagged = registration('r1', [
      ['email', 'ada@example.org'],
      ['name', 'Ada Lovelace'],
    ]);
    const plain = registration(
      'r1',
      [
        ['email', 'ada@example.org'],
        ['name', 'Ada Lovelace'],
      ],
      false,
    );
    const others = Array.from({ length: 9 }, (_, i) =>
      registration(`w${i}`, [
        ['email', 'ada@example.org'],
        ['name', 'Ada Lovelace'],
      ]),
    );
    const withFlag = scorePair(slack, flagged, ctxFor([slack, flagged, ...others]));
    const without = scorePair(slack, plain, ctxFor([slack, plain]));
    // Not a deterministic link: the registration's address is unverified.
    expect(withFlag.tier).toBe('probabilistic');
    expect(withFlag.rule).toBeUndefined();
    expect({ ...withFlag, evidence: [], signals: [] }).toEqual({
      ...without,
      evidence: [],
      signals: [],
    });
    expect(withFlag.p).toBe(without.p);
    expect(withFlag.decision).toBe(without.decision);
  });
});
