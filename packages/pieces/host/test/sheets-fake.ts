/**
 * A spreadsheet for the Google Sheets sink's tests: a grid per tab, answering
 * the Sheets v4 values requests the host composes through the piece's
 * `custom_api_call`, and asserting on the way that every write is RAW.
 */
import type { PieceInvocation } from '@ocmgr/pieces-runner';
import { expect } from 'vitest';

export const SPREADSHEET = '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';

/** A1 like `'tab'!B3` or `'tab'!A2:A20001` → tab, column, row. */
function parse(a1: string) {
  const m = /^'((?:[^']|'')+)'!([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/.exec(a1);
  if (!m) throw new Error(`bad range ${a1}`);
  const col = (letters: string) =>
    [...letters].reduce((n, c) => n * 26 + (c.charCodeAt(0) - 64), 0) - 1;
  return {
    tab: (m[1] as string).replace(/''/g, "'"),
    c0: col(m[2] as string),
    r0: Number(m[3]) - 1,
    c1: m[4] ? col(m[4]) : col(m[2] as string),
    r1: m[5] ? Number(m[5]) - 1 : Number(m[3]) - 1,
  };
}

export function fakeSheets(
  initial: Record<string, unknown[][]> = { ocmgr_members: [] },
  options: {
    /** A spreadsheet the grant cannot reach: every request on it is a 404. */
    unreachable?: boolean;
  } = {},
) {
  const tabs: Record<string, unknown[][]> = structuredClone(initial);
  /** The spreadsheets `POST /v4/spreadsheets` created, by title. */
  const created: { title: string; tabs: string[] }[] = [];
  const asked: { method: string; url: string; query: Record<string, unknown>; body: unknown }[] =
    [];
  const set = (tab: string, r: number, c: number, v: unknown) => {
    const grid = tabs[tab] as unknown[][];
    while (grid.length <= r) grid.push([]);
    const row = grid[r] as unknown[];
    while (row.length <= c) row.push('');
    row[c] = v;
  };
  const invoke = async (_m: unknown, invocation: PieceInvocation) => {
    const p = invocation.propsValue as Record<string, unknown>;
    const url = (p.url as { url: string }).url;
    const query = (p.queryParams ?? {}) as Record<string, unknown>;
    const body = (p.body as { data?: unknown } | undefined)?.data;
    asked.push({ method: String(p.method), url, query, body });
    expect(invocation.name).toBe('custom_api_call');
    if (url === 'https://sheets.googleapis.com/v4/spreadsheets') {
      expect(p.method).toBe('POST');
      const b = body as {
        properties: { title: string };
        sheets: { properties: { title: string } }[];
      };
      const names = b.sheets.map((sheet) => sheet.properties.title);
      created.push({ title: b.properties.title, tabs: names });
      for (const name of names) tabs[name] ??= [];
      return {
        ok: true as const,
        result: {
          status: 200,
          headers: {},
          body: {
            spreadsheetId: SPREADSHEET,
            spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${SPREADSHEET}/edit`,
          },
        },
        store: {},
      };
    }
    const snapshot = url === `/${SPREADSHEET}:getByDataFilter`;
    expect(snapshot || url === `/${SPREADSHEET}` || url.startsWith(`/${SPREADSHEET}/`)).toBe(true);
    if (options.unreachable) return { ok: false as const, error: 'http' as const, httpStatus: 404 };
    const rest = url.slice(SPREADSHEET.length + 2);
    const ok = (b: unknown) => ({
      ok: true as const,
      result: { status: 200, headers: {}, body: b },
      store: {},
    });
    const properties = (title: string, grid: unknown[][], sheetId: number) => ({
      title,
      sheetId,
      gridProperties: { rowCount: Math.max(1000, grid.length) },
    });
    if (url === `/${SPREADSHEET}`)
      return ok({
        sheets: Object.entries(tabs).map(([title, grid], sheetId) => ({
          properties: properties(title, grid, sheetId),
        })),
      });
    if (snapshot) {
      expect(p.method).toBe('POST');
      expect(query.fields).toContain('userEnteredValue');
      const { dataFilters } = body as {
        dataFilters: {
          gridRange: {
            sheetId: number;
            startColumnIndex: number;
            endColumnIndex: number;
            endRowIndex: number;
          };
        }[];
      };
      const sheetId = dataFilters[0]?.gridRange.sheetId ?? -1;
      const entry = Object.entries(tabs)[sheetId];
      if (!entry) throw new Error('unknown sheet');
      const [title, grid] = entry;
      const data = dataFilters.map(({ gridRange: r }) => {
        expect(r.sheetId).toBe(sheetId);
        const rowData = grid.slice(0, r.endRowIndex).map((row) => ({
          values: row.slice(r.startColumnIndex, r.endColumnIndex).map((value) =>
            value === undefined || value === ''
              ? {}
              : {
                  userEnteredValue:
                    typeof value === 'string' ? { stringValue: value } : { numberValue: value },
                },
          ),
        }));
        return { ...(r.startColumnIndex ? { startColumn: r.startColumnIndex } : {}), rowData };
      });
      return ok({ sheets: [{ properties: properties(title, grid, sheetId), data }] });
    }
    if (rest === 'values:batchUpdate') {
      const { data, valueInputOption } = body as {
        valueInputOption: string;
        data: { range: string; values: unknown[][] }[];
      };
      expect(valueInputOption).toBe('RAW');
      for (const d of data) {
        const r = parse(d.range);
        set(r.tab, r.r0, r.c0, d.values[0]?.[0]);
      }
      return ok({
        totalUpdatedRows: new Set(data.map((d) => parse(d.range).r0)).size,
        totalUpdatedCells: data.length,
      });
    }
    const m = /^values\/([^:]+)(:append)?$/.exec(rest);
    if (!m) return { ok: false as const, error: 'http' as const, httpStatus: 404 };
    const a1 = decodeURIComponent(m[1] as string);
    const wholeTab = /^'([^']+)'$/.exec(a1);
    if (wholeTab) {
      expect(p.method).toBe('GET');
      expect(query.valueRenderOption).toBe('FORMULA');
      const grid = tabs[wholeTab[1] as string];
      if (!grid) return { ok: false as const, error: 'http' as const, httpStatus: 400 };
      let end = grid.length;
      while (end && !grid[end - 1]?.some((v) => v !== '' && v != null)) end--;
      return ok({ range: a1, ...(end ? { values: grid.slice(0, end) } : {}) });
    }
    const r = parse(a1);
    const grid = tabs[r.tab];
    if (grid === undefined) return { ok: false as const, error: 'http' as const, httpStatus: 400 };
    if (m[2]) {
      expect(query.valueInputOption).toBe('RAW');
      grid.push(...((body as { values: unknown[][] }).values ?? []));
      return ok({ updates: { updatedRows: 1, updatedCells: grid.at(-1)?.length } });
    }
    if (p.method === 'PUT') {
      expect(query.valueInputOption).toBe('RAW');
      for (const [i, v] of ((body as { values: unknown[][] }).values[0] ?? []).entries())
        set(r.tab, r.r0, r.c0 + i, v);
      return ok({});
    }
    const slice = grid.slice(r.r0, r.r1 + 1).map((row) => row.slice(r.c0, r.c1 + 1));
    if (query.majorDimension === 'COLUMNS') {
      const column = slice.map((row) => row[0] ?? '');
      // Google omits trailing empty cells, even when the requested range is full.
      while (column.at(-1) === '') column.pop();
      return ok({ values: column.length ? [column] : [] });
    }
    return ok({ values: slice.filter((row) => row.length > 0) });
  };
  return { tabs, asked, created, runtime: { invoke } };
}
