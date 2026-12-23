import { describe, expect, it } from 'vitest';
import { buildProfile } from '../src/survivorship.js';
import { ident } from './helpers.js';

describe('equal-time observations on one account', () => {
  it('uses completeness regardless of input order for two observations of the same instant', () => {
    const identity = ident('account', 'slack', [
      ['name', 'Ada', { at: '2026-01-01T00:00:00Z' }],
      ['name', 'Ada Lovelace', { at: '2026-01-01T00:00:00.000Z' }],
    ]);
    const forward = buildProfile({ memberId: 'member', identities: [identity] });
    const reverse = buildProfile({
      memberId: 'member',
      identities: [{ ...identity, observations: [...identity.observations].reverse() }],
    });
    expect(forward.attrs.name).toBe('Ada Lovelace');
    expect(reverse).toEqual(forward);
  });

  it('prefers the later name over a more complete one in the same millisecond', () => {
    const identity = ident('account', 'slack', [
      ['name', 'Ada Lovelace', { at: '2026-01-01T00:00:00.000001Z' }],
      ['name', 'Ada', { at: '2026-01-01T00:00:00.000002Z' }],
    ]);
    expect(buildProfile({ memberId: 'm', identities: [identity] }).attrs.name).toBe('Ada');
  });

  it('uses stable observation IDs when completeness is tied', () => {
    const identity = ident('account', 'slack', [
      ['title', 'Engineer'],
      ['title', 'Director'],
    ]);
    const forward = buildProfile({ memberId: 'member', identities: [identity] });
    const reverse = buildProfile({
      memberId: 'member',
      identities: [{ ...identity, observations: [...identity.observations].reverse() }],
    });
    expect(reverse).toEqual(forward);
  });
});
