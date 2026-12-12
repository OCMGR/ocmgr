/**
 * An address keeps no wrapping it arrived in.
 *
 * Angle brackets must be removed before a leading `mailto:`, so
 * `<mailto:jane@acme.com>` becomes the bare address. Trailing `.`, `;` and `,`
 * copied out of prose must go too. Otherwise the verified-email rule would
 * miss the pair, and `jane@gmail.com.` would escape the freemail check and
 * become a company domain.
 */
import { describe, expect, it } from 'vitest';
import { blockingKeys } from '../../src/blocking.js';
import {
  companyDomainFromEmail,
  companyDomainParents,
  emailKey,
  normaliseEmail,
} from '../../src/normalise/index.js';
import { scorePair } from '../../src/score.js';
import { ident } from '../helpers.js';

describe('normaliseEmail removes the wrapping an address arrives in', () => {
  it('strips mailto: inside angle brackets and Slack link markup', () => {
    for (const raw of [
      '<mailto:jane@acme.com>',
      'Jane <mailto:jane@acme.com>',
      '<mailto:jane@acme.com|jane@acme.com>',
      'MAILTO:Jane@Acme.com',
    ]) {
      expect(normaliseEmail(raw), raw).toBe('jane@acme.com');
    }
  });

  it('strips trailing sentence punctuation and stray brackets', () => {
    for (const raw of [
      'jane@acme.com.',
      'jane@acme.com;',
      'jane@acme.com,',
      'jane@acme.com>',
      '<jane@acme.com',
    ]) {
      expect(normaliseEmail(raw), raw).toBe('jane@acme.com');
    }
  });

  it('keeps a freemail address with a trailing dot out of the company domains', () => {
    expect(emailKey('jane@gmail.com.')).toBe('jane@gmail.com');
    expect(companyDomainFromEmail(emailKey('jane@gmail.com.') as string)).toBeNull();
  });

  it('lets the deterministic rule link a wrapped verified address to the bare one', () => {
    const a = ident('a', 'slack', [['email', '<mailto:jane@acme.com>', { verified: true }]]);
    const b = ident('b', 'github', [['email', 'jane@acme.com.', { verified: true }]]);
    const r = scorePair(a, b);
    expect(r.tier).toBe('deterministic');
    expect(r.decision).toBe('auto');
  });

  it('still refuses what is not an address', () => {
    for (const raw of ['jane@acme', 'jane@acme.', '@acme.com', 'jane doe@acme.com', 'mailto:']) {
      expect(normaliseEmail(raw), raw).toBeNull();
    }
  });

  it.each(['。', '．', '｡'])(
    'recognises DNS separator %s while preserving mailbox ownership',
    (sep) => {
      const domain = `acme${sep}jp`;
      const address = `Jane@AcMe${sep}JP`;
      const a = ident('a', 'slack', [
        ['name', 'Jane Doe'],
        ['email', address, { verified: true }],
      ]);
      const b = ident('b', 'github', [['email', `jane@${domain}`, { verified: true }]]);
      const ascii = ident('c', 'github', [['email', 'jane@acme.jp', { verified: true }]]);
      expect(emailKey(address)).toBe(`jane@${domain}`);
      expect(blockingKeys(a)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: 'domain_name', value: `${domain}:jane` }),
          expect.objectContaining({ kind: 'email', value: `jane@${domain}` }),
        ]),
      );
      expect(scorePair(a, b)).toMatchObject({ tier: 'deterministic', decision: 'auto' });
      expect(scorePair(a, ascii).tier).not.toBe('deterministic');
      expect(companyDomainFromEmail(`ada@GMAIL${sep}COM${sep}`)).toBeNull();
      expect(companyDomainParents(`ada@mail${sep}AcMe${sep}JP${sep}`)).toEqual([
        'mail.acme.jp',
        'acme.jp',
      ]);
      expect(companyDomainParents(`ada@elsewhere${sep}test/path`)).toEqual([]);
      for (const domain of [`acme${sep}`, `acme.${sep}jp`, `${sep}acme.jp`]) {
        expect(normaliseEmail(`ada@${domain}`)).toBeNull();
      }
    },
  );
});
