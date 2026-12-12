import { readFile } from 'node:fs/promises';
import { connectorForConnection, credentialsFor } from '@ocmgr/connectors';
import {
  EvaluateToneInput,
  evaluateTone,
  parseToneLabels,
  ToneSummaryInput,
  toneSummary,
} from '@ocmgr/engine';
import type { Command } from 'commander';
import { openHandles, requireWorkspace } from '../context.js';
import { type GlobalOptions, withOutput } from './shared.js';

export function registerTone(program: Command) {
  const tone = program.command('tone').description('Thread tone, without storing message words');
  tone
    .command('eval')
    .description('Measure thread tone on a labelled event sample')
    .requiredOption('--connection <id>', 'Source connection to re-read')
    .requiredOption('--labels <csv>', 'CSV file with event_id,label columns (no words)')
    .option('--dry-run', 'List selected event IDs without any source or provider calls')
    .option('--provider <name>', 'configured or gated deterministic fake', 'configured')
    .option('--max-calls <n>', 'Maximum provider calls this evaluation', '40')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            connection: string;
            labels: string;
            dryRun?: boolean;
            provider: string;
            maxCalls: string;
          },
        ) => {
          const input = EvaluateToneInput.parse({
            connection: opts.connection,
            labels: parseToneLabels(await readFile(opts.labels, 'utf8')),
            dryRun: opts.dryRun === true,
            provider: opts.provider,
            maxCalls: Number(opts.maxCalls),
          });
          const h = openHandles();
          try {
            out.result(
              await evaluateTone(h.db, requireWorkspace(opts.workspace), input, {
                connectorFor: connectorForConnection,
                credentialsFor,
              }),
            );
          } finally {
            await h.close();
          }
        },
      ),
    );
  tone
    .command('summary')
    .description('Thread tone in a segment or organisation')
    .option('--segment <id>', 'Segment id or name')
    .option('--organisation <id>', 'Organisation id or key')
    .option('--days <n>', 'Window in days', '30')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & { segment?: string; organisation?: string; days: string },
        ) => {
          const input = ToneSummaryInput.parse({
            segment: opts.segment,
            organisation: opts.organisation,
            days: Number(opts.days),
          });
          const ws = requireWorkspace(opts.workspace);
          const h = openHandles();
          try {
            out.result(await h.db.tenant(ws, (tx) => toneSummary(tx, input)));
          } finally {
            await h.close();
          }
        },
      ),
    );
}
