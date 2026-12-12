/**
 * The single-pass scanner follows the email regex's boundaries: both come
 * from the original text, and a match resumes the scan after itself, as
 * `matchAll` does.
 */
import { normaliseEmail } from '@ocmgr/core';
import { expect, it } from 'vitest';
import { textReferences } from '../src/parse.js';

const AT = '2026-01-05T11:00:00.000Z';
const CTX = { connectionId: 'conn-slack', ingestRunId: 'run-1', now: () => AT };
const LEGACY = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;

const addresses = (text: string) =>
  textReferences(CTX, 'U1', text, AT)
    .map((f) => f.value)
    .filter((v) => v.startsWith('mailto:'));

function legacy(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(LEGACY)) {
    const email = normaliseEmail(m[0]);
    if (email !== null) out.add(`mailto:${email}`);
  }
  return [...out];
}

it('does not cut an address out of a longer word', () => {
  expect(addresses('o1@m.om_m')).toEqual([]);
  expect(addresses('write to o1@m.om, not o1@m.om_m')).toEqual(['mailto:o1@m.om']);
});

it('does not find a second address inside the first', () => {
  expect(addresses('a@b.com@c.org')).toEqual(['mailto:a@b.com']);
});

it('agrees with the regex it replaced on a seeded sample of hostile strings', () => {
  let seed = 7;
  const random = () => {
    seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
    return seed / 2 ** 31;
  };
  const alphabet = 'ab1._%+-@ _!mo';
  for (let i = 0; i < 50_000; i += 1) {
    let text = '';
    const length = 1 + Math.floor(random() * 16);
    for (let j = 0; j < length; j += 1) text += alphabet[Math.floor(random() * alphabet.length)];
    expect(addresses(text), JSON.stringify(text)).toEqual(legacy(text));
  }
});
