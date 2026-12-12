import { resolve } from 'node:path';
/**
 * `review list|decide|export-html`.
 *
 * `decide` is the CLI half of the `resolve_review_item` MCP tool and of the
 * `POST /v1/review/{id}:decide`: all three call one engine function, so a
 * decision made by an agent and one made at a terminal produce the same link,
 * the same assertions and the same audit rows (ADR 0019).
 */
import { lockWorkspace } from '@ocmgr/db';
import {
  auditEmailReveal,
  EmailUnmask,
  exportReviewHtml,
  loadReviewQueue,
  type ResolveReviewItemInput,
  type ReviewQueueOptions,
  resolveReviewItem,
  resolveReviewItems,
} from '@ocmgr/engine';
import {
  ResolveReviewItemsInput as BatchInput,
  ResolveReviewItemInput as DecideInput,
  GetReviewQueueInput,
} from '@ocmgr/mcp';
import type { Command } from 'commander';
import { terminalActor } from '../actor.js';
import { databaseUrl, openHandles, requireUuid, requireWorkspace } from '../context.js';
import { CliError } from '../errors.js';
import { relabelAfterChange } from '../worker.js';
import { writePrivateFile } from './private-file.js';
import { type GlobalOptions, withOutput } from './shared.js';

const STATUS_HELP =
  'open = Waiting; skipped = Skipped; accepted = Same person; rejected = Not the same; linked = Merged outside review; stale = No longer likely';
const STATUSES = ['open', 'skipped', 'accepted', 'rejected', 'linked', 'stale'] as const;

export function nonNegativeInt(raw: string | undefined, flag: string, fallback: number): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0)
    throw new CliError('USAGE', `${flag} must be a non-negative integer`);
  return n;
}

