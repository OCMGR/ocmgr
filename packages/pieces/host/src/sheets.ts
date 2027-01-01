/**
 * A Google Sheet as a sink (ADR 0031): one row per member or derived
 * organisation, keyed on **our** id in the first column.
 *
 * The pinned `@activepieces/piece-google-sheets@0.17.0` has row actions
 * (`sheets_find_rows`, `sheets_update_row`, …) but they read the whole sheet to
 * find one row and they talk to Google through googleapis/gaxios rather than the
 * runner's guarded `fetch`. So the sink uses the piece's `custom_api_call`
 * alone, and this file composes the requests, the way `sink-props.ts` composes
 * SQL for Postgres: a mapping never names a range, a formula or a URL.
 *
 * - Sheet metadata first bounds allocated rows, then a row is found by one
 *   **read of the whole allocated key column** with the header, by tab id. A
 *   tab over `SHEETS_READ_ROWS` rows is refused, because "not found" in a
 *   truncated read would append a duplicate. New rows stop earlier, at
 *   `SHEETS_MAX_ROWS`.
 * - An existing row is updated cell by cell with `values:batchUpdate`, only for
 *   the columns this delivery carries, so a property the golden record has
 *   nothing to say about does not blank what is there. A new row is appended.
 *   Find the tab, header and every matching row in one snapshot just
 *   before using row numbers or declaring a key absent. Sheets has no atomic
 *   compare-and-write for values. Keep the tab unsorted during sync even with
 *   this guard (https://ocmgr.com/docs/sinks/mappings, "Do not sort the tab").
 * - Every write is `valueInputOption=RAW`: a member called `=IMPORTXML(…)` is
 *   a string in a cell, never a formula — and is written as `'=IMPORTXML(…)`,
 *   so it stays text in a CSV downloaded from the tab and opened in Excel.
 * - `redact` writes the blanks the engine built and `redacted: true`, keeping
 *   the id; `merge` blanks the loser's row and points it at the survivor;
 *   `dissolve` writes what the engine built (the community headcount zeroed).
 *   Erasure of a row we never wrote is nothing to do, and is not an error.
 * - Verification checks the same grid bounds and literal IDs as delivery.
 *   Only a tab with no values anywhere gets a new header.
 * - `provision` is `verify`'s too, on a connection that names no spreadsheet:
 *   `POST /v4/spreadsheets` with both tabs, through the same `custom_api_call`
 *   (which takes a full URL). The grant is `drive.file`, which grants
 *   per-file access, so the sink makes its own spreadsheet and the
 *   engine records its id on the connection. A spreadsheet the grant cannot
 *   reach answers 403 or 404; both come back as a 403 that says why and what to
 *   run, never as the 404 `verify` reads as "no header yet".
 * - Pacing. Sheets allows 60 requests a minute per user. A connection here
 *   spends at most `SHEETS_REQUESTS_PER_MINUTE`, counted in this process; a
 *   delivery that would exceed it is returned as `retry` with the wait and
 *   `paced: true`, before any request is made, and the engine re-queues it
 *   *without* spending one of its six attempts — a backfill of thousands is a
 *   queue, not a failure. Upserts may use only part of the budget, so an
 *   erasure, a merge or a dissolution waiting behind them still goes first. A
 *   429 from Google is a `retry` that does spend an attempt, as for every sink.
 *   The budget is this process's memory: two processes consuming the pieces
 *   partition spend fifty each, so the documented shape is one
 *   (https://ocmgr.com/docs/self-hosting/operations); the budget is not shared between processes.
 */
import type { SinkMapping } from '@ocmgr/connector-catalogue';
import type { ConnectorContext } from '@ocmgr/core';
import { ConnectorRateLimitError, PieceCredentialError, textPrefix } from '@ocmgr/core';
import type { PieceMapping } from './catalogue.js';
import {
  callPiece,
  PieceCancelledError,
  PieceCapacityError,
  type PieceConfig,
  PieceHttpError,
  PieceInvocationError,
  type PieceRuntime,
} from './runtime.js';

