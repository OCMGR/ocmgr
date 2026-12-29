import { describe, expect, it } from 'vitest';
import { detectMapping, loadCatalogue, proposalFor } from '../src/index.js';

const catalogue = loadCatalogue();
const detect = (headers: string[]) => detectMapping(catalogue.byId.values(), headers);

describe('column proposals', () => {
  it.each([
    ['Email', 'primary_email'],
    ['primary_email', 'Email'],
    ['Email Address', 'primaryEmail'],
  ])('prefers the primary email alias with %s before %s', (first, second) => {
    const found = detect([first, second, 'full_name', 'segment_names']);
    expect(found?.mapping.id).toBe('commonroom-export');
    expect(found?.columns.find((c) => c.field === 'primary_email')?.header).toMatch(/^primary/);
    expect(found?.columns.find((c) => c.header.startsWith('Email'))?.field).toBeNull();
  });

  it.each([
    ['MAIL', 'FULL-NAME', 'Employer'],
    ['Employer', 'mail', 'Full Name'],
    ['e-mail', 'Name', 'Company'],
  ])('normalises and proposes synonyms for %j', (...headers) => {
    const proposal = detect(headers);
    expect(proposal?.mapping.id).toBe('commonroom-upload');
    expect(proposal?.confidence).toBeGreaterThanOrEqual(0.9);
    expect(proposal?.columns.every((c) => c.field !== null)).toBe(true);
  });
  it('uses a thresholded trigram fallback and keeps extra columns visible', () => {
    const found = detect(['Email', 'Full Nme', 'Company', 'Unrelated metadata']);
    expect(found?.columns[1]).toMatchObject({ field: 'full_name', how: 'fuzzy' });
    expect(found?.columns[3]).toMatchObject({ field: null, how: 'unmapped' });
  });
  it('refuses a missing key and a proposal below the confidence floor', () => {
    expect(detect(['Full Name', 'Job Title'])).toBeNull();
    expect(detect(['Email', 'unknown 1', 'unknown 2', 'unknown 3'])).toBeNull();
    const refused = proposalFor(catalogue.byId.values(), ['Full Name', 'Job Title']);
    expect(refused.mapping).toBeNull();
    expect(refused.columns.map((c) => c.header)).toEqual(['Full Name', 'Job Title']);
  });
  it('keeps Common Room exclusions even with a synonym email header', () => {
    const found = detect(['contact_token', 'mail', 'full_name', 'segment_names']);
    expect(found?.mapping.id).toBe('commonroom-export');
    expect(found?.columns[0]?.how).toBe('exact');
  });
});

describe('a guess withheld is better than a guess that is wrong', () => {
  it('leaves a header that narrows an alias unmapped rather than guessing', () => {
    // `Company Size` scores 0.76 against `Company Name` — higher than the
    // misspelling `Full Nme` scores against `Full Name` — so a threshold alone
    // cannot tell a different column from a badly typed one.
    const found = detect(['Email', 'Full Name', 'Company Size']);
    expect(found?.columns[2]).toMatchObject({ field: null, how: 'unmapped' });
    expect(detect(['Email', 'Full Name', 'Company', 'Location Name'])?.columns[3]).toMatchObject({
      field: null,
    });
    // The misspellings the feature exists for still map.
    expect(detect(['Email', 'Full Nme', 'Company'])?.columns[1]).toMatchObject({
      field: 'full_name',
      how: 'fuzzy',
    });
    expect(detect(['Email', 'Full Names', 'Company'])?.columns[1]).toMatchObject({
      field: 'full_name',
    });
  });
  it('never proposes two headers for one column, so acceptance cannot be refused', () => {
    const found = detect(['Email', 'Full Name', 'Company', 'Emails']);
    expect(found?.columns[0]).toMatchObject({ field: 'email', how: 'exact' });
    expect(found?.columns[3]).toMatchObject({ field: null, how: 'unmapped' });
    const fields = (found?.columns ?? []).flatMap((c) => (c.field === null ? [] : [c.field]));
    expect(new Set(fields).size).toBe(fields.length);
    // The weaker evidence only loses when something stronger claimed the field.
    expect(detect(['Emails', 'Full Name', 'Company'])?.columns[0]).toMatchObject({
      field: 'email',
      how: 'fuzzy',
    });
  });
});
