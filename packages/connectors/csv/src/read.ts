/**
 * Reading delimited files: the file list behind a path, the header row, and a
 * bounded window of data rows.
 *
 * Rows come back as arrays rather than objects. The mapping engine addresses
 * columns by position through a header plan built once per file, and a file
 * with two columns called `Email` — which happens, because these files are
 * assembled by people — would lose one of them to an object's key collision
 * instead of being reported as the ambiguity it is.
 */
import { createHash, type Hash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { extname, join } from 'node:path';
import {
  ConnectorSetupError,
  CsvUploadHeaders,
  CsvUploadRow,
  RequestRefusedError,
  textPrefix,
} from '@ocmgr/core';
import { CsvError, parse } from 'csv-parse';

export const MAX_RECORD_BYTES = 1024 * 1024;
export const MAX_PAGE_BYTES = 16 * 1024 * 1024;
/** Columns a row may have unless the operator says otherwise. */
export const DEFAULT_MAX_COLUMNS = 512;
/** The most `OCMGR_CSV_MAX_COLUMNS` may allow: a spreadsheet's own column limit. */
export const MAX_COLUMNS_CEILING = 16_384;

/**
 * The column limit, from `OCMGR_CSV_MAX_COLUMNS` (an integer from 1 to
 * 16,384) or 512 when unset. Some CRM exports are wider than 512 columns; the
 * record's 1 MiB byte limit still bounds what a wide row can hold. Read on
 * every file so a changed value needs no restart, and refused loudly when it
 * is not a number rather than silently falling back.
 */
export function maxColumns(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.OCMGR_CSV_MAX_COLUMNS?.trim();
  if (raw === undefined || raw === '') return DEFAULT_MAX_COLUMNS;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_COLUMNS_CEILING)
    throw new Error(`OCMGR_CSV_MAX_COLUMNS must be an integer from 1 to ${MAX_COLUMNS_CEILING}`);
  return n;
}

const DELIMITED = new Set(['.csv', '.tsv', '.txt']);

/**
 * Every delimited file under `path`, sorted, or the file itself.
 *
 * One level deep, not recursive: an export unzips to a flat set of files, and
 * walking a whole tree from a path a customer typed is a way to read things
 * they did not mean to hand us.
 */
export async function filesUnder(path: string): Promise<string[]> {
  const info = await stat(path).catch((error: unknown) => {
    // A missing server file needs setup guidance; retrying cannot supply it.
    const code = (error as { code?: unknown } | null)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR')
      throw new ConnectorSetupError(
        `No file or folder at ${path} on the Datum server. Copy the file into the server's import directory first, or create a CSV source that uploads the file from your browser.`,
        true,
      );
    throw error;
  });
  if (!info.isDirectory())
    return info.isFile() && DELIMITED.has(extname(path).toLowerCase()) ? [path] : [];
  const names = await readdir(path, { withFileTypes: true });
  return names
    .filter((e) => e.isFile() && DELIMITED.has(extname(e.name).toLowerCase()))
    .map((e) => join(path, e.name))
    .sort();
}

export const MAX_REPORTED_HEADERS = 64;

/** Diagnostics must not turn an arbitrary header row into an unbounded response. */
export function boundedHeaders(headers: readonly string[]): string[] {
  return headers.slice(0, MAX_REPORTED_HEADERS).map((header) => textPrefix(header, 200));
}

export interface ReadOptions {
  delimiter: string;
  relaxColumnCount: boolean;
}

