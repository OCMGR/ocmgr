/**
 * How every connector walks pages: whatever shape a source's pages take, and
 * wherever an import stops, the records are the ones it returns on one page.
 */
import { MigrationSourceError } from '@ocmgr/engine';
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
  return out.sort();
}
const label = (c: Case) => [c.kind, c.variant].filter(Boolean).join('/');

// Only replay the list carrying the test rows. A repeated lookup proves nothing.
const lists: Record<string, RegExp[]> = {
  teams: [/\/members$/],
  tightknit: [/\/activity_logs$/],
  'slack-workflows': [/\/apps\.activities\.list$/],
  commonroom: [/\/activities$/],
  bettermode: [/OcmgrPosts/],
  bevy: [/\/user\/$/],
  circle: [/\/community_members$/],
  'circle/rsvp': [/\/event_attendees$/],
  discord: [/\/members$/],
  discourse: [/\/posts\.json$/],
  flarum: [/\/users$/],
  'gainsight-cc': [/\/user$/],
  github: [/\/issues$/],
  gradual: [/\/users$/],
  luma: [/\/guests\/list$/],
  meetup: [/events\(/],
  slack: [/^conversations\.history$/],
  vanilla: [/\/discussions$/],
  verint: [/\/users/],
  'piece:calendly': [/\/invitees$/],
  'piece:hubspot': [/\/contacts$/],
  'piece:posthog': [/\/persons\/$/, /\/events\/$/],
  'piece:reddit': [/\/new$/],
  'piece:typeform': [/\/responses$/],
  'piece:youtube': [/\/commentThreads$/],
  'piece:zoom': [/\/registrants$/],
  'piece:zoom/events': [/\/ticket_registration$/],
  'piece:zoom/instances': [/\/participants$/],
};

describe.each(
  cases.filter((c) => c.kind !== 'enrichment' && !c.hookOnly).map((c) => [label(c), c] as const),
)('%s', (name, c) => {
  afterEach(() => {
    walking.readTwice = false;
    walking.repeat = null;
  });
  const expected = async (size = 1) => {
    const o = await c.read({ rows: [first, second, third], size: 5 });
    expect(o.errors).toEqual([]);
    const records = ids(o);
    expect(records.length).toBeGreaterThan(0);
    // These stand-ins pad the first page with copies of its first row to reach
    // the fixed size at which the provider issues another page.
    if (c.kind === 'discourse') records.push(...Array<string>(50 - size).fill('topic:101'));
    if (c.kind === 'piece:typeform')
      records.push(...Array<string>(1000 - size).fill('form:FormAA:token-101'));
    // Stack Overflow looks up profiles per question page. The stand-in returns
    // all three owners on every lookup, in addition to the posts' author fields.
    if (c.kind === 'stackoverflow')
      for (let i = size; i < 3; i += size)
        for (const { author } of [first, second, third])
          records.push(`${author} name`, `${author} profile_url`);
    return records.sort();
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
    expect(ids(o)).toEqual(await expected(size));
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
  it.skipIf(c.trustsPage).each(lists[name] ?? [null])(
    'a source that repeats its first page %s',
    async (list) => {
      expect(list).toBeTruthy();
      const all = await expected();
      walking.repeat = list;
      walking.replayed = false;
      // These two walks run outside collect(). Accept only their own refusals,
      // so a stand-in hitting its page limit always fails the test.
      const o = await c.read({ rows: [first, second, third], size: 1 }).catch((error: unknown) => {
        if (
          c.kind === 'commonroom' &&
          error instanceof MigrationSourceError &&
          error.kind === 'contract'
        )
          return null;
        if (
          c.kind === 'piece:posthog' &&
          error instanceof Error &&
          error.message === 'Piece pagination did not advance'
        )
          return null;
        throw error;
      });
      expect(walking.replayed).toBe(true);
      if (o && !o.errors.some((error) => error.startsWith('walk '))) expect(ids(o)).toEqual(all);
    },
  );
});
