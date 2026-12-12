import { checkCanaries, rotateMaster, rotateWorkspace } from '@ocmgr/vault';
import type { Command } from 'commander';
import { openHandles, requireWorkspace } from '../context.js';
import { DryRunRollback, type GlobalOptions, isDryRunRollback, withOutput } from './shared.js';
export function registerKeys(program: Command): void {
  const keys = program.command('keys').description('Vault key status and rotation');
  keys
    .command('status')
    .description('Counts and readability by master key ID; no key material')
    .action(
      withOutput(async (out) => {
        const h = openHandles();
        try {
          out.result({ keys: await checkCanaries(h.db) });
        } finally {
          await h.close();
        }
      }),
    );
  keys
    .command('rotate-master')
    .description('Rewrap every workspace DEK under the first configured master key')
    .action(
      withOutput(async (out, opts: GlobalOptions) => {
        const h = openHandles();
        try {
          out.result(await rotateMaster(h.db, undefined, opts.dryRun));
        } finally {
          await h.close();
        }
      }),
    );
  keys
    .command('rotate-workspace [workspaceId]')
    .description('Re-encrypt this workspace with a fresh DEK')
    .action(
      withOutput(async (out, opts: GlobalOptions, workspaceId?: string) => {
        const ws = requireWorkspace(workspaceId ?? opts.workspace);
        const h = openHandles();
        try {
          const result = await h.db
            .tenant(ws, async (tx) => {
              const result = await rotateWorkspace(tx, undefined, opts.dryRun);
              if (opts.dryRun) throw new DryRunRollback(result);
              return result;
            })
            .catch((err: unknown) => {
              if (!isDryRunRollback(err)) throw err;
              return { ...(err.result as object), dryRun: true };
            });
          out.result(result);
        } finally {
          await h.close();
        }
      }),
    );
}
