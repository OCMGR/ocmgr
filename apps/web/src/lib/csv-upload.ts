import {
  CSV_UPLOAD_MAX_BATCH_BYTES,
  CsvUploadFile,
  CsvUploadHeaders,
  CsvUploadRow,
} from '@ocmgr/core';
import { CsvError, parse } from 'csv-parse/browser/esm/sync';

/** Rows per batch, as the server allows (`import_csv_batch`). */
export const CSV_UPLOAD_ROWS = 1000;
/** Keep batch positions stable on retry. The sender splits oversized batches. */
const BATCH_CELL_BYTES = 512 * 1024;
/** What a browser tab reads into memory at once. */
export const CSV_UPLOAD_MAX_BYTES = 50 * 1024 * 1024;

export interface CsvUploadBatch {
  batchId: string;
  observedAt: string;
  file: string;
  headers: string[];
  rows: string[][];
}

const hex = (buffer: ArrayBuffer) =>
  Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, '0')).join('');

const csvOptions = {
  bom: true,
  skip_empty_lines: true,
  relax_column_count: true,
  relax_quotes: true,
};

function checkHeaders(headers: string[] | undefined): string[] {
  if (!headers?.length) throw new Error('That file has no header row.');
  if (headers.length === 1 && /[;\t|]/.test(headers[0] ?? ''))
    throw new Error(
      'That file does not separate its columns with commas. Save it as comma-separated CSV, then choose it again.',
    );
  if (!CsvUploadHeaders.safeParse(headers).success)
    throw new Error('CSV imports support up to 512 columns and up to 1,000 characters per header.');
  if (new Set(headers).size !== headers.length)
    throw new Error(
      'Repeated header names need distinct names before a column plan can be accepted.',
    );
  return headers;
}

/** A slice ending mid-field can parse as valid CSV. Unless this is the whole
 * file, require the parser to finish the record before the end of its input. */
export async function csvHeader(file: File): Promise<string[]> {
  let size = Math.min(file.size, 65_536);
  for (;;) {
    const atEnd = size === file.size;
    try {
      const text = await file.slice(0, size).text();
      let consumed = 0;
      const [first] = parse(text, {
        ...csvOptions,
        to: 1,
        on_record(record, info) {
          consumed = info.bytes;
          return record;
        },
      });
      if (atEnd || (first && consumed < new TextEncoder().encode(text).byteLength))
        return checkHeaders(first);
    } catch (error) {
      if (atEnd || !(error instanceof CsvError) || error.code !== 'CSV_QUOTE_NOT_CLOSED')
        throw error;
    }
    // Large files can still use the preview's terminal-import instructions.
    // A header alone beyond the browser's entire upload allowance cannot.
    if (size >= CSV_UPLOAD_MAX_BYTES)
      throw new Error('The CSV header exceeds the 50 MB browser read limit.');
    size = Math.min(file.size, size * 2, CSV_UPLOAD_MAX_BYTES);
  }
}

/**
 * The whole file as bounded batches. Batch ids are derived from the file's
 * contents and position, so a retried upload of the same file is recognised
 * as the same batches rather than imported twice.
 */
export async function csvUploadBatches(
  file: File,
  as: string = file.name,
  observedAt = new Date().toISOString(),
): Promise<CsvUploadBatch[]> {
  if (file.size > CSV_UPLOAD_MAX_BYTES)
    throw new Error(
      'This file is larger than 50 MB. Split it into smaller files, or import it at a terminal.',
    );
  if (!CsvUploadFile.safeParse(as).success)
    throw new Error('Use a file name of up to 255 characters without slashes.');
  const bytes = await file.arrayBuffer();
  const records = parse(new TextDecoder().decode(bytes), csvOptions) as string[][];
  const [first, ...data] = records;
  const headers = checkHeaders(first);
  if (data.length === 0) throw new Error('That file has a header row but no data rows.');
  const fileHash = hex(await crypto.subtle.digest('SHA-256', bytes));
  const batches: string[][][] = [];
  let current: string[][] = [];
  let size = 0;
  const encoder = new TextEncoder();
  // The API adds the source UUID. A split batch still has a 64-character ID.
  // With rows: [] the only bytes missing for a batch of one are the row itself.
  const envelope = {
    id: '0'.repeat(36),
    batchId: fileHash,
    observedAt,
    file: as,
    headers,
    rows: [],
    dry_run: false,
  };
  const room = CSV_UPLOAD_MAX_BATCH_BYTES - encoder.encode(JSON.stringify(envelope)).length;
  // The caller saves the source mapping once this returns. Check even the
  // last batch before a malformed row can leave a partial import behind.
  for (const [index, row] of data.entries()) {
    if (!CsvUploadRow.safeParse(row).success)
      throw new Error(
        `CSV data row ${index + 1} exceeds the limit of 512 columns or 100,000 characters per cell.`,
      );
    const rowBytes = row.reduce((total, cell) => total + encoder.encode(cell).length + 8, 0);
    // A byte can expand to six bytes in JSON. Only measure near the limit.
    if (6 * rowBytes + 2 > room && encoder.encode(JSON.stringify(row)).length > room)
      throw new Error(`CSV data row ${index + 1} and the headers exceed the 768 KiB upload limit.`);
    if (
      current.length > 0 &&
      (current.length >= CSV_UPLOAD_ROWS || size + rowBytes > BATCH_CELL_BYTES)
    ) {
      batches.push(current);
      current = [];
      size = 0;
    }
    current.push(row);
    size += rowBytes;
  }
  if (current.length > 0) batches.push(current);
  return Promise.all(
    batches.map(async (rows, index) => ({
      batchId: hex(
        await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${fileHash}:${index}`)),
      ),
      observedAt,
      file: as,
      headers,
      rows,
    })),
  );
}
