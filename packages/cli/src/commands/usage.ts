import { billingFromEnv } from '@ocmgr/auth';
import { getUsage } from '@ocmgr/engine';
import type { Command } from 'commander';
import { openHandles, requireWorkspace } from '../context.js';
import { type GlobalOptions, withOutput } from './shared.js';
export function registerUsage(program: Command) {
  program
    .command('usage')
    .description('This month and last: daily data movement and hosted usage limits')
    .action(
      withOutput(async (out, opts: GlobalOptions) => {
        const h = openHandles();
        try {
          out.result(
            await h.db.tenant(requireWorkspace(opts.workspace), (tx) =>
              getUsage(tx, billingFromEnv().mode),
            ),
          );
        } finally {
          await h.close();
        }
      }),
    );
}
