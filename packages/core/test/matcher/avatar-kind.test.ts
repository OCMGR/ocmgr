/**
 * Blocking and scoring must read the same `avatar_kind`.
 *
 * Slack writes `avatar_kind: default` for a placeholder with no hash; when the
 * person later uploads a photo, the avatars job writes the photo's hash and
 * `avatar_kind: photo`. Both blocking and scoring must read the newest kind;
 * reading the oldest would permanently treat the photo as a placeholder,
 * since observations are append-only.
 */
import { describe, expect, it } from 'vitest';
import { blockingKeys, latestValue } from '../../src/blocking.js';
import { scorePair } from '../../src/score.js';
import { ident } from '../helpers.js';

const other = ident('b', 'github', [
  ['name', 'Jane Doe'],
  ['handle', 'janed'],
  ['avatar_hash', '0f0f0f0f0f0f0f0f'],
  ['avatar_kind', 'photo'],
]);

function sharedBands(a: ReturnType<typeof ident>, b: ReturnType<typeof ident>): number {
  const kb = blockingKeys(b).filter((k) => k.kind === 'avatar_band');
  return blockingKeys(a)
    .filter((k) => k.kind === 'avatar_band')
    .filter((k) => kb.some((x) => x.value === k.value)).length;
}

describe('avatar_kind is read once, the newest, by blocking and scoring', () => {
  it('scores a photo uploaded after a placeholder as the photo', () => {
    const a = ident('a', 'slack', [
      ['name', 'Jane Doe', { at: '2025-01-01T00:00:00Z' }],
      ['handle', 'jdoe', { at: '2025-01-01T00:00:00Z' }],
      ['avatar_kind', 'default', { at: '2025-01-01T00:00:00Z' }],
      ['avatar_hash', '0f0f0f0f0f0f0f0f', { at: '2025-06-01T00:00:00Z' }],
      ['avatar_kind', 'photo', { at: '2025-06-01T00:00:00Z' }],
    ]);
    expect(sharedBands(a, other)).toBeGreaterThan(0);
    const r = scorePair(a, other);
    expect(r.signals.find((s) => s.signal === 'avatar')?.outcome).toBe('agree');
    expect(r.anchors).toContain('avatar');
    expect(r.decision).toBe('auto');
  });

  it('treats a photo later replaced by a placeholder as no photo, in both places', () => {
    const a = ident('a', 'slack', [
      ['name', 'Jane Doe', { at: '2025-01-01T00:00:00Z' }],
      ['avatar_hash', '0f0f0f0f0f0f0f0f', { at: '2025-01-01T00:00:00Z' }],
      ['avatar_kind', 'photo', { at: '2025-01-01T00:00:00Z' }],
      ['avatar_kind', 'default', { at: '2025-06-01T00:00:00Z' }],
    ]);
    expect(sharedBands(a, other)).toBe(0);
    expect(scorePair(a, other).signals.find((s) => s.signal === 'avatar')?.outcome).toBe('missing');
  });

  it('reads recency from observedAt, not from array position', () => {
    const a = ident('a', 'slack', [
      ['avatar_kind', 'photo', { at: '2025-06-01T00:00:00Z' }],
      ['avatar_kind', 'default', { at: '2025-01-01T00:00:00Z' }],
      ['avatar_kind', 'logo', { at: 'not a date' }],
    ]);
    expect(latestValue(a.observations, 'avatar_kind')).toBe('photo');
  });
});
