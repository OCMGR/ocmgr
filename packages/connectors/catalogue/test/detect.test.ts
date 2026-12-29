import { describe, expect, it } from 'vitest';
import { detectExactMapping, detectMapping, loadCatalogue, proposalFor } from '../src/index.js';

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
  it('never guesses a column of an activity file, where the cell could be message text', () => {
    const headers = ['contact_token', 'activity_timestamp', 'activity_type', 'activity_body'];
    const found = detect(headers);
    expect(found?.name).toBe('activities');
    expect(found?.columns.at(-1)).toMatchObject({ field: null, how: 'unmapped' });
  });

  it('still recognises an activity file whose timestamp header is misspelt', () => {
    const headers =
      'contact_token,full_name,first_activity_date,location,id,type,activity_timestmp,message_text';
    const found = detect(headers.split(','));
    expect(found?.name).toBe('activities');
    expect(found?.columns.at(-2)).toMatchObject({ field: 'activity_timestamp', how: 'fuzzy' });
    expect(found?.columns.at(-1)).toMatchObject({ field: null });
  });

  it.each([
    'contact_token,full_name,email,emails,profiles,activity_timestmp,activity_type,message_text',
    'contact_token,full_name,email,emails,profiles,timestamp,activity_type,service,message_text',
    'Email,Full Name,Company,Date,Activity ID,source,message_text',
    'contact_token,full_name,email,occurred_at,Activity URL,message_text',
    'id,username,trust_level,Date,activity_type,message_text',
    'contact_token,full_name,email,timestamp,id,activity_id,message_text',
    'contact_token,full_name,email,emails,profiles,timestamp,type,activity_type,message_text',
    'contact_token,full_name,email,emails,profiles,Date,url,activity_url,message_text',
  ])('never reads a timestamp and an activity header as people: %s', (line) => {
    const headers = line.split(',');
    const mappings = [...catalogue.byId.values()];
    expect(detectExactMapping(mappings, headers)?.stream.kind ?? 'activity').toBe('activity');
    expect(detect(headers)?.stream.kind ?? 'activity').toBe('activity');
  });

  it('still reads a contacts file with a custom Activity Type column', () => {
    for (const headers of [
      ['Email', 'First Name', 'Last Name', 'Activity Type', 'Activity ID'],
      ['contact_token', 'full_name', 'email', 'activity_type'],
      ['Email', 'Full Name', 'Company', 'Date'],
      ['Email', 'Full Name', 'Company', 'Activity Name', 'Activity Type'],
      ['Email', 'Full Name', 'Company', 'Activity Tier', 'Activity Type'],
      ['Email', 'Full Name', 'Company', 'Dates', 'Activity Type'],
      // `Activity Date` is a column of Common Room's upload template for contacts.
      ['Email', 'Full Name', 'Company', 'Activity Date', 'Activity Type'],
      [
        'contact_token',
        'full_name',
        'email',
        'first_activity_date',
        'last_activity_date',
        'activity_count',
        'Activity Type',
      ],
      ['Email', 'Full Name', 'Company', 'Last Activity Date', 'Created At', 'Activity Type'],
    ]) {
      expect(detectExactMapping(catalogue.byId.values(), headers)?.name).toBe('contacts');
      expect(detect(headers)?.name).toBe('contacts');
    }
  });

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