export function registerReview(program: Command): void {
  const review = program.command('review').description('The review queue');

  review
    .command('list')
    .description(
      'The review queue as data: side-by-side summaries, breakdown, evidence (emails masked)',
    )
    .option('--status <status>', STATUS_HELP, 'open')
    .option('--min-score <p>', 'Only items scoring at or above this (0–1)', '0')
    .option('--max-score <p>', 'Only items scoring below this (0–1)')
    .option('--connection <id>', 'Either account belongs to this connection')
    .option('--limit <n>', 'At most this many items', '25')
    .option('--offset <n>', 'Skip this many items of the ordering', '0')
    .option('--sort <order>', 'priority (default) or jev, a judgment provider’s probability')
    .option('--unmask <emails>', 'Reveal whole addresses and automatically audit the read')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            status: string;
            minScore: string;
            maxScore?: string;
            connection?: string;
            limit: string;
            offset: string;
            sort?: string;
            unmask?: string;
          },
        ) => {
          const ws = requireWorkspace(opts.workspace);
          const unmask = EmailUnmask.optional().parse(opts.unmask);
          const status = opts.status as (typeof STATUSES)[number];
          if (!STATUSES.includes(status)) {
            throw new CliError('USAGE', `--status must be one of ${STATUSES.join(', ')}`);
          }
          const minScore = Number(opts.minScore);
          if (!Number.isFinite(minScore) || minScore < 0 || minScore > 1) {
            throw new CliError('USAGE', '--min-score must be a number between 0 and 1');
          }
          if (opts.sort !== undefined && opts.sort !== 'priority' && opts.sort !== 'jev') {
            throw new CliError('USAGE', '--sort must be priority or jev');
          }
          const parsed = GetReviewQueueInput.parse({
            ...(opts.maxScore === undefined ? {} : { max_score: Number(opts.maxScore) }),
            ...(opts.connection === undefined ? {} : { connection: opts.connection }),
          });
          const options: ReviewQueueOptions = {
            ...(parsed.max_score === undefined ? {} : { maxScore: parsed.max_score }),
            ...(parsed.connection === undefined ? {} : { connection: parsed.connection }),
            status,
            minScore,
            limit: nonNegativeInt(opts.limit, '--limit', 25),
            offset: nonNegativeInt(opts.offset, '--offset', 0),
            ...(opts.sort === undefined ? {} : { sort: opts.sort }),
            masking: unmask !== 'emails',
          };
          const h = openHandles();
          try {
            out.result(
              await h.db.tenant(ws, async (tx) => {
                const page = await loadReviewQueue(tx, options);
                if (unmask === 'emails')
                  await auditEmailReveal(
                    tx,
                    page.items.flatMap((item) => [item.a.memberId, item.b.memberId]),
                    terminalActor(),
                    'cli',
                  );
                return page;
              }),
            );
          } finally {
            await h.close();
          }
        },
      ),
    );

  review
    .command('decide [reviewItemId]')
    .description(
      'Decide one review item: --merge links the pair (reversible), --not-same writes negative assertions, --skip defers it until the evidence grows',
    )
    .option(
      '--rank <n>',
      'Decide this position in the current open queue (1 = next); positions change after each decision',
    )
    .option('--min-score <p>', 'Queue score floor for --rank (0–1)', '0')
    .option('--connection <id>', 'Queue connection filter for --rank')
    .option('--ids <id,id,…>', 'Decide 1–500 distinct review items as one audit group')
    .option('--merge', 'The two identities are the same person: link them')
    .option('--not-same', 'They are different people: assert it, so no future run links them')
    .option('--skip', 'Not now: defer until the score climbs')
    .option('--reason <text>', 'Why, in your words; stored on the link, assertions and audit row')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            rank?: string;
            minScore: string;
            connection?: string;
            ids?: string;
            merge?: boolean;
            notSame?: boolean;
            skip?: boolean;
            reason?: string;
          },
          reviewItemId?: string,
        ) => {
          const ws = requireWorkspace(opts.workspace);
          if ([reviewItemId, opts.ids, opts.rank].filter((v) => v !== undefined).length !== 1)
            throw new CliError('USAGE', 'Pass one review item id, --ids, or --rank.');
          const rank = opts.rank === undefined ? undefined : nonNegativeInt(opts.rank, '--rank', 1);
          if (rank === 0) throw new CliError('USAGE', '--rank starts at 1.');
          const chosen = (
            [
              ['merge', opts.merge],
              ['not_same', opts.notSame],
              ['skip', opts.skip],
            ] as const
          ).filter(([, on]) => on === true);
          if (chosen.length !== 1) {
            throw new CliError(
              'USAGE',
              'pass exactly one of --merge, --not-same or --skip',
              'e.g. `ocmgr review decide <id> --merge --reason "same person, verified by hand"`',
            );
          }
          const decision = (chosen[0] as [ResolveReviewItemInput['decision'], boolean])[0];
          const raw = {
            decision,
            ...(opts.reason === undefined ? {} : { reason: opts.reason }),
            ...(opts.dryRun === undefined ? {} : { dry_run: opts.dryRun }),
          };
          const input =
            opts.ids === undefined
              ? DecideInput.parse({
                  ...raw,
                  id:
                    rank === undefined
                      ? requireUuid(reviewItemId as string, 'review item id')
                      : '00000000-0000-4000-8000-000000000000',
                })
              : BatchInput.parse({
                  ...raw,
                  ids: opts.ids.split(',').map((id) => requireUuid(id.trim(), 'review item id')),
                });
          const h = openHandles();
          try {
            const engineInput = {
              decision: input.decision,
              actor: terminalActor(),
              ...(input.reason === undefined ? {} : { reason: input.reason }),
              ...(input.dry_run === undefined ? {} : { dryRun: input.dry_run }),
            };
            const result = await h.db.tenant(ws, async (tx) => {
              await lockWorkspace(tx, 'exclusive', 'cli.review.merge');
              if (rank !== undefined && 'id' in input) {
                const queue = GetReviewQueueInput.parse({
                  status: 'open',
                  min_score: Number(opts.minScore),
                  connection: opts.connection,
                  limit: 1,
                });
                const page = await loadReviewQueue(tx, {
                  status: 'open',
                  minScore: queue.min_score ?? 0,
                  ...(queue.connection ? { connection: queue.connection } : {}),
                  limit: 1,
                  offset: rank - 1,
                });
                const item = page.items[0];
                if (!item)
                  throw new CliError(
                    'NOT_FOUND',
                    `No waiting review item at position ${rank}.`,
                    'Run ocmgr review list with the same filters.',
                  );
                input.id = item.id;
              }
              return 'ids' in input
                ? resolveReviewItems(tx, { ...engineInput, ids: input.ids })
                : resolveReviewItem(tx, { ...engineInput, reviewItemId: input.id });
            });
            if (!input.dry_run)
              await relabelAfterChange({
                db: h.db,
                connectionString: databaseUrl(),
                workspaceId: ws,
                memberIds:
                  'memberIdsChanged' in result
                    ? result.memberIdsChanged
                    : result.linkId
                      ? [result.memberId, result.a.memberId, result.b.memberId]
                      : [],
                warn: (m) => out.note(m),
              });
            out.result(input.dry_run ? { ...result, dryRun: true } : result);
          } finally {
            await h.close();
          }
        },
      ),
    );

  review
    .command('export-html')
    .description(
      'Write open review items, best first, to one self-contained HTML file (J/K navigation, masked emails); --json prints the same queue as data',
    )
    .option(
      '--out <file>',
      'HTML file to write; an existing one is refused unless --force',
      'review-queue.html',
    )
    .option('--force', 'Replace an existing --out file (atomically, owner-only)')
    .option('--limit <n>', 'At most this many items (0 = header only)', '500')
    .option('--status <status>', STATUS_HELP, 'open')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & { out: string; limit: string; status: string; force?: boolean },
        ) => {
          const ws = requireWorkspace(opts.workspace);
          const limit = nonNegativeInt(opts.limit, '--limit', 500);
          const status = opts.status as (typeof STATUSES)[number];
          if (!STATUSES.includes(status)) {
            throw new CliError('USAGE', `--status must be one of ${STATUSES.join(', ')}`);
          }
          const options: ReviewQueueOptions = { limit, status };
          const h = openHandles();
          try {
            const { html, queue } = await h.db.tenant(ws, (tx) => exportReviewHtml(tx, options));
            const file = resolve(opts.out);
            // The page carries names, handles and masked addresses — personal
            // data — so it is written the way `export` and `reports run --out`
            // write theirs: owner-only, and never over a file already there
            // unless --force says so (then replaced atomically, still 0600).
            // The default path is fixed, so a second run in the same directory
            // needs --force or another --out.
            if (opts.dryRun !== true)
              await writePrivateFile(file, html, { force: opts.force === true });
            out.note(
              `${queue.items.length} of ${queue.total} ${status} items → ${file}${opts.dryRun === true ? ' (dry run: not written)' : ''}`,
            );
            if (opts.json) {
              out.result({ file, dryRun: opts.dryRun === true, ...queue });
              return;
            }
            out.result({
              file,
              workspaceId: ws,
              status,
              items: queue.items.length,
              total: queue.total,
              limit,
            });
          } finally {
            await h.close();
          }
        },
      ),
    );
}
