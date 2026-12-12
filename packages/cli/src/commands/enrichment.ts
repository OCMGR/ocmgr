import {
  EnrichInput,
  enrichMember,
  enrichmentCandidates,
  enrichmentProjection,
  getEnrichmentUsage,
  recordEnrichmentCheck,
} from '@ocmgr/engine';
import type { Command } from 'commander';
import { openHandles, requireWorkspace } from '../context.js';
import { CliError } from '../errors.js';
import { type GlobalOptions, withOutput } from './shared.js';
export function registerEnrichment(program: Command) {
  program
    .command('enrich [id]')
    .description('Enrich one member using your capped provider account')
    .option('--all', 'Explicitly process multiple members')
    .option('--limit <n>', 'Maximum members for --all (required)')
    .action(
      withOutput(
        async (out, opts: GlobalOptions & { all?: boolean; limit?: string }, id?: string) => {
          if (Boolean(id) === Boolean(opts.all))
            throw new CliError('USAGE', 'Pass a member id, or --all --limit N.');
          const limit = opts.limit === undefined ? undefined : Number(opts.limit);
          if (opts.all && (!Number.isInteger(limit) || !limit || limit < 1 || limit > 10000))
            throw new CliError('USAGE', '--all requires --limit between 1 and 10000.');
          if (id) EnrichInput.parse({ id });
          const h = openHandles(),
            ws = requireWorkspace(opts.workspace);
          try {
            const ids = id
              ? [id]
              : await h.db.tenant(ws, (tx) => enrichmentCandidates(tx, limit as number));
            const { projected } = await h.db.tenant(ws, (tx) => enrichmentProjection(tx, ids));
            out.note(
              'Maximum additional provider calls; actual charges depend on your provider contract. Cached results cost no calls.',
              { members: ids.length, providers: projected },
            );
            if (opts.dryRun) {
              out.result({ dryRun: true, members: ids.length, projected });
              return;
            }
            const results = [];
            for (const memberId of ids) {
              // A small per-provider pacing wait is represented as busy by the engine.
              // The CLI may retry it; the worker uses the durable next-attempt time.
              let result = await enrichMember(h.db, ws, memberId, { manual: true });
              for (let attempt = 0; result.status === 'busy' && attempt < 3; attempt++) {
                const seconds = result.retryAfterSeconds ?? 1;
                if (seconds > 60) break;
                await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
                result = await enrichMember(h.db, ws, memberId, { manual: true });
              }
              // So the next `--all` run offers the members this one did not.
              if (!id && result.status !== 'busy')
                await h.db.tenant(ws, (tx) => recordEnrichmentCheck(tx, memberId, result.status));
              results.push(result);
            }
            out.result(id ? results[0] : { projected, results });
          } finally {
            await h.close();
          }
        },
      ),
    );
  program
    .command('enrichment')
    .description('BYO enrichment configuration and usage')
    .command('usage')
    .description('BYO enrichment reserved calls and owner-set caps this month, by provider')
    .action(
      withOutput(async (out, opts: GlobalOptions) => {
        const h = openHandles();
        try {
          out.result(
            await h.db.tenant(requireWorkspace(opts.workspace), (tx) => getEnrichmentUsage(tx)),
          );
        } finally {
          await h.close();
        }
      }),
    );
}
