import { describe, expect, it } from 'vitest';
import {
  companyDomainFromEmail,
  companyNameKey,
  emailDomain,
  FREEMAIL_DOMAINS,
  isFreemailDomain,
} from '../../src/normalise/domain.js';

describe('freemail list', () => {
  it('has at least sixty entries', () => {
    expect(FREEMAIL_DOMAINS.size).toBeGreaterThanOrEqual(60);
  });
  it('recognises common providers case-insensitively', () => {
    expect(isFreemailDomain('Gmail.com')).toBe(true);
    expect(isFreemailDomain('outlook.com')).toBe(true);
    expect(isFreemailDomain('btinternet.com')).toBe(true);
    expect(isFreemailDomain('Ｇｍａｉｌ｡ＣＯＭ')).toBe(true);
    expect(isFreemailDomain('acme.com')).toBe(false);
  });
  it('recognises one DNS root dot and IDNA-ignored marks without folding other domains', () => {
    for (const domain of ['gmail.com.', 'gmail.com。', 'gmai\u00adl.com', 'gmai\u{e01ef}l.com｡'])
      expect(isFreemailDomain(domain), domain).toBe(true);
    for (const domain of ['gmail.com..', 'gmaíl.com', 'gmai\u200dl.com', 'gmail.com.acme.test'])
      expect(isFreemailDomain(domain), domain).toBe(false);
    expect(companyDomainFromEmail('ada@ac\u00adme.test')).toBe('ac\u00adme.test');
  });
});

describe('companyDomainFromEmail', () => {
  it('returns the domain for corporate addresses', () => {
    expect(companyDomainFromEmail('Jane@Acme.com')).toBe('acme.com');
    expect(companyDomainFromEmail('jane@ａｃｍｅ.jp')).toBe('ａｃｍｅ.jp');
    expect(companyDomainFromEmail('jane@mail.acme.co.uk')).toBe('mail.acme.co.uk');
  });
  it('returns null for freemail, github noreply and junk', () => {
    expect(companyDomainFromEmail('jane@gmail.com')).toBeNull();
    expect(companyDomainFromEmail('1+jane@users.noreply.github.com')).toBeNull();
    expect(companyDomainFromEmail('not-an-email')).toBeNull();
    expect(emailDomain('jane@')).toBeNull();
  });
});

describe('companyNameKey', () => {
  it('recognizes dotted legal forms only in suffix position', () => {
    for (const form of ['L.L.C.', 'L.L.P.', 'P.L.C.', 'B.V.', 'S.A.', 'S.R.L.', 'A.G.', 'N.V.'])
      expect(companyNameKey(`Acme ${form}`)).toBe('acme');
    expect(companyNameKey('Acme B V')).toBe('acme b v');
    expect(companyNameKey('B.V. Acme')).toBe('b v acme');
    expect(companyNameKey('Studio La.bs')).toBe('studio la bs');
    expect(companyNameKey('Studio C.O.M.P.A.N.Y.')).toBe('studio c o m p a n y');
  });

  it('folds case, a leading @ and a trailing legal form to one key', () => {
    expect(companyNameKey('Acme, Inc.')).toBe('acme');
    expect(companyNameKey('@acme')).toBe('acme');
    expect(companyNameKey('  ACME   Ltd ')).toBe('acme');
    expect(companyNameKey('Acme Rocket Systems')).toBe('acme rocket');
  });

  /**
   * The same mistake `FREEMAIL_DOMAINS` exists to stop, one field over. GitHub's
   * `company` is free text; two people writing "Freelance" is not a shared
   * employer, and `company.agree` is +2.0.
   */
  it('is null for what people write when they have no employer', () => {
    for (const v of [
      'Freelance',
      'freelancer',
      'Self-Employed',
      'self employed',
      'Independent',
      'Student',
      'Unemployed',
      'N/A',
      'none',
      'Open Source',
      'Remote',
      'Earth',
      'myself',
      'Looking for work',
    ]) {
      expect(companyNameKey(v), v).toBeNull();
    }
  });

  it('matches the whole value, so an employer that contains one of those words survives', () => {
    expect(companyNameKey('Student Beans')).toBe('student beans');
    expect(companyNameKey('Remote Protocol Labs')).toBe('remote protocol');
    expect(companyNameKey('Independent Publishers Group')).toBe('independent publishers');
  });

  it('is null for nothing, punctuation and a single character', () => {
    expect(companyNameKey('')).toBeNull();
    expect(companyNameKey('---')).toBeNull();
    expect(companyNameKey('X')).toBeNull();
  });
});
