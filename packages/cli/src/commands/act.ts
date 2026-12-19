import { readFile } from 'node:fs/promises';
import { ActInput, directContext, TOOL_DEFINITIONS, ToolAccessError } from '@ocmgr/mcp';
import type { Command } from 'commander';
import { terminalActor } from '../actor.js';
import { openHandles, requireWorkspace } from '../context.js';
import { CliError } from '../errors.js';
import { type GlobalOptions, withOutput } from './shared.js';

export function registerAct(program: Command) {
  program
    .command('act')
    .description('Run JavaScript with resolving gateway writes')
    .option('--code <js>', 'Body of an async JavaScript function')
    .option('--file <path>', 'Read the JavaScript body from a local file')
    .option('--continuation <token>', 'Resume with the same code and an opaque continuation token')
    .option('--dry-run', 'Preview gateway calls without forwarding')
    .option('--run-id <id>', 'Link protected operations to a verified workflow run')
    .option('--plan-hash <hash>', 'Enforce the reviewed dry-run plan')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            code?: string;
            file?: string;
            continuation?: string;
            dryRun?: boolean;
            planHash?: string;
            runId?: string;
          },
        ) => {
          if ((opts.code === undefined) === (opts.file === undefined))
            throw new CliError('USAGE', 'Provide exactly one of --code or --file');
          const input = ActInput.parse({
            continuation: opts.continuation,
            dry_run: opts.dryRun,
            plan_hash: opts.planHash,
            run_id: opts.runId,
            code: opts.code ?? (await readFile(opts.file as string, 'utf8')),
          });
          const h = openHandles();
          try {
            const result = await TOOL_DEFINITIONS.act.handler(
              directContext({
                db: h.db,
                workspaceId: requireWorkspace(opts.workspace),
                adminEnabled: true,
                writeEnabled: true,
                actor: terminalActor(),
              }),
              input,
            );
            out.result(result);
            if (result.error) process.exitCode = 2;
          } catch (error) {
            if (error instanceof ToolAccessError) throw new CliError(error.code, error.message);
            throw error;
          } finally {
            await h.close();
          }
        },
      ),
    );
}
