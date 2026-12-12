import { describe, expect, it } from 'vitest';
import { memberTotalAsOf, memberTotalLabel } from '../src/lib/member-total.js';

describe('member view count labels', () => {
  it('distinguishes exact and capped counts at the boundary', () => {
    expect(memberTotalLabel({ total: 10000, totalCapped: false })).toBe('10,000');
    expect(memberTotalLabel({ total: 10000, totalCapped: true })).toBe('10,000+');
  });
  it('shows the timestamp of an estimate in UTC, and can suppress estimates for search', () => {
    const page = {
      total: 10000,
      totalCapped: true,
      estimatedTotal: 553214,
      estimatedAt: '2026-12-11T21:00:00+01:00',
    };
    expect(memberTotalLabel(page)).toBe('About 553,214 · as of 20:00');
    expect(memberTotalLabel(page, false)).toBe('10,000+');
    expect(memberTotalLabel(page, true, false)).toBe('About 553,214');
    expect(memberTotalAsOf(page)).toBe('as of 20:00');
  });
  it('has no as-of time without both estimate fields', () => {
    expect(memberTotalAsOf({ total: 10000, totalCapped: true })).toBeUndefined();
    expect(
      memberTotalAsOf({ total: 10000, totalCapped: true, estimatedTotal: 553214 }),
    ).toBeUndefined();
    expect(memberTotalLabel({ total: 10000, totalCapped: true, estimatedTotal: 553214 })).toBe(
      '10,000+',
    );
  });
});
