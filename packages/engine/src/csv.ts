import type { ExportedMember } from './stats.js';

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------

/**
 * The export's CSV columns. The same renderer serves `ocmgr export --format
 * csv` and the `export_members` MCP tool, so a spreadsheet an agent produced and
 * one a human produced are the same file.
 */
export const CSV_COLUMNS = [
  'member_id',
  'name',
  'handle',
  'email',
  'company',
  'title',
  'location_city',
  'identity_count',
  'identities',
] as const;

export function membersToCsv(members: readonly ExportedMember[]): string {
  const lines = [CSV_COLUMNS.join(',')];
  for (const m of members) {
    const row: Record<(typeof CSV_COLUMNS)[number], unknown> = {
      member_id: m.memberId,
      name: m.attrs.name,
      handle: m.attrs.handle,
      email: m.attrs.email,
      company: m.attrs.company,
      title: m.attrs.title,
      location_city: m.attrs.location_city,
      identity_count: m.identities.length,
      identities: m.identities.map((i) => `${i.source}:${i.externalId}`),
    };
    lines.push(CSV_COLUMNS.map((c) => csvCell(row[c])).join(','));
  }
  return `${lines.join('\n')}\n`;
}
/**
 * One CSV cell, quoted when it has to be, and never a formula.
 *
 * A spreadsheet treats a cell that starts with `=`, `+`, `-`, `@`, a tab, line feed or
 * carriage return as a formula, and a member is free to call themselves
 * `=HYPERLINK("https://…","click")` on any source we read. An export that
 * lands in Excel or Sheets as a download (the web's export link, or
 * `ocmgr export --out`) would run it. So a *string* that begins with one of
 * those characters is prefixed with a single quote and quoted, which is the
 * mitigation OWASP recommends and every spreadsheet reads back as text (the
 * quote is visible in the cell; that is the price of not executing it).
 * Numbers are not strings and keep their sign: `-3` in a count column is a
 * count, and only text somebody typed can be a formula.
 */
export function csvCell(v: unknown): string {
  if (typeof v === 'number' || typeof v === 'bigint' || typeof v === 'boolean') return String(v);
  const neutralise = (value: string) => (/^[=+\-@\t\r\n]/.test(value) ? `'${value}` : value);
  const s = Array.isArray(v) ? v.join(';') : v === undefined || v === null ? '' : String(v);
  const text = Array.isArray(v)
    ? v.map((value) => neutralise(value == null ? '' : String(value))).join(';')
    : neutralise(s);
  return text !== s || /[",;\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}
