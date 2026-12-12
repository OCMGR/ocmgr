import { readFile } from 'node:fs/promises';
import { directContext, ExploreInput, TOOL_DEFINITIONS, ToolAccessError } from '@ocmgr/mcp';
import type { Command } from 'commander';
import { terminalActor } from '../actor.js';
import { openHandles, requireWorkspace } from '../context.js';
import { CliError } from '../errors.js';
import { type GlobalOptions, withOutput } from './shared.js';

export function registerExplore(program: Command) {
  program
    .command('explore')
    .description('Explore community data with read-only JavaScript')
    .option('--code <js>', 'Body of an async JavaScript function')
    .option('--file <path>', 'Read the JavaScript body from a local file')
    .option('--continuation <token>', 'Resume with the same code and an opaque continuation token')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & { code?: string; file?: string; continuation?: string },
        ) => {
          if ((opts.code === undefined) === (opts.file === undefined))
            throw new CliError('USAGE', 'Provide exactly one of --code or --file');
          const input = ExploreInput.parse({
            continuation: opts.continuation,
            code: opts.code ?? (await readFile(opts.file as string, 'utf8')),
          });
          const h = openHandles();
          try {
            const result = await TOOL_DEFINITIONS.explore.handler(
              directContext({
                db: h.db,
                workspaceId: requireWorkspace(opts.workspace),
                adminEnabled: true,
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
