import { DigestInput } from '@ocmgr/engine';
import { directContext, TOOL_DEFINITIONS } from '@ocmgr/mcp';
import type { Command } from 'commander';
import { terminalActor } from '../actor.js';
import { openHandles, requireWorkspace } from '../context.js';
import { type GlobalOptions, withOutput } from './shared.js';

export function registerDigest(program: Command) {
  program
    .command('digest')
    .description('Needs-you queue and community KPIs over closed UTC periods')
    .option('--period <period>', 'week, 28d or quarter (default: week)')
    .option('--sections <sections>', 'Comma-separated needs_you,kpis (default: both)')
    .option('--format <format>', 'json or text (default: json)')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & { period?: string; sections?: string; format?: string },
        ) => {
          const input = DigestInput.parse({
            period: opts.period,
            sections: opts.sections?.split(','),
            format: opts.format,
          });
          const h = openHandles();
          try {
            const result = await TOOL_DEFINITIONS.get_digest.handler(
              directContext({
                db: h.db,
                workspaceId: requireWorkspace(opts.workspace),
                actor: terminalActor(),
              }),
              input,
            );
            out.result(!out.json && result.text !== undefined ? result.text : result);
          } finally {
            await h.close();
          }
        },
      ),
    );
}
