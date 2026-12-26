import { readFile } from 'node:fs/promises';
import { connectorForConnection } from '@ocmgr/connectors';
import type { TenantTx } from '@ocmgr/db';
import {
  ConfigurePresenceInput,
  configurePresence,
  getPresenceSummary,
  importSlackAnalytics,
  ListPresenceInput,
  listPresence,
  PresenceWindowInput,
  PushPresenceInput,
  presenceExportChunks,
  pushPresence,
  syncPresence,
} from '@ocmgr/engine';
import type { Command } from 'commander';
import { terminalActor } from '../actor.js';
import { openHandles, parseJsonFlag, requireWorkspace } from '../context.js';
import { writeExportOutput } from './export-output.js';
import { DryRunRollback, type GlobalOptions, isDryRunRollback, withOutput } from './shared.js';

async function execute<T>(opts: GlobalOptions, write: boolean, fn: (tx: TenantTx) => Promise<T>) {
  const h = openHandles();
  try {
    return await h.db.tenant(requireWorkspace(opts.workspace), async (tx) => {
      const result = await fn(tx);
      if (write && opts.dryRun) throw new DryRunRollback(result);
      return result;
    });
  } catch (error) {
    if (isDryRunRollback<T>(error)) return error.result;
    throw error;
  } finally {
    await h.close();
  }
}
export function registerPresence(program: Command) {
  const p = program
    .command('presence')
    .description('Observed community visits, separate from contribution activity');
  for (const command of ['summary', 'export'] as const) {
    const c = p
      .command(command)
      .description(
        command === 'summary'
          ? 'Observed visitors, stickiness and workspace-wide cohorts'
          : 'Export observed presence as CSV; names only, no emails',
      )
      .option('--connection <id>')
      .option('--from <date>')
      .option('--to <date>')
      .option('--include-team');
    if (command === 'export') c.requiredOption('--out <file>', 'Write a new CSV file');
    c.action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            connection?: string;
            from?: string;
            to?: string;
            includeTeam?: boolean;
            out?: string;
          },
        ) => {
          const input = PresenceWindowInput.parse({
            connectionId: opts.connection,
            from: opts.from,
            to: opts.to,
            includeTeam: opts.includeTeam,
          });
          if (command === 'summary') {
            out.result(await execute(opts, false, (tx) => getPresenceSummary(tx, input)));
            return;
          }
          const h = openHandles();
          try {
            const ws = requireWorkspace(opts.workspace);
            const { rows } = await writeExportOutput(
              presenceExportChunks((fn) => h.db.tenant(ws, fn), input, ws),
              out,
              {
                ...(opts.out === undefined ? {} : { file: opts.out }),
                dryRun: opts.dryRun === true,
              },
            );
            out.result({ path: opts.out, rows, ...(opts.dryRun ? { dryRun: true } : {}) });
          } finally {
            await h.close();
          }
        },
      ),
    );
  }
  p.command('configure <connectionId>')
    .description('Switch presence collection on or off for one connection')
    .option('--host <hostname>', 'Exact community host for PostHog')
    .option('--disable', 'Pause collection')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & { host?: string; disable?: boolean },
          connectionId: string,
        ) => {
          out.result(
            await execute(opts, true, (tx) =>
              configurePresence(
                tx,
                ConfigurePresenceInput.parse({
                  connectionId,
                  enabled: !opts.disable,
                  ...(opts.host ? { host: opts.host } : {}),
                }),
                terminalActor(),
              ),
            ),
          );
        },
      ),
    );
  p.command('push <connectionId>')
    .description('Upload a file of daily presence records for one connection')
    .requiredOption('--file <path>', 'JSON array of at most 1,000 daily presence records')
    .action(
      withOutput(async (out, opts: GlobalOptions & { file: string }, connectionId: string) => {
        const input = PushPresenceInput.parse({
          connectionId,
          records: parseJsonFlag(await readFile(opts.file, 'utf8'), '--file'),
        });
        out.result(await execute(opts, true, (tx) => pushPresence(tx, input)));
      }),
    );
  p.command('list')
    .description('Observed presence days, by connection or member')
    .option('--connection <id>')
    .option('--member <id>')
    .option('--from <date>')
    .option('--to <date>')
    .option('--quiet')
    .option('--include-team')
    .option('--min-days <n>', 'Minimum observed days', '1')
    .option('--limit <n>', 'Page size', '25')
    .option('--cursor <token>')
    .option('--by <group>', 'day or person', 'day')
    .option('--sort <sort>', 'last_seen, days or contributions', 'last_seen')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            connection?: string;
            member?: string;
            from?: string;
            to?: string;
            quiet?: boolean;
            includeTeam?: boolean;
            minDays: string;
            limit: string;
            cursor?: string;
            by: string;
            sort: string;
          },
        ) => {
          const input = ListPresenceInput.parse({
            connectionId: opts.connection,
            memberId: opts.member,
            from: opts.from,
            to: opts.to,
            quiet: opts.quiet ?? false,
            includeTeam: opts.includeTeam ?? false,
            minDays: Number(opts.minDays),
            limit: Number(opts.limit),
            cursor: opts.cursor,
            by: opts.by,
            sort: opts.sort,
          });
          out.result(await execute(opts, false, (tx) => listPresence(tx, input)));
        },
      ),
    );
  p.command('import-slack-analytics <connectionId>')
    .description(
      "Turn Slack's member analytics CSV (Admin → Analytics → Members → Export) into presence for the connection's existing accounts",
    )
    .requiredOption('--file <path>', 'The exported CSV; any path at a terminal')
    .requiredOption('--from <date>', 'First UTC day the export covers (YYYY-MM-DD)')
    .requiredOption('--to <date>', 'Last UTC day the export covers (YYYY-MM-DD)')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & { file: string; from: string; to: string },
          connectionId: string,
        ) => {
          const h = openHandles();
          try {
            const workspaceId = requireWorkspace(opts.workspace);
            const result = await importSlackAnalytics((fn) => h.db.tenant(workspaceId, fn), {
              connectionId,
              file: opts.file,
              from: opts.from,
              to: opts.to,
              dry_run: opts.dryRun ?? false,
            });
            // On stderr as well as in the result: an undercount nobody reads
            // is a scorecard that is quietly wrong.
            for (const warning of result.warnings) out.note(`warning: ${warning}`);
            out.result(result);
          } finally {
            await h.close();
          }
        },
      ),
    );
  p.command('sync <connectionId>')
    .description('One Discourse presence page; repeat until complete')
    .action(
      withOutput(async (out, opts: GlobalOptions, connectionId: string) => {
        const h = openHandles();
        try {
          out.result(
            await syncPresence(
              h.db,
              requireWorkspace(opts.workspace),
              connectionId,
              { connectorFor: connectorForConnection },
              opts.dryRun ?? false,
            ),
          );
        } finally {
          await h.close();
        }
      }),
    );
}
