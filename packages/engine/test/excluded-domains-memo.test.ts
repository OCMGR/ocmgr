/**
 * `recentExcludedDomains` asks the whole-workspace aggregate at most once a
 * minute per workspace, so a burst of deliveries does not re-scan every email
 * observation while holding the graph fence.
 */
import type { TenantTx } from '@ocmgr/db';
import { beforeEach, describe, expect, it } from 'vitest';
import { forgetExcludedDomains, recentExcludedDomains } from '../src/keys.js';

function fakeTx(workspaceId: string, domains: () => string[]) {
  let calls = 0;
  const chain = {
    from: () => chain,
    where: () => chain,
    groupBy: () => chain,
    having: async () => {
      calls += 1;
      return domains().map((domain) => ({ domain, n: 501 }));
    },
  };
  const tx = { workspaceId, select: () => chain } as unknown as TenantTx;
  return { tx, calls: () => calls };
}

describe('recentExcludedDomains', () => {
  beforeEach(() => forgetExcludedDomains());

  it('reuses one answer for a minute, then asks again', async () => {
    let current = ['bigcorp.example'];
    const { tx, calls } = fakeTx('11111111-1111-4111-8111-111111111111', () => current);
    let now = 1_000_000;
    const clock = () => now;
    expect([...(await recentExcludedDomains(tx, clock))]).toEqual(['bigcorp.example']);
    current = ['bigcorp.example', 'other.example'];
    now += 59_000;
    expect([...(await recentExcludedDomains(tx, clock))]).toEqual(['bigcorp.example']);
    expect(calls()).toBe(1);
    now += 1_000;
    expect([...(await recentExcludedDomains(tx, clock))].sort()).toEqual([
      'bigcorp.example',
      'other.example',
    ]);
    expect(calls()).toBe(2);
  });

  it('keeps workspaces apart, and asks again if the clock goes backwards', async () => {
    const a = fakeTx('11111111-1111-4111-8111-111111111111', () => ['a.example']);
    const b = fakeTx('22222222-2222-4222-8222-222222222222', () => ['b.example']);
    let now = 5_000_000;
    const clock = () => now;
    expect([...(await recentExcludedDomains(a.tx, clock))]).toEqual(['a.example']);
    expect([...(await recentExcludedDomains(b.tx, clock))]).toEqual(['b.example']);
    now -= 1;
    await recentExcludedDomains(a.tx, clock);
    expect(a.calls()).toBe(2);
    expect(b.calls()).toBe(1);
  });
});
