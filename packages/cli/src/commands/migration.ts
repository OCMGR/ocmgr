import { open, writeFile } from 'node:fs/promises';
import type { TenantTx } from '@ocmgr/db';
import {
  changeMigrationState,
  inspectMigration,
  listMigrationRecords,
  MigrationCutoverInput,
  MigrationDataset,
  MigrationIdInput,
  MigrationInspectInput,
  MigrationRecordsInput,
  MigrationStartRequest,
  MigrationUploadInput,
  migrationCutover,
  migrationReport,
  migrationRuntime,
  migrationStatus,
  openMigrationBundle,
  stageMigrationPage,
} from '@ocmgr/engine';
import type { Command } from 'commander';
import { openHandles, parseJsonFlag, requireWorkspace } from '../context.js';
import { CliError } from '../errors.js';
import { DryRunRollback, type GlobalOptions, isDryRunRollback, withOutput } from './shared.js';

async function jsonFile(path: string, max = 8 * 1024 * 1024): Promise<unknown> {
  const file = await open(path, 'r');
  try {
    if (!(await file.stat()).isFile() || (await file.stat()).size > max)
      throw new CliError('USAGE', 'Input must be a bounded JSON file.');
    const bytes = Buffer.alloc(max + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > max) throw new CliError('USAGE', 'Input file exceeds the upload limit.');
    return parseJsonFlag(bytes.subarray(0, length).toString('utf8'), '--page-file');
  } finally {
    await file.close();
  }
}
async function execute<T>(
  opts: GlobalOptions,
  write: boolean,
  fn: (tx: TenantTx) => Promise<T>,
): Promise<T> {
  const h = openHandles();
  const ws = requireWorkspace(opts.workspace);
  try {
    return await h.db.tenant(ws, async (tx) => {
      const result = await fn(tx);
      if (write && opts.dryRun) throw new DryRunRollback(result);
      return result;
    });
  } catch (e) {
    if (isDryRunRollback<T>(e)) return e.result;
    throw e;
  } finally {
    await h.close();
  }
}
export function registerMigration(program: Command) {
  const command = program
    .command('migration')
    .description('Preserve Common Room history and reconcile an explicit cutover');
  command
    .command('inspect <connectionId>')
    .description('What a Common Room workspace holds, before importing any of it')
    .option('--transport <transport>', 'rest, mcp or bundle', 'rest')
    .option('--bundle <directory>', 'Validate a local migration bundle')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & { transport: string; bundle?: string },
          connectionId: string,
        ) => {
          const h = openHandles();
          const ws = requireWorkspace(opts.workspace);
          try {
            const runtime = migrationRuntime(
              h.db,
              ws,
              process.env.OCMGR_PUBLIC_URL ?? 'http://localhost:3000',
            );
            if (opts.bundle) {
              const source = await openMigrationBundle(opts.bundle);
              await runtime.inspect({
                connectionId,
                transport: 'bundle',
                manifest: source.manifest,
              });
              out.result(await inspectMigration(source, source.manifest.sourceWorkspace));
            } else
              out.result(
                await runtime.inspect(
                  MigrationInspectInput.parse({ connectionId, transport: opts.transport }),
                ),
              );
          } finally {
            await h.close();
          }
        },
      ),
    );
  command
    .command('start')
    .description('Begin a migration run over the named datasets')
    .requiredOption('--input <json>', 'Connection, room ID and authoritative transport per dataset')
    .option('--bundle <directory>', 'Use the validated bundle manifest')
    .action(
      withOutput(async (out, opts: GlobalOptions & { input: string; bundle?: string }) => {
        const raw = parseJsonFlag(opts.input, '--input');
        if (!raw || typeof raw !== 'object' || Array.isArray(raw))
          throw new CliError('USAGE', '--input must be an object.');
        const source = opts.bundle ? await openMigrationBundle(opts.bundle) : undefined;
        const input = MigrationStartRequest.parse({
          ...raw,
          ...(source ? { manifest: source.manifest } : {}),
        });
        const h = openHandles();
        try {
          out.result(
            await migrationRuntime(
              h.db,
              requireWorkspace(opts.workspace),
              process.env.OCMGR_PUBLIC_URL ?? 'http://localhost:3000',
            ).start(input, { dryRun: opts.dryRun === true }),
          );
        } finally {
          await h.close();
        }
      }),
    );
  command
    .command('cutover <id>')
    .description('Prepare, verify or complete an explicit cutover')
    .requiredOption('--input <json>', 'Action prepare, verify or complete; plan and acceptedGaps')
    .action(
      withOutput(async (out, opts: GlobalOptions & { input: string }, id: string) => {
        const raw = parseJsonFlag(opts.input, '--input');
        if (!raw || typeof raw !== 'object' || Array.isArray(raw))
          throw new CliError('USAGE', '--input must be an object.');
        const input = MigrationCutoverInput.parse({ ...raw, id });
        out.result(await execute(opts, true, (tx) => migrationCutover(tx, input)));
      }),
    );
  command
    .command('status <id>')
    .description('How far a migration run has got, dataset by dataset')
    .action(
      withOutput(async (out, opts: GlobalOptions, id: string) => {
        MigrationIdInput.parse({ id });
        out.result(await execute(opts, false, (tx) => migrationStatus(tx, id)));
      }),
    );
  for (const action of ['resume', 'cancel'] as const)
    command
      .command(`${action} <id>`)
      .description(
        action === 'resume'
          ? 'Resume a paused migration run'
          : 'Stop a migration run; its snapshots and history stay',
      )
      .action(
        withOutput(async (out, opts: GlobalOptions, id: string) => {
          MigrationIdInput.parse({ id });
          out.result(await execute(opts, true, (tx) => changeMigrationState(tx, id, action)));
        }),
      );
  command
    .command('report <id>')
    .description('The reconciliation report for a migration run')
    .option('--out <path>', 'Write the reconciliation JSON report (0600)')
    .action(
      withOutput(async (out, opts: GlobalOptions & { out?: string }, id: string) => {
        MigrationIdInput.parse({ id });
        const report = await execute(opts, false, (tx) => migrationReport(tx, id));
        if (opts.out) {
          // A dry run writes nothing, a file included (as `export` does).
          if (opts.dryRun !== true)
            await writeFile(opts.out, `${JSON.stringify(report, null, 2)}\n`, {
              mode: 0o600,
              flag: 'wx',
            });
          out.result({ path: opts.out, report, ...(opts.dryRun === true ? { dryRun: true } : {}) });
        } else out.result(report);
      }),
    );
  command
    .command('records <id>')
    .description('The records a migration run has staged')
    .option('--dataset <dataset>')
    .option('--cursor <id>')
    .option('--limit <n>')
    .option('--include-data', 'Include imported personal source assertions')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            dataset?: string;
            cursor?: string;
            limit?: string;
            includeData?: boolean;
          },
          id: string,
        ) => {
          const input = MigrationRecordsInput.parse({
            id,
            dataset: opts.dataset,
            cursor: opts.cursor,
            limit: opts.limit ? Number(opts.limit) : undefined,
            includeData: opts.includeData,
          });
          out.result(await execute(opts, false, (tx) => listMigrationRecords(tx, input)));
        },
      ),
    );
  command
    .command('stage <id>')
    .description('Stage bundle pages, or one normalized page file')
    .option('--bundle <directory>', 'Stream all remaining bundle pages into temporary staging')
    .option('--dataset <dataset>')
    .option('--cursor <json>', 'Serialized source cursor', 'null')
    .option('--page-file <path>', 'One normalized MigrationPage JSON document')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            bundle?: string;
            dataset?: string;
            cursor: string;
            pageFile?: string;
          },
          id: string,
        ) => {
          MigrationIdInput.parse({ id });
          if (Boolean(opts.bundle) === Boolean(opts.pageFile))
            throw new CliError('USAGE', 'Pass --bundle or --page-file.');
          if (opts.pageFile) {
            const input = MigrationUploadInput.parse({
              id,
              dataset: opts.dataset,
              cursor: parseJsonFlag(opts.cursor, '--cursor'),
              page: await jsonFile(opts.pageFile),
            });
            out.result(await execute(opts, true, (tx) => stageMigrationPage(tx, input)));
            return;
          }
          // The page-file branch checks it through `MigrationUploadInput`; here a
          // misspelled dataset would match no stream and report 0 pages staged.
          if (opts.dataset !== undefined) MigrationDataset.parse(opts.dataset);
          const source = await openMigrationBundle(opts.bundle as string);
          const status = await execute(opts, false, (tx) => migrationStatus(tx, id));
          if (source.manifest.sourceWorkspace !== status.sourceWorkspace)
            throw new CliError('CONFLICT', 'Bundle belongs to a different Common Room workspace.');
          let pages = 0,
            records = 0,
            rejected = 0;
          for (const stream of status.datasets.filter(
            (d) =>
              d.transport === 'bundle' &&
              d.status !== 'complete' &&
              (!opts.dataset || opts.dataset === d.dataset),
          )) {
            const dataset = MigrationDataset.parse(stream.dataset);
            let cursor = stream.cursor;
            const seen = new Set<string>();
            do {
              if (seen.has(JSON.stringify(cursor)))
                throw new CliError('CONNECTOR', 'Bundle cursor repeated.');
              seen.add(JSON.stringify(cursor));
              const page = await source.page(dataset, cursor);
              await execute(opts, true, (tx) =>
                stageMigrationPage(tx, { id, dataset, cursor, page }),
              );
              pages++;
              records += page.records.length;
              rejected += page.rejected;
              cursor = page.nextCursor;
              out.note('Migration bundle page validated', { dataset, pages, records, rejected });
            } while (cursor);
          }
          out.result({ id, pages, records, rejected, dryRun: opts.dryRun === true });
        },
      ),
    );
  command
    .command('run <id>')
    .description('Process staged migration pages')
    .option('--pages <n>', 'Maximum pages to process before returning', '1')
    .action(
      withOutput(async (out, opts: GlobalOptions & { pages: string }, id: string) => {
        MigrationIdInput.parse({ id });
        const count = Number(opts.pages);
        if (!Number.isInteger(count) || count < 1 || count > 10000)
          throw new CliError('USAGE', '--pages must be between 1 and 10000.');
        const h = openHandles();
        try {
          const runtime = migrationRuntime(
            h.db,
            requireWorkspace(opts.workspace),
            process.env.OCMGR_PUBLIC_URL ?? 'http://localhost:3000',
          );
          let result: Awaited<ReturnType<typeof runtime.step>> | undefined;
          let processed = 0;
          for (let n = 0; n < count; n++) {
            result = await runtime.step(id, { dryRun: opts.dryRun === true });
            if (result.status !== 'processed') break;
            processed++;
            if (opts.dryRun) break;
          }
          out.result({ id, processed, result, dryRun: opts.dryRun === true });
        } finally {
          await h.close();
        }
      }),
    );
}
