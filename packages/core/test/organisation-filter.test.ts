/**
 * The organisation filter language.
 *
 * The claim worth checking is not that the parser works — it is that the two
 * filter languages **share no field vocabulary**. A compiler that could name
 * both would eventually be asked to evaluate `contact.tags` against
 * `organisations`, and the honest answer to that is a refusal naming the path.
 */
import { describe, expect, it } from 'vitest';
import {
  MAX_FILTER_DEPTH,
  ORGANISATION_FIELDS,
  organisationFieldById,
  parseOrganisationFilter,
  SEGMENT_FIELDS,
  safeParseOrganisationFilter,
  segmentFieldById,
} from '../src/index.js';

describe('the organisation filter vocabulary', () => {
  it('keeps the organisation vocabulary independent of member fields', () => {
    expect(ORGANISATION_FIELDS.map((f) => f.id)).toEqual([
      'organisation.search',
      'organisation.corporate',
      'organisation.key',
      'organisation.members',
      'organisation.activity_90d',
      'organisation.kind',
      'organisation.domain',
      'organisation.tags',
      'organisation.first_seen',
      'organisation.last_seen',
    ]);
    /*
     * The separation is between the two *lists*, and it is checked in the one
     * direction where a mistake would be silent.
     *
     * The segment language has an `organisation.*` group of its own, and it
     * asks a different question: it narrows *people* by their employer, where
     * these select the employer. Five ids are spelt the same in both because
     * the attribute is the same attribute — `organisation.domain` — and that is
     * precisely why neither resolver may see the other's list. What must never
     * resolve here is a field whose subject is a person, and the member
     * language's own spelling of the headcount is the sharpest case: it is
     * `organisation.member_count` there and `organisation.members` here, and a
     * filter written for one must not half-work in the other.
     */
    expect(segmentFieldById('organisation.member_count')).toBeDefined();
    expect(organisationFieldById('organisation.member_count')).toBeUndefined();
    expect(organisationFieldById('organisation.members')).toBeDefined();
    expect(segmentFieldById('organisation.members')).toBeUndefined();
    for (const field of SEGMENT_FIELDS) {
      if (field.group === 'organisation') continue;
      expect(organisationFieldById(field.id), `${field.id} resolves here`).toBeUndefined();
    }
    // And the shared spellings mean what this language says they mean: the
    // `activity_90d` here is the company's, and the segment language has no
    // such field at all.
    expect(segmentFieldById('organisation.activity_90d')).toBeUndefined();
  });

  it('accepts the filter an organisation sink exists for', () => {
    const filter = parseOrganisationFilter({
      all: [
        { field: 'organisation.members', op: 'gte', value: 3 },
        { field: 'organisation.kind', op: 'any_of', value: ['email_domain'] },
      ],
    });
    expect(filter).toMatchObject({ all: expect.any(Array) });
    // Every field's own example parses, which is what makes the vocabulary
    // usable as data by an agent that has never read this file.
    for (const field of ORGANISATION_FIELDS) {
      expect(() => parseOrganisationFilter(field.example), field.id).not.toThrow();
    }
  });

  it('refuses a member field, and says which language it belongs to', () => {
    const result = safeParseOrganisationFilter({
      any: [{ field: 'contact.tags', op: 'any_of', value: ['champion'] }],
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]?.path).toBe('any[0].field');
    expect(result.problems[0]?.message).toMatch(/member\* filter language/);
  });

  it('refuses an operator a field does not take, and names the ones it does', () => {
    const result = safeParseOrganisationFilter({
      field: 'organisation.members',
      op: 'contains',
      value: 'three',
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems[0]?.path).toBe('op');
    expect(result.problems[0]?.message).toMatch(/it takes eq, ne, gt, gte, lt, lte, between/);
  });

  it('refuses a value of the wrong shape, and an enum value that is not one', () => {
    for (const [filter, path] of [
      [{ field: 'organisation.members', op: 'gte', value: 'three' }, 'value'],
      [{ field: 'organisation.kind', op: 'any_of', value: ['payroll'] }, 'value'],
      [{ field: 'organisation.first_seen', op: 'within_last', value: 30 }, 'value'],
    ] as const) {
      const result = safeParseOrganisationFilter(filter);
      expect(result.ok, JSON.stringify(filter)).toBe(false);
      if (!result.ok) expect(result.problems[0]?.path).toBe(path);
    }
  });

  it('keeps ADR 0025’s depth limit, because it is the same statement', () => {
    let node: unknown = { field: 'organisation.members', op: 'gte', value: 1 };
    for (let n = 0; n < MAX_FILTER_DEPTH; n += 1) node = { not: node };
    const result = safeParseOrganisationFilter(node);
    expect(result.ok).toBe(false);
  });

  it('refuses a group with more than its one key, and a condition key nobody meant', () => {
    expect(
      safeParseOrganisationFilter({
        all: [{ field: 'organisation.members', op: 'gte', value: 1 }],
        any: [],
      }).ok,
    ).toBe(false);
    const typo = safeParseOrganisationFilter({
      field: 'organisation.members',
      op: 'gte',
      vlaue: 1,
    });
    expect(typo.ok).toBe(false);
    if (!typo.ok) expect(typo.problems[0]?.message).toMatch(/not a condition key/);
  });
});
