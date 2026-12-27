import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { inspectCsvUpload, readHeader, scanRows } from '@ocmgr/connector-csv';
import { mapCsvUpload, proposeCsvMapping } from '@ocmgr/connectors';
import { CSV_UPLOAD_MAX_BATCH_BYTES, sendCsvUploadBatch } from '@ocmgr/core';
import { CSV_UPLOAD_ROWS, importCsvBatch } from '@ocmgr/engine';
import type { Command } from 'commander';
import { z } from 'zod';
import { terminalActor } from '../actor.js';
import { databaseUrl, openHandles, parseJsonFlag, requireWorkspace } from '../context.js';
import { CliError } from '../errors.js';
import { submitInbound } from '../worker.js';
import { DryRunRollback, type GlobalOptions, isDryRunRollback, withOutput } from './shared.js';

/** Batching target. JSON escaping can still require splitting a batch. */
const BATCH_CELL_BYTES = 512 * 1024;

const StringArray = z.array(z.string());

function parseStringArray(raw: string, flag: string): string[] {
  const parsed = StringArray.safeParse(parseJsonFlag(raw, flag));
  if (!parsed.success)
    throw new CliError('USAGE', `${flag} must be a JSON array of strings, such as '["Email"]'.`);
  return parsed.data;
}

function parseRows(raw: string): string[][] {
  const parsed = z.array(StringArray).safeParse(parseJsonFlag(raw, '--rows'));
  if (!parsed.success)
    throw new CliError(
      'USAGE',
      `--rows must be a JSON array of rows, each an array of strings, such as '[["ada@example.com"]]'.`,
    );
  return parsed.data;
}

export function registerCsvUpload(program: Command) {
  const csv = program.command('csv').description('Propose columns or upload CSV rows');
  csv
    .command('propose')
    .description(
      'Suggest a CSV columns plan from headers and optional sample rows without importing',
    )
    .requiredOption('--file <path>', 'Local CSV file; a name only when --headers is supplied')
    .option('--delimiter <char>', 'Field separator; \\t for a TSV', ',')
    .option('--headers <json>', 'JSON array of headers instead of reading the file')
    .option(
      '--rows <json>',
      'Sample rows as JSON (defaults to the first 20 file rows, or none with --headers)',
    )
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            file: string;
            headers?: string;
            rows?: string;
            delimiter: string;
          },
        ) => {
          const options = {
            delimiter: opts.delimiter === '\\t' ? '\t' : opts.delimiter,
            relaxColumnCount: true,
          };
          const headers = opts.headers
            ? parseStringArray(opts.headers, '--headers')
            : await readHeader(opts.file, options);
          if (!headers) throw new CliError('USAGE', 'The CSV has no header row.');
          const rows = opts.rows === undefined ? [] : parseRows(opts.rows);
          if (!opts.headers && opts.rows === undefined)
            for await (const row of scanRows(opts.file, options)) {
              rows.push(row);
              if (rows.length === 20) break;
            }
          out.result(
            proposeCsvMapping({
              file: basename(opts.file),
              headers,
              rows,
            }),
          );
        },
      ),
    );
  csv
    .command('import <connectionId>')
    .description(
      'Send a local CSV to a CSV source created with browserUpload, in bounded batches that are queued for import',
    )
    .requiredOption('--file <path>', 'The CSV on this machine')
    .option('--delimiter <char>', 'Field separator; \\t for a TSV', ',')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & { file: string; delimiter: string },
          connectionId: string,
        ) => {
          const delimiter = opts.delimiter === '\\t' ? '\t' : opts.delimiter;
          const options = { delimiter, relaxColumnCount: true };
          const { headers, fileHash, largestRow } = await inspectCsvUpload(opts.file, options);
          if (!headers) throw new CliError('USAGE', `${basename(opts.file)} has no header row.`);
          const upload = {
            id: connectionId,
            observedAt: new Date().toISOString(),
            file: basename(opts.file),
            headers,
          };
          // A batch can split down to one row. Every batch ID has the same
          // encoded length as the file hash, including after a split.
          const overhead = Buffer.byteLength(
            JSON.stringify({ ...upload, batchId: fileHash, rows: [] }),
          );
          if (largestRow && overhead + largestRow.bytes > CSV_UPLOAD_MAX_BATCH_BYTES)
            throw new CliError(
              'USAGE',
              `CSV record ${largestRow.record} cannot fit in a single upload batch.`,
              `Reduce the row or header size to fit the ${CSV_UPLOAD_MAX_BATCH_BYTES / 1024} KiB limit including JSON encoding.`,
            );
          const workspace = requireWorkspace(opts.workspace);
          const h = openHandles();
          const receipts: unknown[] = [];
          let rows = 0;
          let accounts = 0;
          let index = 0;
          const send = async (batch: string[][]) => {
            const batchId = createHash('sha256').update(`${fileHash}:${index}`).digest('hex');
            index += 1;
            await sendCsvUploadBatch(batch, batchId, async (part, id) => {
              const input = { ...upload, batchId: id, rows: part };
              const receipt = await h.db
                .tenant(workspace, async (tx) => {
                  const result = await importCsvBatch(tx, input, terminalActor(), mapCsvUpload);
                  if (opts.dryRun) throw new DryRunRollback(result);
                  return result;
                })
                .catch((error: unknown) => {
                  if (isDryRunRollback(error))
                    return error.result as Awaited<ReturnType<typeof importCsvBatch>>;
                  throw error;
                });
              rows += receipt.rows;
              accounts += receipt.accounts;
              if (opts.dryRun) {
                const { inbound_event_id: _rolledBack, ...preview } = receipt;
                receipts.push({ ...preview, dryRun: true });
              } else {
                receipts.push(receipt);
                if (!receipt.inbound_event_id) throw new Error('CSV import returned no receipt');
                await submitInbound({
                  db: h.db,
                  ops: h.pool,
                  connectionString: databaseUrl(),
                  workspaceId: workspace,
                  id: receipt.inbound_event_id,
                }).catch(() => undefined);
              }
              const outcome = receipt.duplicate
                ? 'already imported from this file'
                : opts.dryRun
                  ? 'would be queued (dry run)'
                  : 'queued';
              out.note(`batch ${receipts.length}: ${receipt.rows} rows ${outcome}`);
            });
          };
          try {
            let batch: string[][] = [];
            let bytes = 0;
            for await (const row of scanRows(opts.file, options)) {
              const size = row.reduce((total, cell) => total + Buffer.byteLength(cell) + 8, 0);
              if (
                batch.length > 0 &&
                (batch.length >= CSV_UPLOAD_ROWS || bytes + size > BATCH_CELL_BYTES)
              ) {
                await send(batch);
                batch = [];
                bytes = 0;
              }
              batch.push(row);
              bytes += size;
            }
            if (batch.length > 0) await send(batch);
            if (receipts.length === 0)
              throw new CliError(
                'USAGE',
                `${basename(opts.file)} has a header row and no rows under it; nothing was queued.`,
              );
            out.result({
              file: basename(opts.file),
              batches: receipts.length,
              rows,
              accounts,
              receipts,
              ...(opts.dryRun
                ? { dryRun: true }
                : {
                    processing:
                      'Queued for asynchronous processing. A running worker processes rows now or on its next sweep (about a minute). Paused sources wait until resumed. Check ocmgr inbound list --connection ' +
                      connectionId,
                  }),
            });
          } finally {
            await h.close();
          }
        },
      ),
    );
}