export const SHEETS_PIECE = '@activepieces/piece-google-sheets';
/** Allocated rows, including the header, at which the sink stops adding new ones. */
export const SHEETS_MAX_ROWS = 20_000;
/**
 * The longest key column the sink will read to find a row. Deliveries run side
 * by side, so several can each see room for one more row and pass the limit
 * together. Without this margin, that locks the tab to erasures and updates too.
 */
export const SHEETS_READ_ROWS = SHEETS_MAX_ROWS + 100;
/** Requests one connection may make in a rolling minute (Google allows 60 per user). */
export const SHEETS_REQUESTS_PER_MINUTE = 50;
/**
 * The part of that budget only `redact`, `merge` and `dissolve` may spend. A
 * backfill fills the rest with upserts; an erasure owed to a person does not
 * wait behind a backfill of everyone else (ADR 0016).
 */
export const SHEETS_PRIORITY_HEADROOM = 10;
const PRIORITY_OPS = new Set(['redact', 'merge', 'dissolve']);

export const SHEET_VERSION_COLUMN = 'version';
export const SHEET_MERGED_COLUMN = 'merged_into';

type Outcome =
  | { status: 'ok'; providerReceipt?: 'google-sheets'; farId?: string; response: unknown }
  | Extract<import('./sinks.js').SinkOutcome, { status: 'skipped' }>
  | { status: 'retry'; reason: string; seconds: number; paced?: true; mayHaveWritten?: true };

/**
 * The header a mapping's tab must carry, in order: our key first, then each
 * mapped field, then the columns the engine stamps on a warehouse row.
 */
export function sheetHeader(mapping: SinkMapping): string[] {
  const key = mapping.sink.key_property;
  const fields = mapping.fields.map((f) => f.to).filter((to) => to !== key);
  return mapping.subject === 'organisation'
    ? [key, ...fields, SHEET_VERSION_COLUMN, 'dissolved']
    : [key, ...fields, SHEET_VERSION_COLUMN, 'redacted', SHEET_MERGED_COLUMN];
}

