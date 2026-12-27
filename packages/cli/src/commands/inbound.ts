import type { TenantTx } from '@ocmgr/db';
import {
  getInbound,
  INBOUND_MAX_BYTES,
  InboundId,
  InboundQuery,
  intakeRetry,
  listInbound,
  PushSourceData,
  pushSourceData,
  replayInbound,
} from '@ocmgr/engine';
import type { Command } from 'commander';
import { terminalActor } from '../actor.js';
import { databaseUrl, openHandles, requireWorkspace } from '../context.js';
import { isoDate } from '../date-flag.js';
import { submitInbound } from '../worker.js';
import { readJsonFile } from './input-file.js';
import { DryRunRollback, type GlobalOptions, isDryRunRollback, withOutput } from './shared.js';

async function execute<T>(
  opts: GlobalOptions,
  write: boolean,
  fn: (tx: TenantTx) => Promise<T>,
  retryCommit = false,
): Promise<T> {
  const ws = requireWorkspace(opts.workspace);
  const h = openHandles();
  try {
    let value: T;
    try {
      const commit = () =>
        h.db.tenant(ws, async (tx) => {
          const result = await fn(tx);
          if (write && opts.dryRun) throw new DryRunRollback(result);
          return result;
        });
      value = await (retryCommit ? intakeRetry()(commit) : commit());
    } catch (err) {
      if (isDryRunRollback<T>(err)) {
        const { inbound_event_id: _rolledBack, ...preview } = err.result as Record<string, unknown>;
        return { ...preview, dryRun: true } as T;
      }
      throw err;
    }
    if (write && value && typeof value === 'object' && 'inbound_event_id' in value)
      await submitInbound({
        db: h.db,
        ops: h.pool,
        connectionString: databaseUrl(),
        workspaceId: ws,
        id: String(value.inbound_event_id),
      }).catch(() => undefined);
    return value;
  } finally {
    await h.close();
  }
}
export function registerInbound(program: Command): void {
  const inbound = program
    .command('inbound')
    .description('Inbound transport log and replay (14-day retention)');
  inbound
    .command('list')
    .description('The inbound transport log, newest first')
    .option('--connection <id>')
    .option('--status <status>')
    .option('--since <iso>')
    .option('--limit <n>')
    .option('--cursor <cursor>')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            connection?: string;
            status?: string;
            since?: string;
            limit?: string;
            cursor?: string;
          },
        ) => {
          const query = InboundQuery.parse({
            connection: opts.connection,
            status: opts.status,
            since: isoDate(opts.since, '--since'),
            limit: opts.limit === undefined ? undefined : Number(opts.limit),
            cursor: opts.cursor,
          });
          out.result(await execute(opts, false, (tx) => listInbound(tx, query)));
        },
      ),
    );
  inbound
    .command('show <id>')
    .description(
      'One logged inbound event; its payload only with the workspace’s events_include_personal_data opt-in',
    )
    .action(
      withOutput(async (out, opts: GlobalOptions, id: string) => {
        out.result(await execute(opts, false, (tx) => getInbound(tx, InboundId.parse({ id }).id)));
      }),
    );
  inbound
    .command('replay <id>')
    .description('Ingest a logged inbound event again')
    .option('--dry-run')
    .action(
      withOutput(async (out, opts: GlobalOptions, id: string) => {
        out.result(
          await execute(opts, true, (tx) => replayInbound(tx, InboundId.parse({ id }).id)),
        );
      }),
    );
  program
    .command('sources')
    .description('Push data to a generic source')
    .command('push <id>')
    .description(
      'Push JSON to a generic source, or use id manual to add activity (member_id, id, type, title, occurred_at, optional ref)',
    )
    .requiredOption('--file <path>', 'JSON payload file')
    .option(
      '--live',
      'The payload is activity happening now: a tag-filtered routing rule may announce it in a conversation tagged before it arrived. Without it the push is history',
    )
    .option('--dry-run')
    .action(
      withOutput(
        async (out, opts: GlobalOptions & { file: string; live?: boolean }, id: string) => {
          const payload = await readJsonFile(
            opts.file,
            '--file',
            INBOUND_MAX_BYTES,
            'Inbound payload exceeds 1 MiB',
          );
          out.result(
            await execute(
              opts,
              true,
              (tx) =>
                pushSourceData(
                  tx,
                  PushSourceData.parse({ id, payload, ...(opts.live ? { live: true } : {}) }),
                  terminalActor(),
                ),
              true,
            ),
          );
        },
      ),
    );
}
