/**
 * The copy layer, against the strings the matcher actually emits.
 *
 * Every sentence on the review screen is assembled from `gate`, `signals`
 * and `forcedReview`, built in `packages/core/src/score.ts`. That coupling
 * has no type behind it: if the scorer rewords a line, the UI can fall
 * through to printing the matcher's raw sentence.
 *
 * The fixtures below are copied verbatim from the scorer, so a changed
 * gate line requires updating both ends together.
 */
import { describe, expect, it } from 'vitest';
import type { ReviewItem, ReviewSignal } from '../src/api/client.js';
import {
  activityRows,
  compareRows,
  gateReasons,
  heldBecause,
  matchesQuery,
  percent,
  reasonLine,
  verdictFor,
} from '../src/lib/language.js';

/** score.ts, verbatim. Each of these is a template with the numbers filled in. */
const GATE = {
  clusterSize:
    'cluster_size: linking these would make a member of 7 identities, over the cap of 5; ' +
    'a big merge is the expensive mistake, so it waits',
  clusterSizeDeterministic:
    'cluster_size: the verified_email rule matched, but linking these would make a ' +
    'member of 7 identities, over the cap of 5',
  noAnchor:
    'no_anchor: p 0.913 clears 0.9 but nothing that can anchor a link agrees ' +
    '(email, xref, avatar, handle); name-class evidence never auto-links on its own',
  handleDerived:
    'handle_derived_from_name: handle "priyar" is derived from name "Priya Raghunathan", ' +
    'so the only agreeing anchor restates the name; no independent signal agrees, so the ' +
    'pair needs a human',
  hardDisagree:
    'hard_disagree: email disagrees, and a hard disagreement blocks an auto-link at any score',
  csvSource:
    'csv_source: a CSV row auto-links only on an exact match to a verified non-role email ' +
    '(ADR 0008); probabilistic evidence, however strong, goes to review',
  genericUnverified:
    'generic_unverified: a generic-source row carrying no verified email is caller-asserted ' +
    'data, which ADR 0008 never auto-links',
  numberedSibling:
    'numbered_handle_sibling: handles jsmith and jsmith2 differ only by a trailing number, in ' +
    'one discourse source, and nothing the handle does not already say agrees (email, xref, ' +
    'avatar, shared_url): a collision suffix is how the second person to want a handle is ' +
    'named, so the pair rests on a handle the two accounts deliberately do not share; a ' +
    'person can see two biographies and this cannot',
};

const item = (over: Partial<ReviewItem>): ReviewItem =>
  ({
    id: 'rev-1',
    rank: 1,
    status: 'open',
    score: 0.87,
    priority: 0.87,
    tier: 'probabilistic',
    anchors: [],
    forcedReview: [],
    guards: [],
    gate: [],
    evidence: [],
    signals: [],
    a: {
      identityId: 'id-a',
      label: 'slack:priya.r',
      source: 'slack',
      memberId: 'mem-a',
      memberSize: 1,
      emails: [],
      activity90d: 0,
    },
    b: {
      identityId: 'id-b',
      label: 'github:priyar',
      source: 'github',
      memberId: 'mem-b',
      memberSize: 1,
      emails: [],
      activity90d: 0,
    },
    actions: { merge: 'a', notSame: 'b', skip: 'c' },
    ...over,
  }) as ReviewItem;

const sig = (over: Partial<ReviewSignal> & { signal: string }): ReviewSignal =>
  ({ outcome: 'agree', weight: 1, anchor: false, evidence: [], ...over }) as ReviewSignal;

