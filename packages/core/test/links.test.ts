import { describe, expect, it } from 'vitest';
import { setQueryValue } from '../src/links.js';

const set = (href: string, key: string, value: string | null) => {
  const url = new URL(href);
  setQueryValue(url, key, value);
  return url.href;
};

describe('setQueryValue', () => {
  it('removes every stale click token without rewriting the destination', () => {
    expect(
      set('https://a.example/?/topic/&oc_click=one&q=a%20b&%6Fc_click=two#x', 'oc_click', null),
    ).toBe('https://a.example/?/topic/&q=a%20b#x');
    expect(set('https://a.example/?oc_click=old', 'oc_click', null)).toBe('https://a.example/');
  });
  it.each([
    ['https://a.example', 'https://a.example/?k=A+%26+B'],
    ['https://a.example/x?', 'https://a.example/x?k=A+%26+B'],
    ['https://a.example/x#part', 'https://a.example/x?k=A+%26+B#part'],
    [
      'https://forum.example/index.php?/topic/12-hello/',
      'https://forum.example/index.php?/topic/12-hello/&k=A+%26+B',
    ],
    [
      'https://a.example/x?q=a%20b&flag&sig=ab/~(1)%2B==',
      'https://a.example/x?q=a%20b&flag&sig=ab/~(1)%2B==&k=A+%26+B',
    ],
  ])('adds to %s and leaves the rest as written', (from, to) => {
    expect(set(from, 'k', 'A & B')).toBe(to);
    expect(new URL(to).searchParams.get('k')).toBe('A & B');
  });

  it('preserves literal question marks in the path query and parameter names', () => {
    expect(set('https://a.example/path??/topic&oc_click=old', 'oc_click', 'new')).toBe(
      'https://a.example/path??/topic&oc_click=new',
    );
    expect(set('https://a.example/path??k=keep&k=old&?k=last', 'k', 'new')).toBe(
      'https://a.example/path??k=keep&k=new&?k=last',
    );
  });

  it('replaces the first value in place and drops the others', () => {
    expect(set('https://a.example/x?a=%20&k=1&/b&%6B=2&kk=3', 'k', 'new')).toBe(
      'https://a.example/x?a=%20&k=new&/b&kk=3',
    );
  });
});