/** Column letters for a 1-based index: 1 → A, 27 → AA. */
export function columnLetter(index: number): string {
  let n = index;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

const SPREADSHEET = /^[A-Za-z0-9_-]{20,128}$/;
const TAB = /^[A-Za-z0-9 _.-]{1,100}$/;
/** Where `provision` creates a spreadsheet: the one request with no id in its path. */
export const SHEETS_CREATE_URL = 'https://sheets.googleapis.com/v4/spreadsheets';

/** The two tabs a connection's sinks write, members and organisations. */
export function sheetTabs(config: Record<string, unknown>): {
  members: string;
  organisations: string;
} {
  const members = config.sheet ?? 'ocmgr_members';
  const organisations = config.organisations_sheet ?? 'ocmgr_organisations';
  for (const tab of [members, organisations])
    if (typeof tab !== 'string' || !TAB.test(tab))
      throw new PieceCredentialError(
        'The Google Sheets tab name must be letters, digits, spaces, _ . or -.',
      );
  return { members: members as string, organisations: organisations as string };
}

/** Which tab a subject writes to, from the connection's reviewed config. */
export function sheetTarget(mapping: SinkMapping, config: Record<string, unknown>) {
  const spreadsheet = config.spreadsheet_id;
  const tabs = sheetTabs(config);
  const tab = mapping.subject === 'organisation' ? tabs.organisations : tabs.members;
  if (typeof spreadsheet !== 'string' || !SPREADSHEET.test(spreadsheet))
    throw new PieceCredentialError(
      'The Google Sheets connection names no spreadsheet yet. Run `ocmgr sink verify <sink>`: ' +
        'it creates one this connection can reach and records its id on the connection.',
    );
  return { spreadsheet, tab };
}

/** A1 range on a tab, quoted the way Sheets requires, as one URL path segment. */
const range = (tab: string, a1?: string) =>
  encodeURIComponent(`'${tab.replace(/'/g, "''")}'${a1 ? `!${a1}` : ''}`);

/**
 * A text cell that a spreadsheet would read as a formula once it leaves Sheets.
 * RAW keeps `=IMPORTXML(…)` a string inside Sheets, but a person who downloads
 * the tab as CSV and opens it in Excel gets a formula. So a string beginning
 * with `=`, `+`, `-`, `@`, a tab or a carriage return is written with a leading
 * single quote, the rule `ocmgr export` applies (`packages/engine/src/csv.ts`,
 * `csvCell`) and the one OWASP recommends. Numbers and booleans keep their
 * sign and type; only text somebody typed can be a formula.
 */
const FORMULA_LEAD = /^[=+\-@\t\r]/;
const cell = (value: unknown): string | number | boolean => {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return FORMULA_LEAD.test(text) ? `'${text}` : text;
};

/** One connection's spending of the per-minute budget, in this process. */
export class SheetsPacer {
  private readonly spent = new Map<string, number[]>();
  constructor(
    private readonly budget = SHEETS_REQUESTS_PER_MINUTE,
    private readonly now: () => number = Date.now,
  ) {}
  /**
   * Reserve `n` requests, or say how many seconds until they would fit.
   * `headroom` is the part of the budget this caller may not spend.
   */
  reserve(connectionId: string, n: number, headroom = 0): number {
    const at = this.now();
    const recent = (this.spent.get(connectionId) ?? []).filter((t) => at - t < 60_000);
    const budget = Math.max(n, this.budget - headroom);
    if (recent.length + n > budget) {
      const oldest = recent[recent.length + n - budget - 1] ?? at;
      this.spent.set(connectionId, recent);
      return Math.max(1, Math.ceil((oldest + 60_000 - at) / 1000));
    }
    for (let i = 0; i < n; i++) recent.push(at);
    this.spent.set(connectionId, recent);
    return 0;
  }
}
const PACER = new SheetsPacer();

const record = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

export interface SheetInvocation {
  sink: SinkMapping;
  piece: PieceMapping;
  op: string;
  key: string;
  fields: Record<string, unknown>;
  survivor?: string;
  /** `provision`'s title for the spreadsheet it creates. */
  title?: string;
  runtime?: PieceRuntime;
  pacer?: SheetsPacer;
  timeoutMs?: number;
}

// Google can omit values for an empty range. A malformed reply must never
// authorize creating a header.
function valueRows(result: Record<string, unknown>): unknown[][] | undefined {
  const values = result.values;
  if (values === undefined)
    return typeof result.range === 'string' && result.range ? [] : undefined;
  return Array.isArray(values) && values.every(Array.isArray) ? values : undefined;
}

/**
 * Both ranges come from one spreadsheet read just before the write. Compare
 * literal cell values, never formula results or display formatting. Returns
 * every row number holding the key, or why the tab cannot be written.
 */
function readLayout(
  snapshot: Record<string, unknown>,
  expected: {
    sheetId: number;
    tab: string;
    rowCount: number;
    header: string[];
    key: string;
  },
): { rows: number[] } | { outcome: Outcome } {
  const changed = {
    outcome: {
      status: 'retry',
      seconds: 15,
      reason: 'Google Sheets rows changed during delivery. Retry with a fresh lookup.',
    },
  } as const;
  const sheet = record(
    Array.isArray(snapshot.sheets) && snapshot.sheets.length === 1 ? snapshot.sheets[0] : undefined,
  );
  const properties = record(sheet.properties);
  if (
    properties.sheetId !== expected.sheetId ||
    properties.title !== expected.tab ||
    record(properties.gridProperties).rowCount !== expected.rowCount
  )
    return changed;
  const ranges = Array.isArray(sheet.data) ? sheet.data.map(record) : [];
  const dataAt = (column: number) =>
    ranges.find((grid) => (grid.startRow ?? 0) === 0 && (grid.startColumn ?? 0) === column)
      ?.rowData;
  const ids = dataAt(0);
  const rest = dataAt(1);
  if (!Array.isArray(ids) || !Array.isArray(rest) || ids.length > expected.rowCount) return changed;
  const values = (row: unknown): unknown[] => {
    const cells = record(row).values;
    return Array.isArray(cells) ? cells.map((cell) => record(cell).userEnteredValue) : [];
  };
  const header = [values(ids[0])[0], ...values(rest[0])];
  if (
    header.length !== expected.header.length ||
    expected.header.some((name, i) => record(header[i]).stringValue !== name)
  )
    return {
      outcome: {
        status: 'skipped',
        code: 409,
        issue: 'sheet_header',
        repairable: true,
        reason:
          '409: the Google Sheets header changed. Restore the mapped columns in order and verify the sink again.',
      },
    };
  const rows: number[] = [];
  for (let i = 1; i < ids.length; i++) {
    const value = values(ids[i])[0];
    if (value === undefined) continue;
    const id = record(value).stringValue;
    if (typeof id !== 'string')
      return {
        outcome: {
          status: 'skipped',
          code: 409,
          issue: 'sheet_ids',
          repairable: true,
          reason:
            '409: column A must contain literal text IDs. Restore the IDs and verify the sink again.',
        },
      };
    if (id === expected.key) rows.push(i + 1);
  }
  return { rows };
}

/** How many requests an operation will make at most: the pacer reserves them up front. */
const COST: Record<string, number> = {
  provision: 1,
  check: 3,
  create: 3,
  upsert: 3,
  redact: 3,
  merge: 3,
  dissolve: 3,
};

export async function invokeSheetAction(
  ctx: ConnectorContext<PieceConfig>,
  input: SheetInvocation,
): Promise<Outcome> {
  if (input.op === 'provision') return provisionSpreadsheet(ctx, input);
  const { spreadsheet, tab } = sheetTarget(input.sink, ctx.config);
  // An empty key would find every blank cell in column A.
  if (input.op !== 'check' && input.op !== 'create' && input.key.length === 0)
    return { status: 'skipped', code: 400, reason: '400: the delivery names no subject id' };
  const header = sheetHeader(input.sink);
  const last = columnLetter(header.length);
  const wait = (input.pacer ?? PACER).reserve(
    ctx.connectionId,
    COST[input.op] ?? 2,
    PRIORITY_OPS.has(input.op) ? 0 : SHEETS_PRIORITY_HEADROOM,
  );
  // Nothing was asked of Google: the delivery waits its turn and keeps its attempts.
  if (wait > 0)
    return {
      status: 'retry',
      reason: 'paced under the Google Sheets per-minute request quota',
      seconds: wait,
      paced: true,
    };
  let writing = false;
  const call = async (
    method: 'GET' | 'PUT' | 'POST',
    path: string,
    query: Record<string, string | number> = {},
    body?: unknown,
  ): Promise<Record<string, unknown>> => {
    writing = method !== 'GET' && path !== ':getByDataFilter';
    const outcome = await callPiece(
      input.piece,
      ctx,
      {
        kind: 'action',
        name: 'custom_api_call',
        propsValue: {
          method,
          url: { url: `/${spreadsheet}${path}` },
          headers: {},
          queryParams: query,
          ...(body === undefined
            ? { body_type: 'none' }
            : { body_type: 'json', body: { data: body } }),
          failsafe: false,
          timeout: Math.ceil((input.timeoutMs ?? 30_000) / 1000),
          followRedirects: false,
        },
      },
      input.runtime ?? {},
      input.timeoutMs ?? 30_000,
    );
    return record(record(outcome.result).body);
  };
  const readValues = async (a1?: string) =>
    valueRows(
      await call('GET', `/values/${range(tab, a1)}`, {
        majorDimension: 'ROWS',
        valueRenderOption: 'FORMULA',
      }),
    );
  try {
    // ValueRange omits trailing empty cells: a short bounded read does not
    // prove there is no duplicate beyond it. Grid metadata bounds the entire
    // allocated tab, including empty rows, before we claim a complete update.
    const metadata = await call('GET', '', {
      fields: 'sheets(properties(sheetId,title,gridProperties(rowCount)))',
    });
    if (!Array.isArray(metadata.sheets))
      return { status: 'retry', seconds: 30, reason: 'Google returned unreadable sheet metadata' };
    const sheet = metadata.sheets
      .map((sheet) => record(record(sheet).properties))
      .find((properties) => properties.title === tab);
    if (!sheet)
      return {
        status: 'skipped',
        code: 400,
        issue: 'sheet_tab',
        repairable: true,
        reason: `400: the target tab was not found. Add an empty tab named ${tab} or restore it, then verify the sink again.`,
      };
    const rowCount = record(sheet.gridProperties).rowCount;
    if (typeof rowCount !== 'number' || !Number.isSafeInteger(rowCount) || rowCount < 1)
      return {
        status: 'skipped',
        code: 502,
        issue: 'sheet_metadata',
        repairable: true,
        reason: '502: Google returned no usable tab row limit',
      };
    if (rowCount > SHEETS_READ_ROWS)
      return {
        status: 'skipped',
        code: 413,
        issue: 'sheet_limit',
        repairable: true,
        reason: `413: the tab has more than ${SHEETS_READ_ROWS} allocated rows including its header; remove unused rows or use a smaller tab before retrying`,
      };
    const sheetId = sheet.sheetId;
    if (typeof sheetId !== 'number' || !Number.isSafeInteger(sheetId) || sheetId < 0)
      return {
        status: 'skipped',
        code: 502,
        issue: 'sheet_metadata',
        repairable: true,
        reason: '502: Google returned no usable tab id',
      };
    if (input.op === 'check' || input.op === 'create') {
      const headerRange = `A1:${last}1`;
      const rows = input.op === 'check' ? await readValues(headerRange) : [];
      if (!rows || rows.length > 1)
        return { status: 'retry', seconds: 30, reason: 'Google returned an unreadable header row' };
      const found = rows[0];
      if (!found?.length) {
        // A blank first row can sit above unrelated data. Only inspect the
        // whole tab for initialization and repeat the check before the PUT.
        const all = await readValues();
        if (!all)
          return {
            status: 'retry',
            seconds: 30,
            reason: 'Google returned unreadable tab contents',
          };
        if (all.some((row) => row.length > 0))
          return {
            status: 'skipped',
            code: 409,
            reason:
              '409: the tab already contains data. Choose an empty tab or restore the mapped header.',
          };
        if (input.op === 'check')
          return { status: 'skipped', code: 404, reason: '404: the tab has no header row yet' };
        await call(
          'PUT',
          `/values/${range(tab, headerRange)}`,
          { valueInputOption: 'RAW' },
          { values: [header] },
        );
        return { status: 'ok', response: { status: 200, body: { header: 'created' } } };
      }
      if (found.length !== header.length || header.some((field, i) => found[i] !== field))
        return {
          status: 'skipped',
          code: 409,
          reason:
            `409: the tab's header row is not this mapping's (${header.join(', ')}); ` +
            'refusing to write over somebody else’s sheet',
        };
    }
    /*
     * One read of the whole allocated key column, bound to the numeric tab id
     * so a replacement tab with the same name cannot pass, with A1 as a
     * sentinel so an empty key column still answers. The other range is the
     * rest of the header. The grid bound above covers every row, so no copy
     * can sit beyond what this reads.
     *
     * Every row holding our id, not the first. One sink appends a member once,
     * but two sinks pointed at one tab, or a person copying a row, leave two;
     * an erasure that blanked the first and kept the second would leave the
     * person's details in the sheet with `redacted` set beside the other copy.
     */
    const snapshot = await call(
      'POST',
      ':getByDataFilter',
      {
        fields:
          'sheets(properties(sheetId,title,gridProperties(rowCount)),data(startRow,startColumn,rowData(values(userEnteredValue))))',
      },
      {
        dataFilters: [
          { gridRange: { sheetId, startColumnIndex: 0, endColumnIndex: 1, endRowIndex: rowCount } },
          {
            gridRange: {
              sheetId,
              startColumnIndex: 1,
              endColumnIndex: header.length,
              endRowIndex: 1,
            },
          },
        ],
      },
    );
    const layout = readLayout(snapshot, { sheetId, tab, rowCount, header, key: input.key });
    if ('outcome' in layout) {
      // A delivery added a row between the two reads. Nothing was learned about
      // the tab, so verify must not withdraw an earlier verification.
      if (input.op === 'check' && layout.outcome.status === 'retry')
        return {
          ...layout.outcome,
          reason: 'The Google Sheets tab changed during verification.',
          paced: true,
        };
      return layout.outcome;
    }
    if (input.op === 'check')
      return { status: 'ok', response: { status: 200, body: { header: 'matches' } } };
    const { rows } = layout;
    const keyColumn = input.sink.sink.key_property;
    let cells: Record<string, unknown>;
    if (input.op === 'merge') {
      // The loser's row: everything blanked, pointed at the survivor.
      cells = Object.fromEntries(header.filter((h) => h !== keyColumn).map((h) => [h, '']));
      cells[SHEET_MERGED_COLUMN] = input.survivor ?? '';
    } else cells = { ...input.fields };
    delete cells[keyColumn];
    const known = Object.entries(cells).filter(([name]) => header.includes(name));
    if (rows.length === 0) {
      // Nothing of ours to blank, re-point or dissolve: a row we never wrote.
      if (input.op !== 'upsert') return { status: 'ok', response: { status: 200, body: {} } };
      // INSERT_ROWS can grow the allocated grid, even with empty rows below
      // the table. Keep existing keys writable at the limit.
      if (rowCount >= SHEETS_MAX_ROWS)
        return {
          status: 'skipped',
          code: 413,
          issue: 'sheet_limit',
          repairable: true,
          reason: `413: the tab has reached ${SHEETS_MAX_ROWS} allocated rows including its header. Remove unused rows or use a smaller tab before adding a new row.`,
        };
      const row = header.map((h) => (h === keyColumn ? input.key : cell(cells[h])));
      const result = await call(
        'POST',
        `/values/${range(tab, 'A1')}:append`,
        { valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS' },
        { majorDimension: 'ROWS', values: [row] },
      );
      const updates = record(result.updates);
      return {
        status: 'ok',
        ...(updates.updatedRows === 1 && updates.updatedCells === row.length
          ? { providerReceipt: 'google-sheets' as const }
          : {}),
        response: { status: 200, body: { appended: true } },
      };
    }
    const row = rows[0] as number;
    let confirmed = false;
    if (known.length > 0) {
      const result = await call(
        'POST',
        '/values:batchUpdate',
        {},
        {
          valueInputOption: 'RAW',
          data: rows.flatMap((at) =>
            known.map(([name, value]) => {
              const letter = columnLetter(header.indexOf(name) + 1);
              return {
                range: `'${tab.replace(/'/g, "''")}'!${letter}${at}`,
                values: [[cell(value)]],
              };
            }),
          ),
        },
      );
      confirmed =
        input.op === 'upsert' &&
        rows.length === 1 &&
        result.totalUpdatedRows === 1 &&
        result.totalUpdatedCells === known.length;
    }
    return {
      status: 'ok',
      ...(confirmed ? { providerReceipt: 'google-sheets' as const } : {}),
      farId: String(row),
      response: { status: 200, body: { row } },
    };
  } catch (err) {
    if (err instanceof PieceCapacityError)
      return {
        status: 'retry',
        reason: err.message,
        seconds: err.retryAfterSeconds,
        paced: true,
        ...(err instanceof PieceCancelledError && err.dispatched && writing
          ? { mayHaveWritten: true }
          : {}),
      };
    if (err instanceof ConnectorRateLimitError)
      return {
        status: 'retry',
        reason: 'the vendor asked us to slow down',
        seconds: Math.min(3600, Math.max(1, err.retryAfterSeconds)),
      };
    if (err instanceof PieceHttpError) {
      if (err.status >= 500)
        return {
          status: 'retry',
          reason: `${err.status}: vendor service unavailable`,
          seconds: 60,
        };
      // Not 404: `verify` reads a 404 as "the tab has no header yet".
      if (err.status === 403 || err.status === 404)
        return { status: 'skipped', code: 403, reason: unreachable(ctx.connectionId, spreadsheet) };
      return {
        status: 'skipped',
        code: err.status,
        // A tab can disappear even between the final read and batchUpdate.
        ...(err.status === 400 && PRIORITY_OPS.has(input.op) ? { repairable: true as const } : {}),
        reason:
          err.status === 400
            ? '400: the tab was not found, or the range was refused'
            : `${err.status}: vendor refused the request`,
      };
    }
    if (err instanceof PieceInvocationError && (input.op === 'check' || input.op === 'create'))
      return {
        status: 'retry',
        seconds: 60,
        reason:
          'Could not verify the Google Sheets header. Check the connection and tab, then verify again.',
      };
    throw err;
  }
}

/**
 * Why a spreadsheet the connection names cannot be reached, and the repair.
 *
 * A change of Google account or app can leave a spreadsheet inaccessible.
 * The reason names the command that provisions one it can reach, rather than
 * just reporting "permission denied".
 */
export function unreachable(connectionId: string, spreadsheet: string): string {
  return (
    `403: this connection cannot reach spreadsheet ${spreadsheet}. Google grants drive.file access per file. ` +
    'Check that the file still exists and reconnect with the original Google account and app if either changed. ' +
    'To create a new spreadsheet instead, run `ocmgr connection update ' +
    `${connectionId} --config '{"spreadsheet_id":null}'\` and then \`ocmgr sink verify <sink>\` ` +
    'and share or move the new file in Drive (https://ocmgr.com/docs/sinks/mappings, Google Sheets).'
  );
}

/**
 * Create the spreadsheet a `drive.file` grant can write to, with both tabs.
 *
 * One request, not paced against a delivery budget it never competes with
 * (only `verify` asks for it), and never retried here: a second call would
 * create a second spreadsheet. The engine retains a durable provisioning marker
 * on an unknown outcome; a retry requires recovery of the existing file id.
 */
async function provisionSpreadsheet(
  ctx: ConnectorContext<PieceConfig>,
  input: SheetInvocation,
): Promise<Outcome> {
  const tabs = sheetTabs(ctx.config);
  const title = textPrefix(input.title ?? 'Datum community', 100);
  try {
    const outcome = await callPiece(
      input.piece,
      ctx,
      {
        kind: 'action',
        name: 'custom_api_call',
        propsValue: {
          method: 'POST',
          url: { url: SHEETS_CREATE_URL },
          headers: {},
          queryParams: {},
          body_type: 'json',
          body: {
            data: {
              properties: { title },
              sheets: [
                { properties: { title: tabs.members } },
                { properties: { title: tabs.organisations } },
              ],
            },
          },
          failsafe: false,
          timeout: Math.ceil((input.timeoutMs ?? 30_000) / 1000),
          followRedirects: false,
        },
      },
      input.runtime ?? {},
      input.timeoutMs ?? 30_000,
    );
    const body = record(record(outcome.result).body);
    const id = body.spreadsheetId;
    if (typeof id !== 'string' || !SPREADSHEET.test(id))
      return {
        status: 'skipped',
        code: 502,
        reason: '502: Google created no spreadsheet id this sink can use',
      };
    const url = typeof body.spreadsheetUrl === 'string' ? body.spreadsheetUrl : undefined;
    return {
      status: 'ok',
      farId: id,
      response: { status: 200, body: { spreadsheet_id: id, ...(url ? { url } : {}) } },
    };
  } catch (err) {
    if (err instanceof PieceCapacityError)
      return { status: 'retry', reason: err.message, seconds: err.retryAfterSeconds, paced: true };
    if (err instanceof ConnectorRateLimitError)
      return {
        status: 'retry',
        reason: 'the vendor asked us to slow down',
        seconds: Math.min(3600, Math.max(1, err.retryAfterSeconds)),
      };
    if (err instanceof PieceHttpError)
      return err.status >= 500
        ? { status: 'retry', reason: `${err.status}: vendor service unavailable`, seconds: 60 }
        : {
            status: 'skipped',
            code: err.status,
            reason:
              err.status === 401 || err.status === 403
                ? `${err.status}: Google refused to create a spreadsheet; the connection's grant must include drive.file (reconnect it)`
                : `${err.status}: vendor refused the request`,
          };
    throw err;
  }
}