describe('heldBecause, over the gate lines the scorer really writes', () => {
  it('turns the cluster cap into the sentence the wire asks for', () => {
    // The artboard's exact line. "person" and "accounts" rather than "member"
    // and "identities": the reviewer is not a database.
    expect(heldBecause(item({ gate: [GATE.clusterSize] }))).toBe(
      'Merging would give this person 7 linked accounts.',
    );
  });

  it('reads the same number out of the deterministic variant of that line', () => {
    // Two branches of the scorer write the cap differently; both must match.
    expect(heldBecause(item({ gate: [GATE.clusterSizeDeterministic] }))).toBe(
      'Merging would give this person 7 linked accounts.',
    );
  });

  it('has a sentence for every gate the scorer can emit', () => {
    const phrasings = Object.values(GATE).map((line) => heldBecause(item({ gate: [line] })));
    for (const [index, phrasing] of phrasings.entries()) {
      // No gate falls through to printing the matcher's own paragraph at a
      // reviewer, which is what 120 characters of scorer looks like on the
      // screen.
      expect(phrasing, Object.keys(GATE)[index]).not.toContain('ADR 0008');
      expect(phrasing, Object.keys(GATE)[index]).not.toContain('p 0.913');
      expect(phrasing.length, Object.keys(GATE)[index]).toBeLessThan(140);
    }
  });

  it('names which field flatly disagreed', () => {
    expect(heldBecause(item({ gate: [GATE.hardDisagree] }))).toBe(
      'Email disagrees, and that blocks an automatic merge at any score.',
    );
  });

  it('says that a handle is too long to compare, not that it is the name', () => {
    const line =
      'handle_derived_from_name: the handle is too long to compare with the name, so the only ' +
      'agreeing anchor may restate the name; no independent signal agrees, so the pair needs a human';
    expect(heldBecause(item({ gate: [line] }))).toBe(
      'The handle is too long to compare with the name, so this may rest on one fact rather than two.',
    );
  });

  it('names the two handles a trailing number tells apart', () => {
    expect(heldBecause(item({ gate: [GATE.numberedSibling] }))).toBe(
      'Jsmith and jsmith2 differ only by a number on one source, which is how the second ' +
        'person to want a handle is named.',
    );
  });

  it('counts the reasons it is not showing', () => {
    const two = heldBecause(item({ gate: [GATE.clusterSize, GATE.noAnchor] }));
    expect(two).toContain('(1 more reason below)');
    const three = heldBecause(item({ gate: [GATE.clusterSize, GATE.noAnchor, GATE.csvSource] }));
    expect(three).toContain('(2 more reasons below)');
  });

  it('says nothing at all when nothing gated the pair', () => {
    // Ungated pairs need no explanation repeating the score pill, so an empty
    // line lets the detail pane omit it.
    expect(heldBecause(item({ score: 0.62 }))).toBe('');
  });

  it('keeps the matcher’s own line beside the clause, for the breakdown', () => {
    const [first] = gateReasons(item({ gate: [GATE.clusterSize] }));
    expect(first?.code).toBe('cluster_size');
    expect(first?.raw).toBe(GATE.clusterSize);
  });

  it('uses forcedReview when an older item carries no gate line', () => {
    const [first] = gateReasons(item({ forcedReview: ['cluster_size 7 > 5'] }));
    expect(first?.code).toBe('cluster_size');
    // No number to read out of "7 > 5" in the shape the clause expects, so it
    // says the honest general thing rather than inventing a count.
    expect(first?.clause).toContain('larger than the cap');
  });
});

describe('the verdict column', () => {
  const verdict = (signals: ReviewSignal[], names: string[], l?: string, r?: string) =>
    verdictFor(signals, names, [l, r]);

  it('follows the scorer’s variant rather than comparing the strings again', () => {
    // Every variant `nameSignal`, `handleSignal`, `companySignal` and
    // `locationSignal` can produce.
    expect(verdict([sig({ signal: 'name', variant: 'equal' })], ['name'], 'Priya', 'Priya')).toBe(
      'match',
    );
    expect(
      verdict([sig({ signal: 'name', variant: 'similar' })], ['name'], 'Priya R', 'Priya'),
    ).toBe('similar');
    // A single-token name is weak evidence and the scorer says so in the
    // variant; the row must not read "Match" over it.
    expect(
      verdict([sig({ signal: 'name', variant: 'single_token' })], ['name'], 'Priya', 'priya'),
    ).toBe('similar');
    expect(
      verdict(
        [sig({ signal: 'name', variant: 'both_multi_token', outcome: 'disagree', weight: -2 })],
        ['name'],
        'Priya Raghunathan',
        'Lars Nygaard',
      ),
    ).toBe('conflict');
    expect(
      verdict(
        [sig({ signal: 'location', variant: 'city' })],
        ['location'],
        'Bengaluru, IN',
        'Bangalore',
      ),
    ).toBe('similar');
    expect(
      verdict([sig({ signal: 'location', variant: 'country' })], ['location'], 'IN', 'India'),
    ).toBe('similar');
  });

  it('a rarity-scaled "equal" is still a match, however little it was worth', () => {
    // "John Smith" agreeing exactly is worth almost nothing and the scorer
    // scales the weight to say so — but the two strings *are* equal, and a row
    // that showed "Similar" would be arguing with the values printed beside it.
    expect(
      verdict(
        [sig({ signal: 'name', variant: 'equal', weight: 0.05 })],
        ['name'],
        'John Smith',
        'John Smith',
      ),
    ).toBe('match');
  });

  it('lets the handle signal decide the handle row, not whatever ranked highest', () => {
    // Signals arrive strongest first. The Handle row must use `handle` even
    // when `email_local_handle` outranks it.
    const signals = [
      sig({ signal: 'email_local_handle', variant: 'equal', weight: 3 }),
      sig({ signal: 'handle', variant: 'similar', weight: 1 }),
    ];
    expect(verdict(signals, ['handle', 'email_local_handle'], 'priya.r', 'priyar')).toBe('similar');
  });

  it('marks the handle row a conflict when only a trailing number separates them', () => {
    // The `handle` signal says equal (the stems match); the sibling signal is
    // the one about the number, and it is the one the row must follow.
    const rows = compareRows(
      item({
        a: { ...item({}).a, source: 'discourse', handle: 'jsmith' },
        b: { ...item({}).b, source: 'discourse', handle: 'jsmith2' },
        signals: [
          sig({ signal: 'handle', variant: 'equal', weight: 2.4 }),
          sig({ signal: 'numbered_handle_sibling', outcome: 'disagree', weight: -1 }),
        ],
      }),
    );
    expect(rows.find((r) => r.label === 'Handle')?.verdict).toBe('conflict');
  });

  it('says nothing when one side has nothing to compare', () => {
    expect(
      verdict([sig({ signal: 'email', variant: 'equal' })], ['email'], 'a@b.c', undefined),
    ).toBe('none');
  });
});

