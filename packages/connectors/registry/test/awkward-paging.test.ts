/**
 * How every connector walks pages: whatever shape a source's pages take, and
 * wherever an import stops, the records are the ones it returns on one page.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Case, type Output, type Row, UNLISTED, walking } from './awkward.js';
import { registryTransport } from './awkward-case.js';
import { cases } from './awkward-cases.js';
import { first, second, third } from './awkward-inputs.js';

vi.mock('@ocmgr/egress', async (original) => ({
  ...(await original<typeof import('@ocmgr/egress')>()),
  fetchForKind: () =>
    ((input, init) => registryTransport.fetch(input, init)) satisfies typeof fetch,
}));

const gone: Row = { ...second, id: UNLISTED, author: UNLISTED };
const goneToo: Row = { ...gone, id: `1${UNLISTED}` };
const goneThree: Row = { ...gone, id: `2${UNLISTED}` };
function ids(o: Output) {
  const out = o.walk.flatMap((p) => [
    ...p.activities.map((a) => a.externalId),
    ...p.fragments.map((f) => `${f.externalId} ${f.field}`),
    ...(p.outcomes ?? []).map((v) => v.key),
  ]);
  for (const p of o.migration ?? []) out.push(...p.records.map((r) => r.id));
  return [...new Set(out)].sort();
}
const label = (c: Case) => [c.kind, c.variant].filter(Boolean).join('/');

describe.each(
  cases.filter((c) => c.kind !== 'enrichment' && !c.hookOnly).map((c) => [label(c), c] as const),
)('%s', (_label, c) => {
  afterEach(() => {
    walking.readTwice = false;
    walking.ignoresPage = false;
  });
  const expected = async () => {
    const o = await c.read({ rows: [first, second, third], size: 5 });
    expect(o.errors).toEqual([]);
    expect(ids(o).length).toBeGreaterThan(0);
    return ids(o);
  };
  it('one record a page', async () => {
    const o = await c.read({ rows: [first, second, third], size: 1 });
    expect(o.errors).toEqual([]);
    expect(ids(o)).toEqual(await expected());
  });
  const { gaps } = c;
  it.skipIf(gaps && 'full' in gaps).each([
    ['an empty page before the last', [first, second, gone, third], 1],
    ['empty pages in a row', [first, gone, goneToo, goneThree, second, third], 1],
    ['an empty first page', [gone, first, second, third], 1],
    ['a short page before the last', [first, gone, second, third], 2],
  ])('%s', async (_name, rows, size) => {
    const o = await c.read({ rows, size });
    // A short page still has a record on it, so nothing refuses that one.
    if (gaps && 'refuses' in gaps && size === 1) {
      expect(o.errors[0]).toMatch(gaps.refuses);
      return;
    }
    expect(o.errors).toEqual([]);
    expect(ids(o)).toEqual(await expected());
  });
  it('an import that stops after reading each page', async () => {
    walking.readTwice = true;
    const o = await c.read({ rows: [first, second, third], size: 1 });
    expect(o.errors).toEqual([]);
    walking.readTwice = false;
    expect(ids(o)).toEqual(await expected());
  });
  // Ending early would lose records without saying so, and reading on would
  // never end. collect() throws after 100 pages.
  it.skipIf(c.trustsPage)('a source that repeats its first page', async (test) => {
    const all = await expected();
    walking.ignoresPage = true;
    walking.replayed = false;
    let o: Output;
    try {
      o = await c.read({ rows: [first, second, third], size: 1 });
    } catch (error) {
      expect(String(error)).not.toContain('100 pages');
      return;
    }
    if (!walking.replayed) test.skip('Its stand-in reads each list once.');
    if (!o.errors.length) expect(ids(o)).toEqual(all);
  });
});
