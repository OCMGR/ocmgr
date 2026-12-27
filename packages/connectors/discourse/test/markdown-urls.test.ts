import { expect, it } from 'vitest';
import { expectLinearTime } from '../../../core/test/linear-time.js';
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

it.each(['1. ', '*a_', '\n=', '[a](b (', '[\r', '[a]: b (\n\n', '[a]: b "\n', '[[a][]['])(
  'reads a long post of repeated %j in linear time',
  (chunk) =>
    expectLinearTime((n) => markdownUrls(`[home]: /x\n\n${chunk.repeat(n / chunk.length)}](x)`)),
);

/** Text after the reference, so that it is too long for the Markdown parser. */
const PADDING = `\n\n${'word '.repeat(2_000)}`;

it.each([
  ['a used definition', '[my github.com/editor profile][home]\n\n[home]: https://github.com/ada'],
  ['an unused definition on two lines', '[unused]:\n  <https://github.com/other>'],
  [
    'a quoted one with its title below',
    '> [a github.com/x][q]\n>\n> [q]:\n>  <x.com/q>\n>  "x.com/t"',
  ],
  [
    'collapsed and shortcut references',
    '[w][] and [W]\n\n[w]: github.com/w&amp;1\n[w]: github.com/z',
  ],
  ['a link inside a label', '[a [b](x.com/in) x.com/out][home]\n\n[home]: x.com/home'],
  ['a line that only looks like a definition', 'text\n[home]: x.com/prose'],
  ['a reference that nothing defines', '[my x.com/editor][nope]\n\n[home]: x.com/home'],
  ['old line endings', '[my x.com/editor][home]\r\r[home]: x.com/home'],
])('reads %s in a long post as in a short one', (_, text) => {
  expect(markdownUrls(text + PADDING)).toEqual(markdownUrls(text));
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