describe('percent', () => {
  it('never rounds a probability up to certainty', () => {
    // 0.994 is not 100%, and a reviewer who sees 100% on a pair the matcher
    // refused to link has been told something false about the matcher.
    expect(percent(0.994)).toBe('99%');
    expect(percent(0.9999)).toBe('99%');
    expect(percent(1)).toBe('100%');
    expect(percent(0.87)).toBe('87%');
    expect(percent(0.005)).toBe('1%');
    expect(percent(0)).toBe('0%');
  });
});

describe('the activity strip', () => {
  const at = (weeksAgo: number, source = 'slack') => ({
    source,
    occurredAt: new Date(
      Date.parse('2026-09-08T12:00:00Z') - weeksAgo * 7 * 86_400_000,
    ).toISOString(),
  });
  const now = new Date('2026-09-08T12:00:00Z');

  it('calls a source live only when something happened in the last four weeks', () => {
    // The artboard draws its two rows differently for this reason: Slack is
    // talking now, GitHub was busy in the spring. A row with 44 events, all of
    // them ten weeks old, is not a live account.
    const [row] = activityRows([at(10), at(11), at(12)], now);
    expect(row?.total).toBe(3);
    expect(row?.live).toBe(false);

    const [recent] = activityRows([at(0), at(9)], now);
    expect(recent?.live).toBe(true);
  });

  it('counts each source in the noun that source uses', () => {
    const rows = activityRows([at(1), at(1), at(2, 'github')], now);
    expect(rows.map((r) => r.summary)).toEqual(['2 messages', '1 contribution']);
  });

  it('drops anything outside the window rather than piling it into week zero', () => {
    expect(activityRows([at(50)], now)).toHaveLength(0);
  });
});

describe('the queue’s find box', () => {
  const pair = item({
    a: {
      identityId: 'id-a',
      label: 'slack:priya.r',
      source: 'slack',
      memberId: 'mem-a',
      memberSize: 1,
      emails: [],
      activity90d: 0,
      name: 'Priya Raghunathan',
      handle: 'priya.r',
    },
    b: {
      identityId: 'id-b',
      label: 'github:priyar',
      source: 'github',
      memberId: 'mem-b',
      memberSize: 1,
      emails: [],
      activity90d: 0,
      handle: 'priyar',
    },
    signals: [sig({ signal: 'handle', variant: 'equal', weight: 2.4 })],
  } as Partial<ReviewItem>);

  it('matches on either side, on the label, and on the reason line', () => {
    expect(matchesQuery(pair, '')).toBe(true);
    expect(matchesQuery(pair, 'priya')).toBe(true);
    expect(matchesQuery(pair, 'PRIYAR')).toBe(true);
    expect(matchesQuery(pair, 'github:')).toBe(true);
    expect(matchesQuery(pair, 'handle')).toBe(true);
    // Words, not a substring: "priya github" is one intention, not a phrase.
    expect(matchesQuery(pair, 'priya github')).toBe(true);
    expect(matchesQuery(pair, 'lars')).toBe(false);
  });
});

