import { expect, it } from 'vitest';
import { targetsOf } from '../src/discover.js';

it('preserves GitHub repository visibility without changing destination eligibility or guessing missing flags', () => {
  expect(
    targetsOf('github', {
      repos: [
        { fullName: 'org/private', name: 'private', private: true },
        { fullName: 'org/public', name: 'public', private: false, archived: true },
        { fullName: 'org/unknown', name: 'unknown' },
      ],
    }),
  ).toEqual([
    { kind: 'repo', id: 'org/private', name: 'private', selectable: false, note: 'private' },
    { kind: 'repo', id: 'org/public', name: 'public', selectable: false, note: 'public, archived' },
    { kind: 'repo', id: 'org/unknown', name: 'unknown', selectable: false },
  ]);
});
