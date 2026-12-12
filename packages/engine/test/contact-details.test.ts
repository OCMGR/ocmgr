import { Worker } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';
import { accountState, carriesContactDetails, stripContactDetails } from '../src/judgment-state.js';
import { toneState } from '../src/tone-state.js';

describe('phone typography and final projections', () => {
  it.each([
    '+44\u00a020\u00a07946\u00a00958',
    '+44\u202f20\u202f7946\u202f0958',
    '+44\u200920\u20097946\u20090958',
    '+44 20 7946 0958',
    '202\u2011555\u20110101',
    '202\u2013555\u20130101',
    '２０２-５５５-０１０１',
    '+٤٤ ٢٠ ٧٩٤٦ ٠٩٥٨',
    '＋４４　２０　７９４６　０９５８',
    '（２０２）５５５-０１０１',
    'phone: ٤٤٢٠٧٩٤٦٠٩٥٨',
    '２０２．５５５．０１０１',
    'phone：４４２０７９４６０９５８',
    'phone＝４４２０７９４６０９５８',
    '＋４４．２０．７９４６．０９５８',
    '+𝟜𝟜 𝟚𝟘 𝟟𝟡𝟜𝟞 𝟘𝟡𝟝𝟠',
  ])('screens and strips the original phone span: %s', (phone) => {
    const text = `Please contact ${phone} for support.`;
    expect(carriesContactDetails(text)).toBe(true);
    expect(stripContactDetails(text)).not.toContain(phone);
    expect(stripContactDetails(text)).toContain('[contact removed]');
    expect(carriesContactDetails(encodeURIComponent(text))).toBe(true);
    expect(
      accountState({
        id: 'account',
        connectionId: 'connection',
        externalId: 'external',
        sourceKind: 'github',
        observations: [
          {
            identityId: 'account',
            field: 'bio',
            value: text,
            valueNorm: text,
            verified: false,
            observedAt: '2026-10-02T00:00:00Z',
            ingestRunId: 'run',
          },
        ],
      }),
    ).toEqual({ source: 'github' });
    expect(
      toneState({
        eventId: 'event',
        threadRef: null,
        source: 'generic',
        type: 'message',
        isRoot: true,
        body: text,
        title: text,
      }),
    ).toMatchObject({
      body: expect.stringContaining('[contact removed]'),
      title: expect.stringContaining('[contact removed]'),
    });
  });

  it.each([
    'We shipped 2026.10 to 12000 members in 3 regions.',
    'Released on 2026-10-14; 1\u00a0234 members and 42 replies.',
    '２０２６年に１２０００人が参加しました。',
    'A count of ١٢٠٠٠ and version ٢٠٢٦.١٠.',
  ])('preserves ordinary dates, counts and versions: %s', (text) => {
    expect(carriesContactDetails(text)).toBe(false);
    expect(stripContactDetails(text)).toBe(text);
  });

  it.each([
    'Please call +44\n20\n7946\n0958 for help with this release.',
    `${'x'.repeat(3989)} +1234567890123456789012345`,
  ])('refuses a contact created by the final body projection', (body) => {
    expect(
      toneState({
        eventId: 'event',
        threadRef: null,
        source: 'generic',
        type: 'message',
        isRoot: true,
        body,
      }),
    ).toBeNull();
  });

  it('refuses contacts created by title and profile truncation', () => {
    const value = `${'x'.repeat(489)} +1234567890123456789012345`;
    expect(
      toneState({
        eventId: 'event',
        threadRef: null,
        source: 'generic',
        type: 'message',
        isRoot: true,
        body: 'A sufficiently long message for tone.',
        title: value,
      }),
    ).toBeNull();
    for (const field of ['bio', 'url', 'location_city'] as const) {
      expect(
        accountState({
          id: 'account',
          connectionId: 'connection',
          externalId: 'external',
          sourceKind: 'github',
          observations: [
            {
              identityId: 'account',
              field,
              value,
              valueNorm: value,
              verified: false,
              observedAt: '2026-10-02T00:00:00Z',
              ingestRunId: 'run',
            },
          ],
        }),
      ).toEqual({ source: 'github' });
    }
  });
});

