import { readFile, stat } from 'node:fs/promises';
import { importSlackExportBatch, SlackExportBatch } from '@ocmgr/engine';
import type { Command } from 'commander';
import { terminalActor } from '../actor.js';
import { openHandles, requireWorkspace } from '../context.js';
import { DryRunRollback, type GlobalOptions, isDryRunRollback, withOutput } from './shared.js';

export function registerSlackExport(program: Command) {
  program
    .command('slack-export')
    .description('Import Slack history from bounded JSON batches')
    .command('import <connectionId>')
    .description('Durably queue one bounded Slack export batch as historical data')
    .requiredOption(
      '--batch <file>',
      'JSON batch with batchId, observedAt, kind and records; see the Slack export guide',
    )
    .action(
      withOutput(async (out, opts: GlobalOptions & { batch: string }, connectionId: string) => {
        if ((await stat(opts.batch)).size > 768 * 1024)
          throw new Error('Split the export into batches smaller than 768 KiB.');
        const input = SlackExportBatch.parse({
          ...JSON.parse(await readFile(opts.batch, 'utf8')),
          id: connectionId,
        });
        const h = openHandles();
        try {
          out.result(
            await h.db.tenant(requireWorkspace(opts.workspace), async (tx) => {
              const receipt = await importSlackExportBatch(tx, input, terminalActor());
              if (opts.dryRun)
                throw new DryRunRollback({ duplicate: receipt.duplicate, dryRun: true });
              return receipt;
            }),
          );
        } catch (error) {
          if (isDryRunRollback(error)) out.result(error.result);
          else throw error;
        } finally {
          await h.close();
        }
      }),
    );
}
