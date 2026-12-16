import { describe, expect, it } from 'vitest';
import { normaliseWaitlistEmail, waitlistDelivery } from '../src/waitlist.js';

const now = new Date('2026-12-16T00:00:00Z');
const email = (input: unknown) =>
  JSON.parse(waitlistDelivery(input, now, 'secret').raw.toString('utf8')).users[0].email;

describe('waitlist signup addresses', () => {
  it.each([
    ['  Ada@Example.COM ', 'ada@example.com'],
    ['ada@example.com.', 'ada@example.com'],
    ['ada@bücher.example', 'ada@xn--bcher-kva.example'],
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
    `${'a'.repeat(300)}@example.com`,
  ])('refuses %j', (input) => {
    expect(() => waitlistDelivery({ email: input }, now, 'secret')).toThrow(
      'Enter a valid waitlist signup.',
    );
  });

  it('keys the delivery on the normalised address, so a retyped form is one signup', () => {
    const a = waitlistDelivery({ email: 'Ada@Example.com.' }, now, 'secret');
    const b = waitlistDelivery({ email: 'ada@example.com' }, now, 'secret');
    expect(a.providerEventId).toBe(b.providerEventId);
  });
});