describe('contact recognition across mailbox syntax', () => {
  it.each([
    '"Ada Lovelace"@example.com',
    String.raw`"Ada \"Countess\" Lovelace"@example.com`,
    String.raw`"Ada\\Lovelace"@example.com`,
    '"ada@example.com friend@example.org"@example.net',
    '""@example.com',
    'ada@[192.0.2.1]',
    'ada@[IPv6:2001:db8::1]',
    '"Ada Lovelace"@[IPv6:2001:db8::1]',
    '用户@例子。广告',
    '用户@例子．广告',
    '用户@例子｡广告',
    '📮@example.com',
    'jose\u0301@exa\u0308mple.org',
    'ada＠example．com',
    'ada﹫example.com',
    'ada@exam\u200bple.com',
    'ada@exam\u00adple.com',
    'ada@exam\u2060ple.com',
  ])('recognizes and removes the complete mailbox: %s', (address) => {
    const text = `Contact ${address} for help.`;
    expect(carriesContactDetails(text)).toBe(true);
    expect(stripContactDetails(text)).toBe('Contact [contact removed] for help.');
    expect(carriesContactDetails(encodeURIComponent(address))).toBe(true);
    expect(carriesContactDetails(`100% available; ${encodeURIComponent(address)}`)).toBe(true);
    expect(
      accountState({
        id: 'account',
        connectionId: 'connection',
        externalId: 'external',
        sourceKind: 'github',
        observations: [
          {
            identityId: 'account',
            field: 'bio',
            value: text,
            valueNorm: text,
            verified: false,
            observedAt: '2026-10-02T00:00:00Z',
            ingestRunId: 'run',
          },
        ],
      }),
    ).toEqual({ source: 'github' });
    expect(
      toneState({
        eventId: 'event',
        threadRef: null,
        source: 'generic',
        type: 'message',
        isRoot: true,
        body: text,
        title: text,
      }),
    ).toMatchObject({
      body: 'Contact [contact removed] for help.',
      title: 'Contact [contact removed] for help.',
    });
  });

  it('strips a phone number followed by unrelated numbers, keeping them', () => {
    // Greedy separators join them into one run longer than any E.164 number.
    const text = 'WhatsApp +44 7700 900123 2015 - 2024';
    expect(carriesContactDetails(text)).toBe(true);
    expect(stripContactDetails(text)).toBe('WhatsApp [contact removed] 2015 - 2024');
    expect(carriesContactDetails('Order +1234567890123456789012')).toBe(false);
  });

  it('recognizes ordinary mailboxes within quoted prose', () => {
    expect(stripContactDetails('She said "contact ada@example.com for help".')).toBe(
      'She said "contact [contact removed] for help".',
    );
  });

  it.each([
    'José García in 東京',
    '"A quoted name" and example.com',
    'Discuss @ada and @community',
    'Discuss ＠ada and ﹫community',
    'The version is [192.0.2.1]',
    'A malformed a@domain. and @example.org',
    'Working since 2020 with 12,345 members',
  ])('preserves text without contact details: %s', (text) => {
    expect(carriesContactDetails(text)).toBe(false);
    expect(stripContactDetails(text)).toBe(text);
  });

  it('finishes adversarial unrestricted strings in a terminable worker', async () => {
    // A generous watchdog is a hang guard, not a microbenchmark. Unanchored
    // regexp backtracking can take minutes on these million-character runs
    // and cannot be interrupted by a Vitest test timeout.
    const worker = new Worker(new URL('./contact-details-worker.mjs', import.meta.url));
    try {
      const result = await new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('contact recognizer did not finish')),
          15_000,
        );
        worker.once('message', (message: unknown) => {
          clearTimeout(timer);
          resolve(message);
        });
        worker.once('error', (error) => {
          clearTimeout(timer);
          reject(error);
        });
        worker.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`contact worker exited before completion (${code})`));
        });
      });
      expect(result).toBe('complete');
    } finally {
      await worker.terminate();
    }
  }, 25_000);
});
