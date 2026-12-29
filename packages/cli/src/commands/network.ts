import { NetworkEvidenceQuery, NetworkQuery } from '@ocmgr/core';
import { communityNetwork, networkEvidence } from '@ocmgr/engine';
import type { Command } from 'commander';
import { openHandles, requireWorkspace } from '../context.js';
import { isoDate } from '../date-flag.js';
import { type GlobalOptions, withOutput } from './shared.js';

interface Options extends GlobalOptions {
  since?: string;
  until?: string;
  connections?: string;
  kinds?: string;
  includeTeam?: boolean;
  rankBy?: string;
  limit?: string;
  member?: string;
  peer?: string;
  cursor?: string;
}
export function registerNetwork(program: Command) {
  const network = program
    .command('network')
    .description('Community reply connections, bridges and source evidence');
  const options = (command: Command) =>
    command
      .option('--since <iso>', 'UTC interval start (default: 90 days ago)')
      .option('--until <iso>', 'Exclusive UTC interval end (default: now)')
      .option('--connections <ids>', 'Comma-separated source connection IDs')
      .option('--kinds <kinds>', 'Comma-separated reply,root_response,answer')
      .option('--include-team', 'Include staff at both ends')
      .option('--rank-by <metric>', 'connections or bridges')
      .option('--limit <n>', 'Display/page size, up to 200');
  const input = (opts: Options) => ({
    since: isoDate(opts.since, '--since'),
    until: isoDate(opts.until, '--until'),
    connectionIds: opts.connections?.split(',').map((entry) => entry.trim()),
    kinds: opts.kinds?.split(',').map((entry) => entry.trim()),
    includeTeam: opts.includeTeam === true,
    rankBy: opts.rankBy,
    limit: opts.limit === undefined ? undefined : Number(opts.limit),
  });
  options(
    network.command('graph').description('Rank connected members and show their interaction graph'),
  ).action(
    withOutput(async (out, opts: Options) => {
      const validated = NetworkQuery.parse(input(opts));
      const h = openHandles();
      try {
        out.result(
          await h.db.tenant(requireWorkspace(opts.workspace), (tx) =>
            communityNetwork(tx, validated),
          ),
        );
      } finally {
        await h.close();
      }
    }),
  );
  options(
    network
      .command('evidence')
      .description('Page a member’s relationship evidence, optionally for one peer'),
  )
    .requiredOption('--member <id>', 'Member ID')
    .option('--peer <id>', 'Optional peer member ID')
    .option('--cursor <id>', 'Next page cursor')
    .action(
      withOutput(async (out, opts: Options) => {
        const validated = NetworkEvidenceQuery.parse({
          ...input(opts),
          memberId: opts.member,
          peerId: opts.peer,
          cursor: opts.cursor,
        });
        const h = openHandles();
        try {
          out.result(
            await h.db.tenant(requireWorkspace(opts.workspace), (tx) =>
              networkEvidence(tx, validated),
            ),
          );
        } finally {
          await h.close();
        }
      }),
    );
}