async function* records(
  file: string,
  options: ReadOptions & { from?: number; to?: number; digest?: Hash },
): AsyncGenerator<string[]> {
  // Held so the `finally` can close it. Several callers stop short of the
  // end — `readHeader` after one record, `readRows` at `to`, and `inspectRows`
  // at its row limit — and breaking out of the loop below destroys only the
  // parser: `pipe` does not propagate that to its source, so the descriptor
  // this stream holds would stay open for the life of the process. In a
  // `serve` that verifies a large export that is one leaked descriptor per
  // file per call.
  if (!(await stat(file)).isFile())
    throw new ConnectorSetupError('CSV input must be a regular file.', true);
  const columns = maxColumns();
  const source = createReadStream(file);
  const { digest } = options;
  if (digest) source.on('data', (chunk) => digest.update(chunk));
  let recordBytes = 0;
  const parser = source.pipe(
    parse({
      delimiter: options.delimiter,
      max_record_size: MAX_RECORD_BYTES,
      // csv-parse's record limit counts field content, not empty delimiters.
      // Refuse excessive fields while parsing, before it constructs the row.
      cast(value, context) {
        if (context.index === 0) recordBytes = 0;
        recordBytes += Buffer.byteLength(value);
        if (recordBytes > MAX_RECORD_BYTES)
          throw new RequestRefusedError(
            'USAGE',
            'CSV record exceeds the byte limit',
            'Keep each CSV record within 1 MiB.',
          );
        if (context.index >= columns)
          throw new RequestRefusedError(
            'USAGE',
            'CSV row exceeds the column limit; see OCMGR_CSV_MAX_COLUMNS',
            'Check the delimiter and the number of columns in the file.',
          );
        return value;
      },
      // Excel writes a BOM. Without this the first header arrives as
      // `﻿contact_token` and matches no alias, which presents as "the
      // mapping does not fit this file" rather than as an encoding detail.
      bom: true,
      relax_column_count: options.relaxColumnCount,
      skip_empty_lines: true,
      // Quotes are what a CSV uses to carry a comma, and a file that misuses
      // them is still worth importing: the alternative is refusing an export a
      // customer cannot regenerate.
      relax_quotes: true,
      ...(options.from === undefined ? {} : { from: options.from }),
      ...(options.to === undefined ? {} : { to: options.to }),
    }),
  );
  // pipe does not forward source errors. A file can disappear or become
  // unreadable after inspection; reject the import instead of crashing serve.
  source.on('error', (error) => parser.destroy(error));
  try {
    for await (const row of parser) yield row as string[];
  } catch (error) {
    if (!(error instanceof CsvError)) throw error;
    // Do not echo the parser's copy of a field or record in diagnostics.
    const line = typeof error.lines === 'number' ? ` at line ${error.lines}` : '';
    const problem =
      error.code === 'CSV_QUOTE_NOT_CLOSED'
        ? 'Unclosed CSV quote'
        : error.code === 'CSV_MAX_RECORD_SIZE'
          ? 'CSV record exceeds the byte limit'
          : 'Invalid CSV record';
    throw new RequestRefusedError(
      'USAGE',
      `${problem}${line}.`,
      error.code === 'CSV_MAX_RECORD_SIZE'
        ? 'Keep each CSV record within 1 MiB.'
        : 'Check the delimiter and closing quotes in the CSV file.',
    );
  } finally {
    source.destroy();
  }
}

/** Check the entire upload before its first durable batch. Hash the original
 * bytes, including BOM and line endings, so existing retry IDs still match. */
export async function inspectCsvUpload(file: string, options: ReadOptions) {
  const digest = createHash('sha256');
  let headers: string[] | undefined;
  let largestRow: { record: number; bytes: number } | undefined;
  let record = 0;
  for await (const row of records(file, { ...options, digest })) {
    record++;
    const parsed = (headers ? CsvUploadRow : CsvUploadHeaders).safeParse(row);
    if (!parsed.success)
      throw new RequestRefusedError(
        'USAGE',
        `CSV ${headers ? `record ${record}` : 'header'} exceeds the upload limit.`,
        parsed.error.issues[0]?.message,
      );
    if (!headers) headers = parsed.data;
    else {
      const bytes = Buffer.byteLength(JSON.stringify(parsed.data));
      if (!largestRow || bytes > largestRow.bytes) largestRow = { record, bytes };
    }
  }
  return { headers, fileHash: digest.digest('hex'), largestRow };
}

/** The header row, or `null` for an empty file. */
export async function readHeader(file: string, options: ReadOptions): Promise<string[] | null> {
  for await (const row of records(file, { ...options, to: 1 })) return row;
  return null;
}

/**
 * Data rows `[offset, offset + limit)`, and whether the file has more.
 *
 * Resuming re-reads the file from the start and discards what it has already
 * emitted, which is what `from` does inside csv-parse: quoted fields may
 * contain newlines, so there is no byte offset that reliably corresponds to a
 * record boundary, and a byte offset that is *nearly* right would silently cut
 * a row in half. Paging is therefore quadratic in the number of pages, which is
 * what sets `rowsPerPage`'s default — see the measured table on it in
 * `config.ts`; a 200,000-row export is 40 pages and about 20 seconds of parsing.
 */
export async function readRows(
  file: string,
  offset: number,
  limit: number,
  options: ReadOptions,
): Promise<{ rows: string[][]; more: boolean }> {
  // Record 1 is the header, so data row `offset` is record `offset + 2`. One
  // extra record is read to answer `more` without a second pass over the file.
  const from = offset + 2;
  const rows: string[][] = [];
  let bytes = 0;
  for await (const row of records(file, { ...options, from, to: from + limit })) {
    // The look-ahead record only answers `more`; it is not on this page, so
    // it does not count against the page's bytes (its own size is bounded by
    // the record limit). Counting it would refuse a page of exactly the limit
    // whenever another row follows.
    if (rows.length === limit) return { rows, more: true };
    bytes += row.reduce((total, value) => total + Buffer.byteLength(value), row.length);
    if (bytes > MAX_PAGE_BYTES)
      throw new Error('CSV page exceeds the byte limit; reduce rowsPerPage');
    rows.push(row);
  }
  return { rows, more: false };
}

/** Whole-file inspection in one pass, without retaining data rows. */
export async function* scanRows(file: string, options: ReadOptions): AsyncGenerator<string[]> {
  yield* records(file, { ...options, from: 2 });
}
