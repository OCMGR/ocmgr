import { describe, expect, it } from 'vitest';
import {
  canonicalUrl,
  extractUrls,
  parseUrl,
  profileRef,
  profileRefFromUrl,
  urlKey,
} from '../../src/normalise/url.js';

describe('parseUrl / canonicalUrl', () => {
  it('tolerates a missing scheme and trailing punctuation', () => {
    expect(parseUrl('example.com/about).')?.pathname).toBe('/about');
    expect(canonicalUrl('HTTPS://WWW.Example.com/Blog/?utm=1#x')).toBe('example.com/Blog');
    expect(canonicalUrl('https://example.com/')).toBe('example.com');
  });
  it('rejects non-http and junk', () => {
    expect(parseUrl('mailto:jane@example.com')).toBeNull();
    expect(parseUrl('ftp://example.com')).toBeNull();
    expect(parseUrl('localhost')).toBeNull();
    expect(parseUrl('')).toBeNull();
  });
  it('strips only punctuation and slashes at the end', () => {
    expect(canonicalUrl('https://example.com/a...b///c///')).toBe('example.com/a...b///c');
    expect(canonicalUrl('https://example.com/a...b.,;:!?)]}>\'"')).toBe('example.com/a...b');
    expect(extractUrls('Read https://example.com/a...b.,;:!?')).toEqual([
      'https://example.com/a...b',
    ]);
  });
});

describe('profileRefFromUrl', () => {
  it('maps GitHub, Twitter/X and LinkedIn profiles', () => {
    expect(profileRefFromUrl('https://github.com/JaneDoe')?.ref).toBe('github:janedoe');
    expect(profileRefFromUrl('https://twitter.com/@JaneDoe')?.ref).toBe('twitter:janedoe');
    expect(profileRefFromUrl('https://x.com/janedoe?s=21')?.ref).toBe('twitter:janedoe');
    expect(profileRefFromUrl('https://uk.linkedin.com/in/Jane-Doe-123/')?.ref).toBe(
      'linkedin:jane-doe-123',
    );
  });
  it.each([
    'github.com/janedoe/some-repo',
    'github.com/jane-doe_acme/some-repo',
    'github.com/_acme',
    'github.com/jane_',
    'https://gist.github.com/janedoe/abcdef',
    'x.com/janedoe/status/123',
    'https://twitter.com/#!/janedoe/status/123',
    'https://uk.linkedin.com/in/janedoe/details/experience',
    'https://linkedin.com/in/janedoe%2Fdetails',
  ])('keeps a content URL without deriving an account key from %s', (raw) => {
    expect(profileRefFromUrl(raw)?.platform).toBe('site');
    expect(canonicalUrl(raw)).toBeTruthy();
    expect(urlKey(raw)).toBeNull();
  });
  it('falls back to site:host for reserved paths and other hosts', () => {
    expect(profileRefFromUrl('https://github.com/orgs/acme')?.ref).toBe('site:github.com');
    expect(profileRefFromUrl('https://twitter.com/i/flow')?.ref).toBe('site:twitter.com');
    expect(profileRefFromUrl('https://www.linkedin.com/company/acme')?.ref).toBe(
      'site:linkedin.com',
    );
    expect(profileRefFromUrl('https://www.janedoe.dev/about')?.ref).toBe('site:janedoe.dev');
  });
  it('returns null for non-URLs', () => {
    expect(profileRefFromUrl('not a url')).toBeNull();
  });
  it('does not throw on a malformed percent-escape in the path', () => {
    expect(profileRefFromUrl('https://github.com/%E0%A4%A')?.ref).toBe('site:github.com');
    expect(urlKey('https://example.com/%E0%A4%A')).toBe('site:example.com/%E0%A4%A');
    expect(profileRefFromUrl('https://linkedin.com/in/%zz')?.ref).toBe('linkedin:%zz');
  });
  it('builds refs from parts', () => {
    expect(profileRef('github', ' JaneDoe ')).toBe('github:janedoe');
  });
});

describe('urlKey', () => {
  it('uses the profile ref for platforms and host/path otherwise', () => {
    expect(urlKey('https://github.com/JaneDoe')).toBe('github:janedoe');
    expect(urlKey('https://janedoe.dev/')).toBe('site:janedoe.dev');
    expect(urlKey('https://janedoe.dev/posts/hello?ref=x')).toBe('site:janedoe.dev/posts/hello');
  });
});

describe('extractUrls', () => {
  it.each(['linkedin.com/in/josé', 'github.com/jane~smith', 'github.com/jane+smith'])(
    'preserves the full path and profile identity of %s with either spelling',
    (bare) => {
      expect(extractUrls(bare)).toEqual([bare]);
      expect(profileRefFromUrl(bare)).toEqual(profileRefFromUrl(`https://${bare}`));
    },
  );
  it('only extracts profile URLs that appear as separate links', () => {
    const article = 'https://docs.example.org/import/github.com/maintainer';
    expect(extractUrls(`Read ${article} or follow github.com/author`)).toEqual([
      article,
      'github.com/author',
    ]);
    expect(extractUrls('support.github.com/tickets help-github.com/contact')).toEqual([]);
    expect(extractUrls('github.com/author/project')).toEqual(['github.com/author/project']);
  });
  it('reads Markdown destinations when a label contains a URL or another bracket', () => {
    for (const label of [
      'docs/api',
      'github.com/ada',
      'https://github.com/stranger',
      'docs [v2/api]',
      String.raw`docs \]/api`,
    ]) {
      expect(extractUrls(`[${label}](https://github.com/ada)`)).toEqual(['https://github.com/ada']);
    }
    const external = 'https://catalog.example.org/?next=[profile](github.com/editor)';
    expect(extractUrls(`[github.com/stranger](${external})`)).toEqual([external]);
    expect(
      extractUrls('[docs/api](guide "github.com/editor")[me](<github.com/ada> "github.com/other")'),
    ).toEqual(['github.com/ada']);
  });
  it('consumes URI sub-delimiters while retaining separately quoted and marked-up links', () => {
    const lookup = "https://catalog.example.org/People('github.com/maintainer')";
    expect(extractUrls(`[catalog](${lookup})[me](github.com/ada) 'twitter.com/ada'`)).toEqual([
      lookup,
      'github.com/ada',
      'twitter.com/ada',
    ]);
    expect(extractUrls(`<a href='github.com/ada'>Ada</a>`)).toEqual(['github.com/ada']);
    expect(extractUrls("docs.example.org/?q='github.com/editor'")).toEqual([]);
    expect(extractUrls("//docs.example.org/?q='github.com/editor'")).toEqual([]);
    expect(extractUrls("ftp://docs.example.org/?q='github.com/editor'")).toEqual([]);
    expect(extractUrls("/lookup?profile='github.com/editor'")).toEqual([]);
    expect(
      extractUrls(String.raw`[docs](/lookup\)?profile='github.com/editor')[me](github.com/ada)`),
    ).toEqual(['github.com/ada']);
  });
  it('finds URLs and bare profile paths in text', () => {
    const urls = extractUrls(
      'Find me at https://github.com/janedoe or twitter.com/janedoe; blog: https://janedoe.dev/.',
    );
    expect(urls).toContain('https://github.com/janedoe');
    expect(urls).toContain('twitter.com/janedoe');
    expect(urls).toContain('https://janedoe.dev/');
  });
});
