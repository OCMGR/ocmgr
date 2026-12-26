import { expect, it } from 'vitest';
import { markdownUrls } from '../src/markdown-urls.js';

it('resolves linked reference definitions and skips unused URLs and titles', () => {
  const bio = [
    '[my github.com/editor profile][HOME] [github.com/writer][] [github.com/owner]',
    '',
    '[home]: <https://github.com/ada> "github.com/title"',
    '[home]: https://github.com/duplicate',
    '[github.com/writer]: github.com/grace',
    '[github.com/owner]: github.com/lin',
    '[unused]: https://github.com/unused',
    '',
    'Find github.com/other here, including [ordinary github.com/plain text].',
  ].join('\n');
  expect(markdownUrls(bio)).toEqual([
    'https://github.com/ada',
    'github.com/grace',
    'github.com/lin',
    'github.com/other',
    'github.com/plain',
  ]);
});
it('keeps reference syntax inside a URL in the URL, and ignores label text on relative links', () => {
  const url = 'https://catalog.example.org/?view=[profile][home]&page=1';
  const bio = `${url} [github.com/editor][relative]\n\n[home]: github.com/unused\n[relative]: /about`;
  expect(markdownUrls(bio)).toEqual([url]);
});

it('uses the source positions of nested or quoted references', () => {
  const bio = [
    '> ![photo of github.com/editor][portrait] and [my [old] github.com/maintainer profile][home]',
    '>',
    '> [portrait]: </images/profile.jpg>',
    '> [home]:',
    '>   <https://github.com/ada>',
    '>   "github.com/title"',
  ].join('\n');
  expect(markdownUrls(bio)).toEqual(['https://github.com/ada']);
});

it.each(['1. ', '*a_', '\n=', '[a](b ('])('reads a long post of repeated %j quickly', (chunk) => {
  const started = performance.now();
  markdownUrls(`[home]: /x\n\n${chunk.repeat(32_000 / chunk.length)}`);
  expect(performance.now() - started).toBeLessThan(1_000);
});

it('still finds links in a long post, and still ignores definitions nothing uses', () => {
  const post = [
    'word '.repeat(2_000),
    'By [Ada](https://github.com/ada "title github.com/title") and github.com/grace.',
    '',
    '[unused]: https://github.com/unused',
    '> [quoted]: https://github.com/quoted',
  ].join('\n');
  expect(markdownUrls(post)).toEqual(['https://github.com/ada', 'github.com/grace']);
});
