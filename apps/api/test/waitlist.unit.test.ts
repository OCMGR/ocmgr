import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { normaliseWaitlistEmail, waitlistDelivery, waitlistRefusal } from '../src/waitlist.js';

const now = new Date('2026-12-16T00:00:00Z');
const email = (input: unknown) =>
  JSON.parse(waitlistDelivery(input, now, 'secret').raw.toString('utf8')).users[0].email;

describe('cached waitlist forms', () => {
  const raw = 'Ada@BÜCHER.example.';
  const canonical = 'ada@xn--bcher-kva.example';
  const user = { id: raw, email: raw };
  const activity = {
    id: `waitlist:${raw}`,
    userId: canonical,
    type: 'joined_waitlist',
    occurredAt: '2020-01-01T00:00:00Z',
    ref: 'https://ocmgr.com/',
    attribution: { version: 1, utmSource: 'community' },
  };

  it('produces the same payload and key as an existing ASCII signup', () => {
    const cached = waitlistDelivery({ users: [user], activities: [activity] }, now, 'secret');
    const current = waitlistDelivery(
      { email: canonical, attribution: activity.attribution },
      now,
      'secret',
    );
    expect(cached).toEqual(current);
    expect(cached.providerEventId).toBe(
      `waitlist:${createHmac('sha256', 'secret').update(canonical).digest('hex')}`,
    );
    expect(JSON.parse(cached.raw.toString())).toMatchObject({
      users: [{ id: canonical, email: canonical }],
      activities: [
        { id: `waitlist:${canonical}`, userId: canonical, attribution: activity.attribution },
      ],
    });
  });

  it.each([
    [{ ...user, id: 'other@example.com' }, activity],
    [user, { ...activity, userId: 'other@example.com' }],
    [user, { ...activity, id: 'waitlist:other@example.com' }],
    [user, { ...activity, id: canonical }],
  ])('rejects inconsistent IDs in %j and %j', (user, activity) => {
    expect(() => email({ users: [user], activities: [activity] })).toThrow(
      'Enter a valid waitlist signup.',
    );
  });
});

describe('waitlist signup addresses', () => {
  it.each([
    ['  Ada@Example.COM ', 'ada@example.com'],
    ['ada@example.com.', 'ada@example.com'],
    ['ada@bücher.example', 'ada@xn--bcher-kva.example'],
    ['Ada@ПРИМЕР。РФ。', 'ada@xn--e1afmkfd.xn--p1ai'],
    ['ada@xn--e1afmkfd.xn--p1ai', 'ada@xn--e1afmkfd.xn--p1ai'],
    ['ada@FAẞ.DE', 'ada@xn--fa-hia.de'],
    ['ada@ΟΣ.123abc.com', 'ada@xn--0xai.123abc.com'],
    ['ada@example.international', 'ada@example.international'],
    ['ada+demo@sub.example.co.uk', 'ada+demo@sub.example.co.uk'],
  ])('accepts %j as %j', (input, expected) => {
    expect(normaliseWaitlistEmail(input)).toBe(expected);
    expect(email({ email: input })).toBe(expected);
  });

  it.each([
    'not-an-address',
    'ada@example',
    'ada@example.c',
    '@example.com',
    'ada@@example.com',
    'ada@foo@example.com',
    'ada@...',
    'ada@example.com..',
    'ada@ex..ample.com',
    'ada@-example.com',
    'ada@example-.com',
    'ada@é-.com',
    'ada@xn--a.com',
    'ada@xn---bga.de',
    'ada@127.0.0.1',
    'ada@example.com/path',
    'ada@example.com\\path',
    'ada@example.com?query',
    'ada@example.com#fragment',
    'ada@example.com:80',
    'ada@%65xample.com',
    'ada@exam\tple.com',
    'ada@exam\r\nple.com',
    'ada@exam\u200bple.com',
    'ada@exam ple.com',
    'ad a@example.com',
    'ad..a@example.com',
    'é@example.com',
    'K@example.com',
    `${'a'.repeat(65)}@example.com`,
    `ada@${'a'.repeat(64)}.com`,
    `ada@${'ü'.repeat(58)}.com`,
    `ada@example.${'a'.repeat(64)}`,
  ])('refuses %j', (input) => {
    expect(() => waitlistDelivery({ email: input }, now, 'secret')).toThrow(
      'Enter a valid waitlist signup.',
    );
  });

  it('bounds the input before trimming and the ASCII mailbox after IDNA expansion', () => {
    const local = 'a'.repeat(64);
    const label = 'b'.repeat(63);
    const address = `${local}@${label}.${label}.${'c'.repeat(61)}`;
    expect(address).toHaveLength(254);
    expect(email({ email: address.padEnd(320) })).toBe(address);
    for (const input of [
      address.padEnd(321),
      `${address}c`,
      `${local}@${label}.${label}.${'ü'.repeat(56)}`,
    ]) {
      expect(() => email({ email: input })).toThrow('Enter a valid waitlist signup.');
    }
  });

  it('keeps distinct mailboxes and domains separate', () => {
    const key = (email: string) => waitlistDelivery({ email }, now, 'secret').providerEventId;
    expect(key('ada+demo@example.com')).not.toBe(key('ada@example.com'));
    expect(key('ada@FAẞ.DE')).toBe(key('ada@faß.de'));
    expect(key('ada@faß.de')).not.toBe(key('ada@fass.de'));
    expect(key('ada@ΟΣ.123abc.com')).not.toBe(key('ada@ος.123abc.com'));
  });

  it('returns a 400 with an email hint without reflecting the input', () => {
    expect(() => email({ email: 'private@example.com/path' })).toThrow(
      expect.objectContaining({
        status: 400,
        body: {
          error: {
            code: 'USAGE',
            message: 'Enter a valid waitlist signup.',
            hint: 'Check the email address: it should look like you@yourcommunity.com.',
          },
        },
      }),
    );
  });

  it('keys the delivery on the normalised address, so a retyped form is one signup', () => {
    const a = waitlistDelivery({ email: 'Ada@Example.com.' }, now, 'secret');
    const b = waitlistDelivery({ email: 'ada@example.com' }, now, 'secret');
    expect(a.providerEventId).toBe(b.providerEventId);
  });

  it.each([
    [undefined, { reason: 'not_json' }],
    [['ada@example.com'], { reason: 'not_object' }],
    [{ email: 'ada@example.c' }, { reason: 'email' }],
    [
      { email: 'ada@example.com', note: 'x', 'ada@example.com': 1 },
      { reason: 'unknown_field', fields: ['note'] },
    ],
    [{ users: [] }, { reason: 'shape', fields: ['users'] }],
  ])('names why %j was refused, never the address', (input, expected) => {
    expect(waitlistRefusal(input)).toEqual(expected);
  });

  it('logs the refusal reason without the address', () => {
    const lines: Array<[string, Record<string, unknown>]> = [];
    expect(() =>
      waitlistDelivery({ email: 'ada@example.c' }, now, 'secret', (m, f) => lines.push([m, f])),
    ).toThrow();
    expect(lines).toEqual([['waitlist signup refused', { reason: 'email' }]]);
    expect(JSON.stringify(lines)).not.toContain('ada@');
  });
});
