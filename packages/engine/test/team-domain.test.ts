/**
 * normaliseTeamDomain must stay linear: repeated slashes or dots must not
 * cause repeated scans of the same suffix.
 */
import { expect, it } from 'vitest';
import { normaliseTeamDomain } from '../src/team.js';

it('normalises a domain as it always did', () => {
  expect(normaliseTeamDomain('@Acme.IO')).toBe('acme.io');
  expect(normaliseTeamDomain(' https://acme.io/about/team ')).toBe('acme.io');
  expect(normaliseTeamDomain('acme.io...')).toBe('acme.io');
  for (const separator of ['。', '．', '｡']) {
    expect(normaliseTeamDomain(`@Acme${separator}JP${separator}`)).toBe('acme.jp');
    expect(normaliseTeamDomain(`例え${separator}テスト`)).toBe('例え.テスト');
  }
  expect(normaliseTeamDomain('acme.io/')).toBe('acme.io');
  expect(normaliseTeamDomain('acme')).toBeNull();
  expect(normaliseTeamDomain('bob@acme.io')).toBeNull();
  expect(normaliseTeamDomain('https://bob@acme.io/')).toBeNull();
  expect(normaliseTeamDomain('...')).toBeNull();
  // Only a path on the last line is cut; a line break ends the path match.
  for (const raw of ['a.io/x\nb.io/y', 'a.io\n/x', 'a.io/\r\nb.io', 'a.io/x/y c.io']) {
    const legacy = raw
      .trim()
      .toLowerCase()
      .replace(/^@+/, '')
      .replace(/^https?:\/\//, '')
      .replace(/\/.*$/, '')
      .replace(/\.+$/, '');
    expect(normaliseTeamDomain(raw), JSON.stringify(raw)).toBe(
      legacy === '' || !legacy.includes('.') || legacy.includes(' ') ? null : legacy,
    );
  }
});

it('does not go quadratic on long runs of dots or slashes', () => {
  for (const raw of [
    `a${'.'.repeat(100_000)}x`,
    `a.io/\n${'/'.repeat(100_000)}\nb`,
    `a.io${'/a'.repeat(50_000)}\n`,
  ]) {
    const started = performance.now();
    normaliseTeamDomain(raw);
    expect(performance.now() - started, raw.slice(0, 8)).toBeLessThan(250);
  }
});
