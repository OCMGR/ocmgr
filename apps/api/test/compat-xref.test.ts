import { expect, it } from 'vitest';
import { canonicalXref } from '../src/compat/map.js';

it('preserves canonical social handles while stripping only trailing URL slashes', () => {
  expect(canonicalXref('github', 'https://github.com/octocat///')).toBe('github:octocat');
  expect(canonicalXref('linkedin', 'https://linkedin.com/in/person///')).toBe('linkedin:person');
  expect(canonicalXref('github', '@octocat')).toBe('github:octocat');
  expect(canonicalXref('github', '@AdaL')).toBe('github:AdaL');
  expect(canonicalXref('github', 'https://github.com/0012345/')).toBe('github-login:0012345');
  expect(canonicalXref('github', 'https://github.com////')).toBeUndefined();
});

it('accepts profile URLs only on the named platform and ignores query strings and fragments', () => {
  expect(canonicalXref('github', 'www.github.com/%41daL?tab=repositories#top')).toBe('github:AdaL');
  expect(canonicalXref('twitter', 'https://x.com/AdaL?lang=en')).toBe('twitter:AdaL');
  expect(canonicalXref('linkedin', 'https://uk.linkedin.com/in/AdaL/?view=full')).toBe(
    'linkedin:AdaL',
  );
  for (const platform of ['github', 'twitter', 'linkedin']) {
    expect(canonicalXref(platform, 'https://forum.example.org/in/AdaL')).toBeUndefined();
  }
  for (const value of [
    'https://github.com/search',
    'https://github.com/ada/project',
    'ftp://github.com/ada',
    'https://github.com/ada%2Frepo',
  ]) {
    expect(canonicalXref('github', value)).toBeUndefined();
  }
});

it('handles a slash run interrupted before the suffix without rescanning it', () => {
  const path = `person${'/'.repeat(20_000)}!`;
  expect(canonicalXref('linkedin', `https://linkedin.com/in/${path}///`)).toBeUndefined();
});
