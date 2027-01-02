import { checkData } from '@ocmgr/engine';
import {
  DbStatementsInput,
  dbStatementsAccess,
  directContext,
  ResetDbStatementsInput,
  TOOL_DEFINITIONS,
} from '@ocmgr/mcp';
import type { Command } from 'commander';
import { terminalActor } from '../actor.js';
import { openHandles, requireWorkspace } from '../context.js';
import { type GlobalOptions, withOutput } from './shared.js';

export function registerDb(program: Command): void {
  const database = program.command('db').description('Instance database diagnostics');
  database
    .command('check')
    .description('Does what this workspace stores still add up? Every rule, read only')
    .action(
      withOutput(async (out, opts: GlobalOptions) => {
        const workspaceId = requireWorkspace(opts.workspace);
        const h = openHandles();
        try {
          // Row versions correlate the two daily passes. Only key kinds belong in CLI output.
          const rules = (await checkData(h.db, workspaceId)).map((finding) =>
            finding.rule === 'key_counts_add_up'
              ? { ...finding, ids: [...new Set(finding.ids.map((id) => id.split(':')[0]))] }
              : finding,
          );
          const broken = rules.filter((rule) => rule.broken !== 0);
          out.result({ ok: broken.length === 0, rules });
          if (out.json) return;
          for (const { rule, says, broken: count, ids } of broken)
            out.note(
              count === null
                ? `${rule}: not known, because it ran out of time or matching keys are being rebuilt.`
                : `${rule}: ${count} break it. ${says} ${ids.slice(0, 10).join(', ')}`,
            );
          if (broken.some((rule) => rule.broken !== null))
            out.note(
              'Work that is still in progress can break a rule for a moment. Run this again in a few minutes: what is still listed is a fault. After an upgrade or `ocmgr match`, run `ocmgr profiles rebuild` first if records_match_accounts or organisations_have_the_right_people is listed.',
            );
        } finally {
          await h.close();
        }
      }),
    );
  const statements = database
    .command('statements')
    .description('Query statistics for this database (admin operator)')
    .option('--top <n>', 'Maximum statements (default 20, max 100)')
    .option('--sort <sort>', 'total (default), mean or calls')
    .option('--min-calls <n>', 'Minimum calls')
    .action(
      withOutput(
        async (out, opts: GlobalOptions & { top?: string; sort?: string; minCalls?: string }) => {
          const input = DbStatementsInput.parse({
            top: opts.top === undefined ? undefined : Number(opts.top),
            sort: opts.sort,
            minCalls: opts.minCalls === undefined ? undefined : Number(opts.minCalls),
          });
          const h = openHandles();
          try {
            out.result(await dbStatementsAccess(h.pool).get(input));
          } finally {
            await h.close();
          }
        },
      ),
    );
  statements
    .command('reset')
    .description('Clear query statistics only; no community data is changed')
    .requiredOption('--yes', 'Confirm resetting statistics for this database only')
    .action(
      withOutput(async (out, opts: GlobalOptions & { yes?: boolean }) => {
        const input = ResetDbStatementsInput.parse({ confirm: opts.yes });
        const workspaceId = requireWorkspace(opts.workspace);
        if (opts.dryRun) {
          out.result({
            dryRun: true,
            message: 'Would clear query statistics only; no community data would change.',
          });
          return;
        }
        const h = openHandles();
        try {
          const ctx = directContext({
            db: h.db,
            workspaceId,
            adminEnabled: true,
            writeEnabled: true,
            instanceOperator: true,
            actor: terminalActor(opts.actor),
            surface: 'cli',
            dbStatements: dbStatementsAccess(h.pool),
          });
          out.result(await TOOL_DEFINITIONS.reset_db_statements.handler(ctx, input));
        } finally {
          await h.close();
        }
      }),
    );
}
