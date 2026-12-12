import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { readHeader, scanRows } from '@ocmgr/connector-csv';
import { mapCsvUpload, proposeCsvMapping } from '@ocmgr/connectors';
import { sendCsvUploadBatch } from '@ocmgr/core';
import { CSV_UPLOAD_ROWS, importCsvBatch } from '@ocmgr/engine';
import type { Command } from 'commander';
import { terminalActor } from '../actor.js';
import { databaseUrl, openHandles, requireWorkspace } from '../context.js';
import { CliError } from '../errors.js';
import { submitInbound } from '../worker.js';
import { DryRunRollback, type GlobalOptions, isDryRunRollback, withOutput } from './shared.js';

/** Under the 768 KiB batch cap once JSON quoting is added. */
const BATCH_CELL_BYTES = 512 * 1024;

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
    .option('--rows <json>', 'JSON array of sample rows', '[]')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & { file: string; headers?: string; rows: string; delimiter: string },
        ) => {
          const options = {
            delimiter: opts.delimiter === '\\t' ? '\t' : opts.delimiter,
            relaxColumnCount: true,
          };
          const headers = opts.headers
            ? JSON.parse(opts.headers)
            : await readHeader(opts.file, options);
          if (!headers) throw new CliError('USAGE', 'The CSV has no header row.');
          const rows: string[][] = opts.headers ? JSON.parse(opts.rows) : [];
          if (!opts.headers)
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
          const headers = await readHeader(opts.file, options);
          if (!headers) throw new Error(`${basename(opts.file)} has no header row.`);
          const fileHash = createHash('sha256')
            .update(await readFile(opts.file))
            .digest('hex');
          const observedAt = new Date().toISOString();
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
              const input = {
                id: connectionId,
                batchId: id,
                observedAt,
                file: basename(opts.file),
                headers,
                rows: part,
              };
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
              out.note(
                `batch ${receipts.length}: ${receipt.rows} rows ${opts.dryRun ? 'would be queued (dry run)' : 'queued'}`,
              );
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
