/**
 * The filter language, as the browser understands it.
 *
 * Two of these three groups are testing a *duplication* rather than a
 * behaviour, and that is deliberate. `legacyToFilter` exists twice — here and
 * in `packages/engine/src/segment-filter.ts` — because the builder's "Edit as
 * filter" has to convert a pre-language definition by the same mapping the
 * engine compiles it by; if the two disagree, the button silently changes who
 * is in the segment. One example per legacy key is the cheapest thing that
 * would catch that.
 *
 * `describeFilter` is the sentence the list, the row summary and the preview
 * heading all read from, so every operator gets one, including the ones nobody
 * uses: an operator with no phrase falls through to its own snake-cased name,
 * which reads as a bug rather than as English.
 */
import { SEGMENT_FIELDS, SourceKind, safeParseSegmentFilter } from '@ocmgr/core';
import { describe, expect, it, vi } from 'vitest';
import { sourceName } from '../src/lib/language.js';
import {
  type BuilderNode,
  conditionFor,
  conditionsOf,
  defaultValueFor,
  describeDefinition,
  describeFilter,
  emptyGroup,
  exampleHint,
  FILTER_DEPTH_LIMIT,
  groupCost,
  legacyRows,
  legacyToFilter,
  nodeId,
  type SegmentCondition,
  type SegmentFieldDescriptor,
  type SegmentFilter,
  takesValue,
  toBuilderRoot,
  toFilter,
  wireDepth,
} from '../src/lib/segment-filter.js';

const text = [
  'is',
  'is_not',
  'contains',
  'not_contains',
  'starts_with',
  'is_empty',
  'is_not_empty',
];

const FIELDS: SegmentFieldDescriptor[] = [
  {
    id: 'contact.search',
    group: 'contact',
    label: 'Search',
    type: 'text',
    operators: ['contains'],
    description: '',
    example: { field: 'contact.search', op: 'contains', value: 'ada' },
  },
  {
    id: 'contact.company',
    group: 'contact',
    label: 'Company',
    type: 'text',
    operators: text,
    description: '',
    example: { field: 'contact.company', op: 'contains', value: 'acme' },
  },
  {
    id: 'contact.sources',
    group: 'contact',
    label: 'Sources',
    type: 'enum',
    operators: ['any_of', 'none_of'],
    values: ['github', 'slack'],
    description: '',
    example: { field: 'contact.sources', op: 'any_of', value: ['github'] },
  },
  {
    id: 'contact.tags',
    group: 'contact',
    label: 'Tags',
    type: 'list',
    operators: ['any_of', 'none_of', 'is_empty'],
    description: '',
    example: { field: 'contact.tags', op: 'any_of', value: ['champion'] },
  },
  {
    id: 'contact.identity_count',
    group: 'contact',
    label: 'Accounts',
    type: 'number',
    operators: ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'between'],
    description: '',
    example: { field: 'contact.identity_count', op: 'gte', value: 2 },
  },
  {
    id: 'contact.last_seen',
    group: 'contact',
    label: 'Last seen',
    type: 'date',
    operators: ['before', 'after', 'within_last', 'not_within_last', 'is_empty', 'is_not_empty'],
    description: '',
    example: { field: 'contact.last_seen', op: 'within_last', value: { days: 30 } },
  },
  {
    id: 'activity.count',
    group: 'activity',
    label: 'Activity count',
    type: 'number',
    operators: ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'between'],
    description: '',
    example: { field: 'activity.count', op: 'gte', value: 1 },
  },
  {
    id: 'contact.custom.Region',
    group: 'contact',
    label: 'Region',
    type: 'text',
    operators: text,
    description: '',
    example: { field: 'contact.custom.Region', op: 'is', value: 'EMEA' },
  },
];

