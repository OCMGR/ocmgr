import {
  EvaluateJudgmentInput,
  evaluateJudgment,
  JudgmentProviderUnavailableError,
  listJudgments,
} from '@ocmgr/engine';
import type { Command } from 'commander';
import { openHandles, requireWorkspace } from '../context.js';
import { CliError } from '../errors.js';
import { positiveInt } from '../number-flag.js';
import { type GlobalOptions, withOutput } from './shared.js';

/** The flag each input field is typed as, for a refusal to name. */
const EVAL_FLAGS: Record<string, string> = {
  humans: '--fixture',
  seed: '--seed',
  noise: '--noise',
  limit: '--limit',
  maxCalls: '--max-calls',
  provider: '--provider',
};

/**
 * `ocmgr judgment …` — the instance judgment provider (ADR 0035).
 *
 * These have their own group because giving `match` subcommands would stop
 * `ocmgr match` being a leaf command. The parity matrix walks leaves, so the
 * whole-workspace matcher run would drop out of the command list, taking with
 * it the `CLI_WITHOUT_TOOL` entry that records
 * *why* it has no tool. A group beside `ocmgr enrichment` costs a word and
 * keeps both.
 */
export function registerJudgment(program: Command) {
  const judgment = program
    .command('judgment')
    .description('Measure and read the instance judgment provider (nothing acts on one yet)');

  judgment
    .command('eval')
    .description('Calibration table for the judgment provider, over decisions or the fixture')
    .option(
      '--fixture [humans]',
      'Use the synthetic community instead of this workspace’s decisions',
    )
    .option('--seed <seed>', 'Fixture seed', '7')
    .option('--noise <level>', 'Fixture noise: low, medium or high', 'medium')
    .option('--limit <n>', 'Labelled pairs to evaluate', '300')
    .option('--max-calls <n>', 'Provider calls this run may make (fifteen pairs each)', '40')
    .option('--provider <name>', 'configured (default) or fake, the deterministic stand-in')
    .option('--refresh', 'Ask again where a stored answer still matches the evidence')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            fixture?: string | boolean;
            seed: string;
            noise: string;
            limit: string;
            maxCalls: string;
            provider?: string;
            refresh?: boolean;
          },
        ) => {
          const humans =
            typeof opts.fixture === 'string' && opts.fixture !== '' ? Number(opts.fixture) : 20000;
          const parsed = EvaluateJudgmentInput.safeParse({
            source: opts.fixture === undefined ? 'decisions' : 'fixture',
            ...(opts.fixture === undefined ? {} : { humans, seed: opts.seed, noise: opts.noise }),
            limit: Number(opts.limit),
            maxCalls: Number(opts.maxCalls),
            ...(opts.provider === undefined ? {} : { provider: opts.provider }),
            ...(opts.refresh === undefined ? {} : { refresh: opts.refresh }),
          });
          if (!parsed.success)
            throw new CliError(
              'USAGE',
              parsed.error.issues
                .map((issue) => {
                  const field = String(issue.path[0]);
                  return `${EVAL_FLAGS[field] ?? field}: ${issue.message}`;
                })
                .join('; '),
              undefined,
              parsed.error.issues,
            );
          const input = parsed.data;
          const ws = requireWorkspace(opts.workspace);
          /*
           * The write is on the far side of somebody else's network.
           * `sink verify`, `sink test` and `sink backfill` print what they would
           * do under `--dry-run` and talk to nobody, for the reason AGENTS.md
           * gives: no transaction
           * here can roll back a request that already left the building. This
           * one sends a customer's members to a third party and spends a unit
           * of their monthly cap per call, so it keeps the same promise.
           */
          if (opts.dryRun === true) {
            out.result({
              dryRun: true,
              source: input.source,
              provider: input.provider,
              pairs: input.limit,
              maxCalls: input.maxCalls,
              wouldSend:
                'Up to this many calls to the configured judgment provider, fifteen pairs in each, ' +
                'each spending one unit of the monthly cap. Nothing was sent and nothing was spent.',
            });
            return;
          }
          const h = openHandles();
          try {
            const report = await evaluateJudgment(h.db, ws, input);
            out.note(
              'Measurement only: nothing in this release acts on a judgment. A bucket with few pairs in it says nothing.',
              { pairs: report.pairs, judged: report.judged, calls: report.calls },
            );
            out.result(report);
          } catch (error) {
            if (error instanceof JudgmentProviderUnavailableError) {
              throw new CliError(
                'CONFIG',
                error.message,
                'See https://ocmgr.com/docs/members/matching-rules.',
              );
            }
            throw error;
          } finally {
            await h.close();
          }
        },
      ),
    );

  judgment
    .command('list')
    .description('Shadow judgments about a pair or an identity, newest first')
    .option('--pair <id...>', 'Both identity ids of one pair')
    .option('--identity <id>', 'Every judgment touching this identity')
    .option('--limit <n>', 'Rows', '25')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & { pair?: string[]; identity?: string; limit: string },
        ) => {
          if (opts.pair !== undefined && opts.pair.length !== 2) {
            throw new CliError('USAGE', '--pair takes exactly two identity ids.');
          }
          // Checked here as `list_judgments` checks it: `--limit abc` would
          // reach the query as LIMIT NaN and return a DATABASE failure.
          const limit = positiveInt(opts.limit, '--limit') as number;
          const h = openHandles();
          const ws = requireWorkspace(opts.workspace);
          try {
            out.result(
              await h.db.tenant(ws, (tx) =>
                listJudgments(tx, {
                  ...(opts.pair === undefined
                    ? {}
                    : { pair: [opts.pair[0] as string, opts.pair[1] as string] as const }),
                  ...(opts.identity === undefined ? {} : { identityId: opts.identity }),
                  limit,
                }),
              ),
            );
          } finally {
            await h.close();
          }
        },
      ),
    );
}
