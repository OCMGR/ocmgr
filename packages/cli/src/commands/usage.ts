import { getUsage } from '@ocmgr/engine';
import type { Command } from 'commander';
import { openHandles, requireWorkspace } from '../context.js';
import { isHosted } from '../runtime-env.js';
import { type GlobalOptions, withOutput } from './shared.js';
export function registerUsage(program: Command) {
  program
    .command('usage')
    .description('This month and last: events in and out for each day')
    .action(
      withOutput(async (out, opts: GlobalOptions) => {
        const h = openHandles();
        try {
          out.result(
            await h.db.tenant(requireWorkspace(opts.workspace), (tx) => getUsage(tx, isHosted())),
          );
        } finally {
          await h.close();
        }
      }),
    );
}
