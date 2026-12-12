import { describe, expect, it } from 'vitest';
import { isAscii, transliterate } from '../../src/normalise/transliterate.js';

describe('transliterate', () => {
  it('strips diacritics via NFKD', () => {
    expect(transliterate('José Núñez')).toBe('Jose Nunez');
    expect(transliterate('Zoë Åström')).toBe('Zoe Astrom');
    expect(transliterate('Erdős Pál')).toBe('Erdos Pal');
  });
  it('maps letters NFKD leaves alone', () => {
    expect(transliterate('Straße')).toBe('Strasse');
    expect(transliterate('Søren Kierkegaard')).toBe('Soren Kierkegaard');
    expect(transliterate('Łukasz Đorđević')).toBe('Lukasz Dordevic');
    expect(transliterate('Æsir Þór')).toBe('AEsir THor');
    expect(transliterate('Ærø')).toBe('AEro');
  });
  it('folds typographic punctuation', () => {
    expect(transliterate('O’Brien')).toBe("O'Brien");
    expect(transliterate('Jean–Luc')).toBe('Jean-Luc');
  });
  it('leaves non-Latin scripts in place', () => {
    expect(transliterate('田中')).toBe('田中');
    expect(isAscii(transliterate('田中'))).toBe(false);
  });
  it('folds compatibility characters via NFKD', () => {
    expect(transliterate('ﬁne')).toBe('fine');
    expect(transliterate('Ｊｏｈｎ')).toBe('John');
  });
});
