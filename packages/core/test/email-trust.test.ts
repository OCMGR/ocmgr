import { describe, expect, it } from 'vitest';
import {
  connectionTrustsEmailVerification,
  effectiveEmailVerification,
  isEmailField,
  newestSightingDecides,
} from '../src/email-trust.js';

describe('connectionTrustsEmailVerification', () => {
  it('trusts a Vanilla connection only when trustEmailConfirmed is set', () => {
    expect(connectionTrustsEmailVerification('vanilla', {})).toBe(false);
    expect(connectionTrustsEmailVerification('vanilla', null)).toBe(false);
    expect(connectionTrustsEmailVerification('vanilla', { trustEmailConfirmed: false })).toBe(
      false,
    );
    expect(connectionTrustsEmailVerification('vanilla', { trustEmailConfirmed: 'yes' })).toBe(
      false,
    );
    expect(connectionTrustsEmailVerification('vanilla', { trustEmailConfirmed: true })).toBe(true);
  });

  it('passes every other connection through as recorded', () => {
    for (const kind of ['github', 'slack', 'discourse', 'csv', 'generic']) {
      expect(connectionTrustsEmailVerification(kind, {})).toBe(true);
    }
  });

  it('governs the two email fields', () => {
    expect(isEmailField('email')).toBe(true);
    expect(isEmailField('commit_email')).toBe(true);
    expect(isEmailField('xref')).toBe(false);
  });

  it('lets the newest sighting decide on a Slack export, and nowhere else', () => {
    expect(newestSightingDecides('slack', { connector: 'slack-export' })).toBe(true);
    expect(newestSightingDecides('slack', {})).toBe(true);
    expect(newestSightingDecides('slack', { connector: 'slack' })).toBe(false);
    expect(newestSightingDecides('github', {})).toBe(false);
    const s = (verified: boolean, observedAt: string, field = 'email', insertedAt?: string) => ({
      field,
      valueNorm: 'ada@example.com',
      verified,
      observedAt,
      ...(insertedAt !== undefined ? { insertedAt } : {}),
    });
    const export_ = { trusted: true, newestDecides: true };
    expect(
      effectiveEmailVerification(
        [s(true, '2026-01-01T00:00:00Z'), s(false, '2026-02-01T00:00:00Z')],
        export_,
      ),
    ).toEqual([false, false]);
    expect(
      effectiveEmailVerification(
        [s(false, '2026-01-01T00:00:00Z'), s(true, '2026-02-01T00:00:00Z')],
        export_,
      ),
    ).toEqual([false, true]);
    // Same instant: the later insertion is the newer sighting.
    expect(
      effectiveEmailVerification(
        [
          s(true, '2026-01-01T00:00:00Z', 'email', '2026-01-02T00:00:00Z'),
          s(false, '2026-01-01T00:00:00Z', 'email', '2026-10-05T00:00:00Z'),
        ],
        export_,
      ),
    ).toEqual([false, false]);
    // Other sources read every sighting as recorded.
    expect(
      effectiveEmailVerification(
        [s(true, '2026-01-01T00:00:00Z'), s(false, '2026-02-01T00:00:00Z')],
        { trusted: true, newestDecides: false },
      ),
    ).toEqual([true, false]);
    // And an untrusted connection verifies no address at all.
    expect(
      effectiveEmailVerification(
        [s(true, '2026-01-01T00:00:00Z'), s(true, '2026-01-01T00:00:00Z', 'xref')],
        {
          trusted: false,
          newestDecides: false,
        },
      ),
    ).toEqual([false, true]);
  });
});
