import { describe, expect, it } from 'vitest';
import { blockingKeys } from '../src/blocking.js';
import { isRoleAddress, ROLE_ADDRESSES } from '../src/normalise/email.js';
import { scorePair } from '../src/score.js';
import { ident } from './helpers.js';

describe('catalogue role-address policy', () => {
  it.each(ROLE_ADDRESSES.localParts)(
    '%s never keys or deterministically links a CSV row',
    (local) => {
      const email = `${local}+imports@acme.test`;
      const csv = ident('csv', 'csv', [['email', email, { verified: true }]]);
      const native = ident('native', 'slack', [['email', email, { verified: true }]]);
      expect(isRoleAddress(email)).toBe(true);
      expect(scorePair(csv, native).decision).not.toBe('auto');
      expect(blockingKeys(csv).some((key) => key.kind === 'email')).toBe(false);
    },
  );
  it('keeps personal plus-addresses usable and normalises display addresses', () => {
    expect(isRoleAddress('Ada+news@acme.test')).toBe(false);
    expect(isRoleAddress('Team <DEVREL+news@acme.test>')).toBe(true);
    expect(isRoleAddress('noreply123@acme.test')).toBe(true);
  });
});
