import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LINK_LIMITS, LinkRedirector } from '../src/link-redirect.js';

/*
 * A Host lookup is charged to the client's own budget first and to the shared
 * overflow once that is spent. A real custom host gives back only what the
 * client paid: an overflow-paid lookup that finds a host must not top up the
 * client's own budget, or a client past its limit earns one own lookup back
 * for every real custom host it names. The clock is frozen, so nothing refills.
 */
describe('custom Host lookup budget', () => {
  const saved = process.env.OCMGR_LINKS;
  beforeEach(() => {
    process.env.OCMGR_LINKS = 'on';
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.OCMGR_LINKS;
    else process.env.OCMGR_LINKS = saved;
  });

  it('does not refund the client when the overflow paid for a real host', async () => {
    let real = false;
    let lookups = 0;
    const db = {
      sidePathSlots: () => 2,
      sweeper: async () => {
        lookups += 1;
        return {
          rows: real ? [{ workspace_id: 'ws', verified: true, disabled: false }] : [],
        };
      },
    };
    const redirector = new LinkRedirector({
      db: db as never,
      publicUrl: 'https://app.example',
      now: () => 0,
    });
    const own = LINK_LIMITS.missesPerClient.limit;
    const overflow = LINK_LIMITS.overflow.limit;

    // The client spends its own budget on hosts that do not exist.
    for (let i = 0; i < own; i += 1)
      expect(await redirector.hostKind(`miss-${i}.example`, 'client')).toBeNull();
    expect(lookups).toBe(own);

    // Past it, the overflow pays for a real custom host.
    real = true;
    expect(await redirector.hostKind('real.example', 'client')).toBe('custom');
    real = false;
    expect(lookups).toBe(own + 1);

    // Someone else spends the rest of the overflow.
    for (let i = 0; i < own + overflow - 1; i += 1)
      await redirector.hostKind(`flood-${i}.example`, 'other');
    expect(lookups).toBe(own + 1 + own + overflow - 1);

    // With its own budget and the overflow both spent, the client costs nothing.
    expect(await redirector.hostKind('one-more.example', 'client')).toBeNull();
    expect(lookups).toBe(own + 1 + own + overflow - 1);
  });

  it('still refunds a real host the client paid for itself', async () => {
    let lookups = 0;
    const db = {
      sidePathSlots: () => 2,
      sweeper: async () => {
        lookups += 1;
        return { rows: [{ workspace_id: 'ws', verified: true, disabled: false }] };
      },
    };
    const redirector = new LinkRedirector({
      db: db as never,
      publicUrl: 'https://app.example',
      now: () => 0,
    });
    // Every host is real, so the client's own budget never runs down.
    for (let i = 0; i < LINK_LIMITS.missesPerClient.limit + 5; i += 1)
      expect(await redirector.hostKind(`real-${i}.example`, 'client')).toBe('custom');
    expect(lookups).toBe(LINK_LIMITS.missesPerClient.limit + 5);
  });
});
