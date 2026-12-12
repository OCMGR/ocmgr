/**
 * The CSV export must never hand a spreadsheet a formula.
 *
 * A display name is whatever a source said it was, and `=`, `+`, `-`, `@`, a
 * tab or a carriage return at the start of a cell is how Excel and Sheets are
 * told to evaluate it. The export is a download, so the bytes go straight
 * into the program that would run it.
 */
import { describe, expect, it } from 'vitest';
import { activityToCsv } from '../src/activity-export.js';
import { csvCell, membersToCsv } from '../src/csv.js';

describe('csvCell', () => {
  it('neutralises a leading formula character in text', () => {
    expect(csvCell('=HYPERLINK("https://x","go")')).toBe('"\'=HYPERLINK(""https://x"",""go"")"');
    expect(csvCell('+1 (555) 0100')).toBe('"\'+1 (555) 0100"');
    expect(csvCell('-Ada')).toBe('"\'-Ada"');
    expect(csvCell('@ada')).toBe('"\'@ada"');
    expect(csvCell('\tada')).toBe('"\'\tada"');
    expect(csvCell('\rada')).toBe('"\'\rada"');
    expect(csvCell('\nada')).toBe('"\'\nada"');
  });

  it('leaves ordinary text, numbers and empties alone', () => {
    expect(csvCell('Ada Lovelace')).toBe('Ada Lovelace');
    expect(csvCell('ada@example.com')).toBe('ada@example.com');
    expect(csvCell(-3)).toBe('-3');
    expect(csvCell(0)).toBe('0');
    expect(csvCell(true)).toBe('true');
    expect(csvCell(null)).toBe('');
    expect(csvCell(undefined)).toBe('');
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('a;b')).toBe('"a;b"');
  });

  it('neutralises every element of a semicolon-joined list', () => {
    expect(csvCell(['=cmd', 'github:1'])).toBe('"\'=cmd;github:1"');
    expect(csvCell(['github:1', '=cmd'])).toBe('"github:1;\'=cmd"');
  });

  it('reaches the members export through the name column', () => {
    const csv = membersToCsv([
      {
        memberId: 'm-1',
        attrs: { name: '=1+1', handle: 'ada', email: undefined },
        identities: [{ source: 'github', externalId: '1' }],
      } as unknown as Parameters<typeof membersToCsv>[0][number],
    ]);
    const [, row] = csv.split('\n');
    expect(row).toContain('"\'=1+1"');
    expect(row).not.toMatch(/,=1\+1,/);
  });
});

it('retains activity tags in CSV, with spreadsheet formula protection', () => {
  const csv = activityToCsv([
    { tags: ['=formula', 'question'], actorTags: ['speaker'] } as unknown as Parameters<
      typeof activityToCsv
    >[0][number],
  ]);
  const [header, row] = csv.split('\n');
  expect(header?.split(',')).toContain('tags');
  expect(row).toContain('question');
  expect(row).toContain("'=formula;question");
});
