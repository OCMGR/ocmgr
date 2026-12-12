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
 * - Sheet metadata first bounds allocated rows, then a row is found by a
 *   **bounded read of the key column** (`A2:A20001`). A larger sheet is refused,
 *   because "not found" in a truncated read would append a duplicate.
 * - An existing row is updated cell by cell with `values:batchUpdate`, only for
 *   the columns this delivery carries, so a property the golden record has
 *   nothing to say about does not blank what is there. A new row is appended.
 *   The row is addressed by the number the read found. Sheets has no
 *   conditional write, so a person sorting the tab or inserting a row in the
 *   second between the read and the write puts the cells on another member's
 *   row. That is a documented limit (https://ocmgr.com/docs/sinks/mappings, "Do not sort the tab").
 * - Every write is `valueInputOption=RAW`: a member called `=IMPORTXML(…)` is
 *   a string in a cell, never a formula — and is written as `'=IMPORTXML(…)`,
 *   so it stays text in a CSV downloaded from the tab and opened in Excel.
 * - `redact` writes the blanks the engine built and `redacted: true`, keeping
 *   the id; `merge` blanks the loser's row and points it at the survivor;
 *   `dissolve` writes what the engine built (the community headcount zeroed).
 *   Erasure of a row we never wrote is nothing to do, and is not an error.
 * - `check` and `create` are `verify`'s: the tab must exist, an empty tab gets
 *   the header, and a tab whose header differs is refused rather than written
 *   over — it is somebody's sheet.
 * - `provision` is `verify`'s too, on a connection that names no spreadsheet:
 *   `POST /v4/spreadsheets` with both tabs, through the same `custom_api_call`
 *   (which takes a full URL). The grant is `drive.file`, which
 *   reaches only files this app created, so the sink makes its own and the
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
import { ConnectorRateLimitError, PieceCredentialError } from '@ocmgr/core';
import type { PieceMapping } from './catalogue.js';
import {
  callPiece,
  PieceCancelledError,
  PieceCapacityError,
  type PieceConfig,
  PieceHttpError,
  type PieceRuntime,
} from './runtime.js';

export const SHEETS_PIECE = '@activepieces/piece-google-sheets';
/** The longest key column the sink will read to find a row. */
export const SHEETS_MAX_ROWS = 20_000;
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
  | { status: 'ok'; farId?: string; response: unknown }
  | { status: 'skipped'; reason: string; code: number }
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
const range = (tab: string, a1: string) => encodeURIComponent(`'${tab.replace(/'/g, "''")}'!${a1}`);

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

/** How many requests an operation will make at most: the pacer reserves them up front. */
const COST: Record<string, number> = {
  provision: 1,
  check: 1,
  create: 2,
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
    writing = method !== 'GET';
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
  const readHeader = async () => {
    const got = await call('GET', `/values/${range(tab, `A1:${last}1`)}`, {
      majorDimension: 'ROWS',
    });
    const rows = Array.isArray(got.values) ? got.values : [];
    return (Array.isArray(rows[0]) ? rows[0] : []).map((v) => String(v));
  };
  try {
    if (input.op === 'check') {
      const found = await readHeader();
      if (found.length === 0)
        return { status: 'skipped', code: 404, reason: '404: the tab has no header row yet' };
      if (found.join('\u0000') !== header.join('\u0000'))
        return {
          status: 'skipped',
          code: 409,
          reason:
            `409: the tab's header row is not this mapping's (${header.join(', ')}); ` +
            'refusing to write over somebody else’s sheet',
        };
      return { status: 'ok', response: { status: 200, body: { header: 'matches' } } };
    }
    if (input.op === 'create') {
      // Only an empty tab gets a header: never overwrite one that is there.
      if ((await readHeader()).length > 0)
        return { status: 'skipped', code: 409, reason: '409: the tab already has a header row' };
      await call(
        'PUT',
        `/values/${range(tab, `A1:${last}1`)}`,
        { valueInputOption: 'RAW' },
        {
          values: [header],
        },
      );
      return { status: 'ok', response: { status: 200, body: { header: 'created' } } };
    }
    // ValueRange omits trailing empty cells: a short bounded read does not
    // prove there is no duplicate beyond it. Grid metadata bounds the entire
    // allocated tab, including empty rows, before we claim a complete update.
    const metadata = await call('GET', '', {
      fields: 'sheets(properties(title,gridProperties(rowCount)))',
    });
    const sheet = (Array.isArray(metadata.sheets) ? metadata.sheets : [])
      .map((sheet) => record(record(sheet).properties))
      .find((properties) => properties.title === tab);
    if (!sheet)
      return { status: 'skipped', code: 400, reason: '400: the target tab was not found' };
    const rowCount = record(sheet.gridProperties).rowCount;
    if (typeof rowCount !== 'number' || !Number.isSafeInteger(rowCount) || rowCount < 1)
      return {
        status: 'skipped',
        code: 502,
        reason: '502: Google returned no usable tab row limit',
      };
    if (rowCount > SHEETS_MAX_ROWS)
      return {
        status: 'skipped',
        code: 413,
        reason: `413: the tab has more than ${SHEETS_MAX_ROWS} allocated rows including its header; remove unused rows or use a smaller tab before retrying`,
      };
    const keys = await call('GET', `/values/${range(tab, `A2:A${SHEETS_MAX_ROWS + 1}`)}`, {
      majorDimension: 'COLUMNS',
    });
    const column =
      Array.isArray(keys.values) && Array.isArray(keys.values[0]) ? keys.values[0] : [];
    /*
     * Every row holding our id, not the first. One sink appends a member once,
     * but two sinks pointed at one tab, or a person copying a row, leave two;
     * an erasure that blanked the first and kept the second would leave the
     * person's details in the sheet with `redacted` set beside the other copy.
     */
    const rows = column.flatMap((v, i) => (String(v) === input.key ? [i + 2] : []));
    const index = rows.length > 0 ? 0 : -1;
    // Even a found key may have another copy beyond the bounded read. Never
    // report complete erasure (or update) from a potentially truncated key list.
    if (column.length >= SHEETS_MAX_ROWS)
      return {
        status: 'skipped',
        code: 413,
        reason: `413: the tab has ${SHEETS_MAX_ROWS} or more rows, more than the sink reads to find one`,
      };
    const keyColumn = input.sink.sink.key_property;
    let cells: Record<string, unknown>;
    if (input.op === 'merge') {
      // The loser's row: everything blanked, pointed at the survivor.
      cells = Object.fromEntries(header.filter((h) => h !== keyColumn).map((h) => [h, '']));
      cells[SHEET_MERGED_COLUMN] = input.survivor ?? '';
    } else cells = { ...input.fields };
    delete cells[keyColumn];
    const known = Object.entries(cells).filter(([name]) => header.includes(name));
    if (index < 0) {
      // Nothing of ours to blank, re-point or dissolve: a row we never wrote.
      if (input.op !== 'upsert') return { status: 'ok', response: { status: 200, body: {} } };
      const row = header.map((h) => (h === keyColumn ? input.key : cell(cells[h])));
      await call(
        'POST',
        `/values/${range(tab, 'A1')}:append`,
        { valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS' },
        { majorDimension: 'ROWS', values: [row] },
      );
      return { status: 'ok', response: { status: 200, body: { appended: true } } };
    }
    const row = rows[0] as number;
    if (known.length > 0)
      await call(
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
    return { status: 'ok', farId: String(row), response: { status: 200, body: { row } } };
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
        reason:
          err.status === 400
            ? '400: the tab was not found, or the range was refused'
            : `${err.status}: vendor refused the request`,
      };
    }
    throw err;
  }
}

/**
 * Why a spreadsheet the connection names cannot be reached, and the repair.
 *
 * A `drive.file` grant cannot reach a spreadsheet the app did not create.
 * The reason names the command that provisions one it can reach, rather than
 * just reporting "permission denied".
 */
export function unreachable(connectionId: string, spreadsheet: string): string {
  return (
    `403: this connection cannot reach spreadsheet ${spreadsheet}. A Google grant of drive.file ` +
    'reaches only spreadsheets ocmgr created, and a spreadsheet named by hand needs a grant ' +
    'made before drive.file. Run `ocmgr connection update ' +
    `${connectionId} --config '{"spreadsheet_id":null}'\` and then \`ocmgr sink verify <sink>\` ` +
    'to have ocmgr create one, then share it or move it in Drive (https://ocmgr.com/docs/sinks/mappings, Google Sheets).'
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
  const title = (input.title ?? 'Datum community').slice(0, 100);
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
