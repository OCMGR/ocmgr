import { describe, expect, it } from 'vitest';
// @ts-expect-error a plain script
import { mistakesIn, sample } from '../scripts/plant.mjs';

interface Mistake {
  kind: string;
  from: number;
  to: number;
  put: string;
  line: number;
}
const source = [
  'const old = a >= b;',
  'const q = sql`select count(distinct x) from t',
  // biome-ignore lint/suspicious/noTemplateCurlyInString: source text
  '  where y >= ${from >= 1 ? sql`z desc` : 0}',
  '    and w is null',
  '    -- at the top, then desc',
  '    and (v = 1',
  '      or v = 2)`;',
].join('\n');

describe('planted mistakes', () => {
  const found = mistakesIn(source) as Mistake[];
  it('are in the SQL only, one to each place, and say which line', () => {
    expect(found.map((m) => `${m.line} ${m.kind}`)).toEqual([
      '2 distinct dropped',
      '3 >= to >',
      '3 desc to asc',
      '4 condition dropped',
      '4 is null to is not null',
    ]);
  });
  it('change that place alone', () => {
    const dropped = found.find((m) => m.kind === 'condition dropped') as Mistake;
    expect(source.slice(0, dropped.from) + dropped.put + source.slice(dropped.to)).toBe(
      source.replace('\n    and w is null', ''),
    );
  });
  it('are the same sample for the same seed', () => {
    expect(sample(found, 3, 7)).toEqual(sample(found, 3, 7));
    expect(new Set(sample(found, 99, 7)).size).toBe(found.length);
  });
});
