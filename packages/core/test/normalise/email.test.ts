import { describe, expect, it } from 'vitest';
import {
  decodeGithubNoreply,
  emailKey,
  emailLocalKey,
  isAllDigits,
  isGithubNoreply,
  isRoleMailbox,
  normaliseEmail,
} from '../../src/normalise/email.js';

describe('normaliseEmail', () => {
  it('lowercases, trims and strips wrappers', () => {
    expect(normaliseEmail('  Jane.Doe@Example.COM ')).toBe('jane.doe@example.com');
    expect(normaliseEmail('mailto:Jane@example.com')).toBe('jane@example.com');
    expect(normaliseEmail('Jane Doe <jane@example.com>')).toBe('jane@example.com');
  });
  it('does not fold anything', () => {
    expect(normaliseEmail('jane.doe+tag@gmail.com')).toBe('jane.doe+tag@gmail.com');
  });
  it('rejects non-emails', () => {
    expect(normaliseEmail('not an email')).toBeNull();
    expect(normaliseEmail('jane@localhost')).toBeNull();
    expect(normaliseEmail('@example.com')).toBeNull();
    expect(normaliseEmail('')).toBeNull();
  });
  it('preserves the permissive domain grammar while rejecting late invalid characters', () => {
    expect(normaliseEmail('person@one.two.three')).toBe('person@one.two.three');
    // A trailing dot is the sentence the address ended, not the domain.
    expect(normaliseEmail('person@one.two.')).toBe('person@one.two');
    expect(normaliseEmail('person@.one.two')).toBe('person@.one.two');
    expect(normaliseEmail('person@.one')).toBeNull();
    expect(normaliseEmail('person@one.')).toBeNull();
    expect(normaliseEmail('person@one..two')).toBeNull();
    expect(normaliseEmail('person@one.two.three four')).toBeNull();
    expect(normaliseEmail('person@one.two.three@four')).toBeNull();
    expect(normaliseEmail('Name <person@one.two> ignored')).toBe('person@one.two');
  });
});

describe('emailKey', () => {
  it('folds gmail dots and plus tags and googlemail', () => {
    expect(emailKey('Jane.Doe+news@gmail.com')).toBe('janedoe@gmail.com');
    expect(emailKey('j.a.n.e.d.o.e@googlemail.com')).toBe('janedoe@gmail.com');
  });
  it('folds plus tags but not dots on other domains', () => {
    expect(emailKey('jane.doe+news@example.com')).toBe('jane.doe@example.com');
  });
  it('returns the local key', () => {
    expect(emailLocalKey('Jane.Doe+x@gmail.com')).toBe('janedoe');
    expect(emailLocalKey('nope')).toBeNull();
  });
});

describe('isRoleMailbox', () => {
  it('matches the list, with or without a domain', () => {
    for (const l of [
      'info',
      'support',
      'admin',
      'hello',
      'team',
      'sales',
      'billing',
      'contact',
      'security',
    ]) {
      expect(isRoleMailbox(`${l}@acme.com`), l).toBe(true);
      expect(isRoleMailbox(l), l).toBe(true);
    }
  });
  it('matches noreply variants and noreply domains', () => {
    expect(isRoleMailbox('noreply@acme.com')).toBe(true);
    expect(isRoleMailbox('no-reply@acme.com')).toBe(true);
    expect(isRoleMailbox('no_reply@acme.com')).toBe(true);
    expect(isRoleMailbox('do-not-reply@acme.com')).toBe(true);
    expect(isRoleMailbox('noreply-bot@acme.com')).toBe(true);
    expect(isRoleMailbox('notifications@noreply.example.com')).toBe(true);
    expect(isRoleMailbox('12345+jane@users.noreply.github.com')).toBe(true);
  });
  it('does not match people', () => {
    expect(isRoleMailbox('jane.doe@acme.com')).toBe(false);
    expect(isRoleMailbox('devon@acme.com')).toBe(false);
    expect(isRoleMailbox('helena@acme.com')).toBe(false);
  });
});

describe('decodeGithubNoreply', () => {
  it('decodes both forms', () => {
    expect(decodeGithubNoreply('12345+Jane-Doe@users.noreply.github.com')).toBe('jane-doe');
    expect(decodeGithubNoreply('janedoe@users.noreply.github.com')).toBe('janedoe');
    expect(isGithubNoreply('janedoe@users.noreply.github.com')).toBe(true);
  });
  it('returns null for other addresses', () => {
    expect(decodeGithubNoreply('jane@github.com')).toBeNull();
    expect(decodeGithubNoreply('jane@example.com')).toBeNull();
    expect(isGithubNoreply('jane@example.com')).toBe(false);
  });
});

describe('isAllDigits', () => {
  it('works', () => {
    expect(isAllDigits('12345')).toBe(true);
    expect(isAllDigits('12a45')).toBe(false);
    expect(isAllDigits('')).toBe(false);
  });
});
