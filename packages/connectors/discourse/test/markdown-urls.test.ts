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

it('keeps emphasized bare links and resolves neighbouring destinations at the original offsets', () => {
  const text = [
    '👋 **https://github.com/ada** and _github.com/grace_, ***github.com/lin***',
    '[**github.com/label**][home] [github.com/other](https://github.com/river)',
    '',
    '[home]: https://github.com/sam',
  ].join('\n');
  expect(markdownUrls(text)).toEqual([
    'https://github.com/ada',
    'github.com/grace',
    'github.com/lin',
    'https://github.com/sam',
    'https://github.com/river',
  ]);
});

it('keeps emphasis-like characters inside an ordinary URL intact', () => {
  for (const url of [
    'https://docs.example.org/?q=*github.com/ada*',
    'https://docs.example.org/(*github.com/ada*)',
  ]) {
    expect(markdownUrls(url)).toEqual([url]);
  }
  expect(markdownUrls('**github.com/ada**/notes')).not.toContain('github.com/ada');
  expect(markdownUrls('**github.com/ada**lovelace')).not.toContain('github.com/ada');
  expect(markdownUrls(`See github.com/ada and another_name.${PADDING}`)).toEqual([
    'github.com/ada',
  ]);
});

it.each(['1. ', '*a_', '\n=', '[a](b (', '[\r', '[a]: b (\n\n', '- [a]: b (\n', '_ ', '> a\n'])(
  'reads a long post of repeated %j in linear time',
  (chunk) =>
    expectLinearTime((n) => markdownUrls(`[a]: /x\n\n${chunk.repeat(n / chunk.length)}) x`)),
);

/** Text after the links, so that a post is too long for the Markdown parser. */
const PADDING = `\n\n${'word '.repeat(2_000)}`;

it.each([
  '[my github.com/editor profile][home]\n\n[home]: https://github.com/ada',
  '[unused]:\n  <https://github.com/other>',
  '`[home]`\n\n[home]: https://github.com/other',
  '[me](<https://github.com/other file>) and github.com/grace',
])('takes no URL from a long post with the Markdown link %j', (text) => {
  expect(markdownUrls(text + PADDING)).toEqual([]);
});

it('still finds the URLs of a long post with no Markdown link', () => {
  expect(markdownUrls(`By [Ada], github.com/grace.${PADDING}`)).toEqual(['github.com/grace']);
});