describe('the reason line under a queue row', () => {
  it('names the strongest three agreeing signals, in order', () => {
    const line = reasonLine(
      item({
        signals: [
          sig({ signal: 'handle', weight: 2.4 }),
          sig({ signal: 'name', weight: 1.6 }),
          sig({ signal: 'company', weight: 0.9 }),
          sig({ signal: 'location', weight: 0.2 }),
        ],
      }),
    );
    expect(line).toBe('same handle, name and company');
  });

  it('is built from agreeing signals only, never from one that argues against', () => {
    const line = reasonLine(
      item({
        signals: [
          sig({ signal: 'handle', weight: 2.4 }),
          sig({ signal: 'email', outcome: 'disagree', weight: -3 }),
        ],
      }),
    );
    expect(line).toBe('same handle, but email differs');
  });

  it('says what a numbered-handle sibling argues, not "numbered handle differs"', () => {
    // The handles agree on their stem; the number on the end is the doubt.
    // The scorer only exports this signal as a disagreement.
    const line = reasonLine(
      item({
        a: { ...item({}).a, source: 'discourse', handle: 'jsmith' },
        b: { ...item({}).b, source: 'discourse', handle: 'jsmith2' },
        signals: [
          sig({ signal: 'handle', variant: 'equal', weight: 2.4 }),
          sig({ signal: 'name', variant: 'equal', weight: 1.6 }),
          sig({ signal: 'numbered_handle_sibling', outcome: 'disagree', weight: -1 }),
        ],
      }),
    );
    expect(line).toBe('same handle and name, but the handles differ only by a number');
  });

  it('does not say "source differs" about two accounts on one source', () => {
    const line = reasonLine(
      item({
        a: { ...item({}).a, source: 'discourse' },
        b: { ...item({}).b, source: 'discourse' },
        signals: [
          sig({ signal: 'handle', weight: 2.4 }),
          sig({ signal: 'name', weight: 1.6 }),
          sig({ signal: 'same_source', outcome: 'disagree', weight: -1 }),
        ],
      }),
    );
    expect(line).toBe('same handle and name, but both are from the same kind of source');
  });

  it('does not claim "same" when nothing agrees', () => {
    expect(reasonLine(item({ signals: [] }))).toBe('weak evidence, nothing agrees strongly');
  });
});

describe('the two rows on the artboard that are not a list of nouns', () => {
  it('says how common a common name is, from the matcher’s own count', () => {
    // "same name" is a field name. "common name, 40 accounts share it" is the
    // reason the pair is only at 67% — and 40 is the matcher's rarity count,
    // parsed out of the evidence it wrote rather than worked out again here.
    expect(
      reasonLine(
        item({
          signals: [
            sig({
              signal: 'name',
              variant: 'equal',
              weight: 0.4,
              evidence: ['name "John Smith" = "John Smith"', 'rarity n=40 → ×0.11'],
            }),
          ],
        }),
      ),
    ).toBe('common name, 40 accounts share it');
  });

  it('leaves a rare name alone', () => {
    expect(
      reasonLine(
        item({
          signals: [
            sig({
              signal: 'name',
              variant: 'equal',
              weight: 2.2,
              evidence: ['name "Priya Raghunathan" = "Priya Raghunathan"', 'rarity n=1 → ×1.00'],
            }),
            sig({ signal: 'handle', weight: 1 }),
          ],
        }),
      ),
    ).toBe('same name and handle');
  });

  it('turns the join window into the gap it actually measured', () => {
    expect(
      reasonLine(
        item({
          signals: [
            sig({ signal: 'handle', weight: 1.8, evidence: ['handle stem abellodev on both'] }),
            sig({
              signal: 'joined',
              variant: 'joined<=30d',
              weight: 0.6,
              evidence: ['started within 4.0d'],
            }),
          ],
        }),
      ),
    ).toBe('same handle and joined 4 days apart');
  });

  it('says the same day rather than "0 days apart"', () => {
    expect(
      reasonLine(
        item({
          signals: [
            sig({ signal: 'handle', weight: 1.8 }),
            sig({ signal: 'joined', weight: 0.6, evidence: ['started within 0.3d'] }),
          ],
        }),
      ),
    ).toBe('same handle and joined the same day');
  });

  it('falls back to the noun when the evidence carries no number', () => {
    // An older item, or a scorer that reworded the line: the row still reads.
    expect(
      reasonLine(
        item({
          signals: [
            sig({ signal: 'handle', weight: 1.8 }),
            sig({ signal: 'joined', weight: 0.6, evidence: [] }),
          ],
        }),
      ),
    ).toBe('same handle and join date');
  });
});