const say = (
  field: string,
  op: SegmentCondition['op'],
  value?: SegmentCondition['value'],
  where?: SegmentCondition['where'],
) =>
  describeFilter(
    {
      field,
      op,
      ...(value === undefined ? {} : { value }),
      ...(where === undefined ? {} : { where }),
    },
    FIELDS,
  );

describe('describeFilter', () => {
  it('says the day the date box shows, west of UTC as well', () => {
    // The box writes UTC midnight and shows the ISO date. The sentence must
    // use the same date, or a timezone shift could show the previous day.
    const zone = process.env.TZ;
    process.env.TZ = 'America/New_York';
    try {
      expect(new Date('2026-01-01T00:00:00.000Z').getDate()).toBe(31);
      expect(say('contact.last_seen', 'after', '2026-01-01T00:00:00.000Z')).toBe(
        'last seen is on or after 1 Jan 2026',
      );
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });

  it('has a phrase for every operator in the language', () => {
    expect(say('contact.company', 'is', 'Acme')).toBe('company is Acme');
    expect(say('contact.company', 'is_not', 'Acme')).toBe('company is not Acme');
    expect(say('contact.company', 'contains', 'Acme')).toBe('company contains Acme');
    expect(say('contact.company', 'not_contains', 'Acme')).toBe('company does not contain Acme');
    expect(say('contact.company', 'starts_with', 'Ac')).toBe('company starts with Ac');
    expect(say('contact.company', 'is_empty')).toBe('company is empty');
    expect(say('contact.company', 'is_not_empty')).toBe('company is not empty');
    expect(say('contact.sources', 'any_of', ['github', 'slack'])).toBe(
      'sources is GitHub or Slack',
    );
    expect(say('contact.sources', 'none_of', ['github'])).toBe('sources is not GitHub');
    expect(say('contact.identity_count', 'eq', 2)).toBe('accounts is 2');
    expect(say('contact.identity_count', 'ne', 2)).toBe('accounts is not 2');
    expect(say('contact.identity_count', 'gt', 2)).toBe('accounts is more than 2');
    expect(say('contact.identity_count', 'gte', 2)).toBe('People with 2 or more linked accounts');
    expect(say('contact.identity_count', 'lt', 2)).toBe('accounts is less than 2');
    expect(say('contact.identity_count', 'lte', 2)).toBe('accounts is at most 2');
    expect(say('contact.identity_count', 'between', [2, 5])).toBe('accounts is between 2 and 5');
    expect(say('contact.last_seen', 'before', '2026-01-01T00:00:00.000Z')).toBe(
      'last seen is before 1 Jan 2026',
    );
    expect(say('contact.last_seen', 'after', '2026-01-01T00:00:00.000Z')).toBe(
      'last seen is on or after 1 Jan 2026',
    );
    expect(say('contact.last_seen', 'within_last', { days: 30 })).toBe(
      'last seen in the last 30 days',
    );
    expect(say('contact.last_seen', 'within_next', { days: 30 })).toBe(
      'last seen in the next 30 days',
    );
    expect(say('contact.last_seen', 'not_within_last', { days: 90 })).toBe(
      'last seen not in the last 90 days',
    );
  });

  it('keeps a custom field’s own capitals, and lowercases everything else', () => {
    // "Region is EMEA" — the workspace named the field, and lowercasing it
    // would make somebody's own word look like part of the sentence.
    expect(say('contact.custom.Region', 'is', 'EMEA')).toBe('Region is EMEA');
  });

  it('says an activity condition’s `where` beside it', () => {
    expect(
      say('activity.count', 'gte', 1, {
        source: 'github',
        types: ['pull_request'],
        within_last_days: 30,
      }),
    ).toBe('activity count is at least 1 (GitHub, pull_request, in the last 30 days)');
  });

  it('brackets a nested group and does not bracket the top one', () => {
    const sentence = describeFilter(
      {
        all: [
          { field: 'contact.company', op: 'contains', value: 'Acme' },
          {
            any: [
              { field: 'contact.sources', op: 'any_of', value: ['github'] },
              { field: 'contact.last_seen', op: 'within_last', value: { days: 30 } },
            ],
          },
        ],
      },
      FIELDS,
    );
    // "a and b or c" is two different filters; a summary that cannot tell them
    // apart is worse than no summary.
    expect(sentence).toBe(
      'company contains Acme and (sources is GitHub or last seen in the last 30 days)',
    );
  });

  it('does not bracket a group of one: `{all: [x]}` and `x` select the same people', () => {
    expect(
      describeFilter(
        { all: [{ all: [{ field: 'contact.company', op: 'is', value: 'Acme' }] }] },
        FIELDS,
      ),
    ).toBe('company is Acme');
  });

  it('says so when there is no filter at all, rather than implying everybody', () => {
    expect(describeFilter(null, FIELDS)).toBe('Added by hand');
    expect(describeDefinition({}, FIELDS)).toBe('Added by hand');
  });

  it('names a field the server did not offer rather than dropping the condition', () => {
    expect(say('contact.compnay', 'contains', 'Acme')).toBe('contact.compnay contains Acme');
  });

  it('says a `not` out loud, wrapping whatever it holds', () => {
    expect(
      describeFilter({ not: { field: 'contact.company', op: 'is', value: 'Acme' } }, FIELDS),
    ).toBe('not company is Acme');
    // The builder's own spelling of "none of these", read back.
    expect(
      describeFilter(
        {
          not: {
            any: [
              { field: 'contact.sources', op: 'any_of', value: ['github'] },
              { field: 'contact.company', op: 'is', value: 'Acme' },
            ],
          },
        },
        FIELDS,
      ),
    ).toBe('not (sources is GitHub or company is Acme)');
  });

  it('reads the language and the legacy keys as one sentence when a definition has both', () => {
    // A definition carrying both means both — they are `all`-ed together — so
    // the summary has to say both or it is describing a different segment.
    expect(
      describeDefinition(
        { filter: { field: 'contact.company', op: 'is', value: 'Acme' }, source: 'github' },
        FIELDS,
      ),
    ).toBe('company is Acme and sources is GitHub');
  });
});

describe('legacyToFilter', () => {
  it('maps each legacy key exactly as the engine does', () => {
    expect(legacyToFilter({ source: 'github' })).toEqual({
      field: 'contact.sources',
      op: 'any_of',
      value: ['github'],
    });
    expect(legacyToFilter({ company: 'Acme' })).toEqual({
      field: 'contact.company',
      op: 'contains',
      value: 'Acme',
    });
    expect(legacyToFilter({ seen_since: '2026-01-01T00:00:00.000Z' })).toEqual({
      field: 'contact.last_seen',
      op: 'after',
      value: '2026-01-01T00:00:00.000Z',
    });
    expect(legacyToFilter({ tags: ['champion', 'speaker'] })).toEqual({
      field: 'contact.tags',
      op: 'any_of',
      value: ['champion', 'speaker'],
    });
    expect(legacyToFilter({ query: 'ada' })).toEqual({
      field: 'contact.search',
      op: 'contains',
      value: 'ada',
    });
  });

  it('accepts the engine’s camel case as well as the wire’s snake case', () => {
    // `/v1` sends `seen_since`; the engine's own type says `activeSince`.
    // Reading one and not the other would silently drop half the fleet's
    // filters.
    expect(legacyToFilter({ activeSince: '2026-01-01T00:00:00.000Z' })).toEqual(
      legacyToFilter({ seen_since: '2026-01-01T00:00:00.000Z' }),
    );
  });

  it('is null for a definition with none of them, and `all` for several', () => {
    expect(legacyToFilter({})).toBeNull();
    expect(legacyToFilter({ query: '   ' })).toBeNull();
    expect(legacyToFilter({ tags: [] })).toBeNull();
    const both = legacyToFilter({ source: 'github', company: 'Acme' });
    expect(both).toEqual({
      all: [
        { field: 'contact.sources', op: 'any_of', value: ['github'] },
        { field: 'contact.company', op: 'contains', value: 'Acme' },
      ],
    });
  });
});

describe('the builder’s shape', () => {
  it('round-trips a tree without rewriting it', () => {
    const filter: SegmentFilter = {
      all: [
        { field: 'contact.company', op: 'contains', value: 'Acme' },
        { any: [{ field: 'contact.sources', op: 'any_of', value: ['github'] }] },
      ],
    };
    expect(toFilter(toBuilderRoot(filter))).toEqual(filter);
  });

  it('reads `{not: {any: […]}}` back as one "none" group', () => {
    const filter: SegmentFilter = {
      not: { any: [{ field: 'contact.is_team', op: 'is', value: true }] },
    };
    const root = toBuilderRoot(filter);
    expect(root.kind === 'group' && root.match).toBe('none');
    expect(toFilter(root)).toEqual(filter);
  });

  it('drops an empty group rather than narrowing anything with it', () => {
    const root = toBuilderRoot(null);
    expect(toFilter(root)).toBeNull();
  });

  it('counts every condition in the tree, for the fifty-condition cap', () => {
    expect(
      conditionsOf({
        all: [
          { field: 'contact.company', op: 'is', value: 'a' },
          { not: { any: [{ field: 'contact.name', op: 'is', value: 'b' }] } },
        ],
      }),
    ).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// Every field, every operator, against the real language
// ---------------------------------------------------------------------------

/**
 * The builder's shape, checked against the vocabulary it will actually be
 * handed and the parser that will actually judge it.
 *
 * The tests above use a hand-written `FIELDS` table, which is right for
 * `describeFilter` — a phrase per operator — and not enough for the round trip:
 * `conditionFor` and `defaultValueFor` decide what a row *starts as* when a
 * field is picked and when an operator is changed under it, and a wrong default
 * there is a filter the server refuses at a moment when the person has done
 * nothing but choose from a menu. Six fields cannot show that; thirty-one can,
 * and only if the judge is `safeParseSegmentFilter` rather than a second
 * opinion written here.
 */
describe('every field and operator the server offers', () => {
  const descriptors: SegmentFieldDescriptor[] = SEGMENT_FIELDS.filter(
    (f) => !f.id.endsWith('.<field>'),
  ).map((f) => ({
    id: f.id,
    group: f.group,
    label: f.label,
    type: f.type,
    operators: [...f.operators],
    ...(f.values !== undefined ? { values: [...f.values] } : {}),
    description: f.description,
    example: f.example as SegmentCondition,
  }));

  const pairs = descriptors.flatMap((field) =>
    field.operators.map(
      (op) => [`${field.id} ${op}`, field, op as SegmentCondition['op']] as const,
    ),
  );

  it('offers more than the hand-written table above', () => {
    expect(descriptors.length).toBeGreaterThan(20);
    expect(pairs.length).toBeGreaterThan(80);
  });

  // Tags and segments name this workspace's own data and start empty, asking
  // for a value; every other field starts valid.
  const references = ['contact.tags', 'contact.segments', 'organisation.tags'];
  it.each(references)('a freshly picked %s starts with no value to choose', (id) => {
    const field = descriptors.find((f) => f.id === id);
    if (!field) throw new Error(`${id} missing`);
    expect(conditionFor(field).value).toEqual([]);
  });

  it.each(descriptors.filter((f) => !references.includes(f.id)).map((f) => [f.id, f] as const))(
    'a freshly picked %s is accepted, or waits for words only the person can type',
    (_id, field) => {
      const condition = conditionFor(field);
      const filter = toFilter({ kind: 'condition', id: 'x', condition });
      expect(filter).not.toBeNull();
      const parsed = safeParseSegmentFilter(filter);
      if (parsed.ok) return;
      // Free text starts empty ("e.g. acme" is the placeholder), so the row
      // remains unfinished until typed — never a made-up value.
      expect(
        condition.value === '' || (Array.isArray(condition.value) && condition.value.length === 0),
        `${field.id}: ${JSON.stringify(parsed.problems)}`,
      ).toBe(true);
    },
  );

  // Activity examples must not assume a workspace has GitHub or use
  // `pull_request`, which is not GitHub's stored activity type.
  it('starts a new Activity count on any source and any type', () => {
    const field = descriptors.find((f) => f.id === 'activity.count');
    if (!field) throw new Error('activity.count missing');
    expect(conditionFor(field)).toEqual({
      field: 'activity.count',
      op: 'gte',
      value: 1,
      where: { within_last_days: 30 },
    });
  });

  it('never starts a row with the example’s words as its value (F-members-7)', () => {
    const company = descriptors.find((f) => f.id === 'contact.company');
    if (company === undefined) throw new Error('contact.company is missing');
    expect(conditionFor(company)).toEqual({ field: 'contact.company', op: 'contains', value: '' });
    expect(exampleHint(company)).toBe('e.g. acme');
  });

  /**
   * Is this default the control saying "you have not typed it yet"?
   *
   * `defaultValueFor` is what the value box resets to when the operator changes
   * under a row, and there are exactly two shapes it cannot guess because there
   * is nothing to guess from: a free-text operator, whose box starts empty, and
   * a multi-value operator on a field with no enumerated values, whose chip
   * list starts empty. The language refuses both — a blank is not a value — and
   * that is right: the row is mid-edit. Everything else must parse, because
   * everything else is a row somebody never has to touch again.
   */
  const unfinished = (field: SegmentFieldDescriptor, value: unknown): boolean =>
    (field.type === 'text' && value === '') || (Array.isArray(value) && value.length === 0);

  it.each(['before', 'after'])('starts %s at the UTC midnight shown by the date input', (op) => {
    const field = descriptors.find((f) => f.id === 'contact.last_seen');
    if (!field) throw new Error('Missing last seen');
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-06-02T03:45:12Z'));
      expect(defaultValueFor(field, op)).toBe('2026-06-02T00:00:00.000Z');
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(pairs)('%s round-trips through the builder', (_name, field, op) => {
    const value = defaultValueFor(field, op);
    const condition: SegmentCondition = {
      field: field.id,
      op,
      ...(takesValue(op) && value !== undefined ? { value } : {}),
      ...(field.example.where !== undefined ? { where: field.example.where } : {}),
    };
    // The shape survives the trip out and back: a builder that rewrote its own
    // output would rewrite every segment somebody opened.
    const root = toBuilderRoot({ all: [condition] });
    expect(toFilter(root)).toEqual({ all: [condition] });

    const parsed = safeParseSegmentFilter(condition);
    if (parsed.ok) return;
    // Anything the parser refuses must be one of the two "you have not typed it
    // yet" shapes, and must be refused for the value rather than for the field
    // or the operator — those the builder chose, and it must not choose wrong.
    expect(unfinished(field, value), `${field.id} ${op}: ${JSON.stringify(parsed.problems)}`).toBe(
      true,
    );
    for (const problem of parsed.problems) expect(problem.path).toBe('value');
  });

  it('says a phrase rather than the operator’s own name, for every pair', () => {
    for (const [name, field, op] of pairs) {
      const value = defaultValueFor(field, op);
      const said = describeFilter(
        {
          field: field.id,
          op,
          ...(takesValue(op) && value !== undefined ? { value } : {}),
        },
        descriptors,
      );
      // `describeCondition`'s fallthrough is `${label} ${op} ${value}`, which
      // puts a snake-cased identifier in the middle of an English sentence.
      // Every operator in the language that is not already a word has one, so
      // a snake-cased *operator* reaching the sentence means a new one arrived
      // without a phrase. (An enum value may legitimately carry an underscore:
      // "organisation kind is email_domain" is the value's own spelling.)
      if (op.includes('_')) expect(said, name).not.toContain(op);
      expect(said, name).not.toBe('');
    }
  });
});

// ---------------------------------------------------------------------------
// How deep the builder may go
// ---------------------------------------------------------------------------

/**
 * `wireDepth` is what stops the builder offering a filter the server refuses.
 *
 * It has to agree with `parseSegmentFilter`'s own counting exactly, so each
 * case below is checked against the parser as well as against the number: a
 * model that were merely *close* would either refuse a legal filter or offer an
 * illegal one, and both are worse than no model.
 */
describe('wireDepth', () => {
  const cond: SegmentCondition = { field: 'contact.company', op: 'is', value: 'Acme' };
  const group = (match: 'all' | 'any' | 'none', children: BuilderNode[]): BuilderNode => ({
    kind: 'group',
    id: nodeId(),
    match,
    children,
  });
  const condNode = (): BuilderNode => ({ kind: 'condition', id: nodeId(), condition: cond });

  it.each([
    ['a condition on its own', condNode(), 1],
    ['all → condition', group('all', [condNode()]), 2],
    // "Match none" is `{not: {any: […]}}`: one switch, two nodes.
    ['none → condition', group('none', [condNode()]), 3],
    ['all → any → condition', group('all', [group('any', [condNode()])]), 3],
    ['all → none → condition', group('all', [group('none', [condNode()])]), 4],
    ['none → any → condition', group('none', [group('any', [condNode()])]), 4],
    ['none → none → condition', group('none', [group('none', [condNode()])]), 5],
  ])('%s is %i levels', (_name, node, expected) => {
    expect(wireDepth(node)).toBe(expected);
    const filter = toFilter(node);
    const parsed = safeParseSegmentFilter(filter);
    // …and the language agrees about which of them it will take.
    expect(parsed.ok, JSON.stringify(filter)).toBe(expected <= FILTER_DEPTH_LIMIT);
  });

  it('charges `none` two levels and everything else one', () => {
    expect(groupCost(emptyGroup('none'))).toBe(2);
    expect(groupCost(emptyGroup('all'))).toBe(1);
    expect(groupCost(emptyGroup('any'))).toBe(1);
  });
});

it('describes stable references with labels without changing the saved tree', () => {
  const tree = { field: 'contact.tags', op: 'any_of' as const, value: ['tag-id'] };
  expect(describeFilter(tree, [], 0, { 'tag-id': 'Champion' })).toContain('Champion');
  expect(tree.value).toEqual(['tag-id']);
  const legacy = { tags: ['tag-id'] };
  expect(legacyRows(legacy, { 'tag-id': 'Champion' })[0]?.value).toBe('Champion');
  expect(legacy.tags).toEqual(['tag-id']);
});

it('round-trips a depth-four not/all tree without adding a level', () => {
  const filter: SegmentFilter = {
    all: [{ not: { all: [{ field: 'contact.company', op: 'is', value: 'Acme' }] } }],
  };
  const rebuilt = toFilter(toBuilderRoot(filter));
  expect(safeParseSegmentFilter(rebuilt).ok).toBe(true);
  expect(rebuilt).toEqual(filter);
});

it('labels a legacy source without changing its stored value', () => {
  const definition = { source: 'github' } as const;
  expect(legacyRows(definition)).toEqual([{ key: 'source', label: 'Source', value: 'GitHub' }]);
  expect(definition.source).toBe('github');
});

it.each(SourceKind.options)('names the %s source as the rest of the app does', (source) => {
  // Core holds its own list, because the server writes these sentences too.
  expect(describeFilter({ field: 'contact.sources', op: 'any_of', value: [source] }, FIELDS)).toBe(
    `sources is ${sourceName(source)}`,
  );
});
