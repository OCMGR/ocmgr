import { terminalActor } from '../actor.js';
/**
 * `merge list|undo|split` and `audit list` — the unmerge surface at a terminal
 * (ADR 0016).
 *
 * These are the CLI column of the parity matrix for `list_links`,
 * `unmerge_link`, `split_identity` and `list_audit`. Each one is a thin call
 * into the same engine function the MCP tool and the REST route call, so a
 * merge undone by an agent, at a terminal or in the web UI writes the same
 * removal and the same audit row.
 *
 * `--dry-run` on the two writes rolls the transaction back and prints what it
 * would have done, which for an unmerge is the interesting part: whether
 * removing this link actually splits the member or whether other links are
 * still holding it together.
 */

import type { TenantTx } from '@ocmgr/db';
import {
  AuditKind,
  type BulkUnmergeFilter,
  bulkUnmerge,
  encodeCursor,
  type ListLinksOptions,
  listAudit,
  listLinks,
  splitMemberIdentity,
  undoGroup,
  unmergeLink,
} from '@ocmgr/engine';
import { PreviewScopeVersion } from '@ocmgr/mcp';
import type { Command } from 'commander';
import { databaseUrl, openHandles, requireWorkspace } from '../context.js';
import { isoDate } from '../date-flag.js';
import { CliError } from '../errors.js';
import { nonNegativeInt } from '../number-flag.js';
import { relabelAfterChange } from '../worker.js';
import { DryRunRollback, type GlobalOptions, isDryRunRollback, withOutput } from './shared.js';

const ACTORS = ['system', 'user', 'import', 'api', 'operator'] as const;

function actorFlag(raw: string | undefined, flag: string): (typeof ACTORS)[number] | undefined {
  if (raw === undefined) return undefined;
  if (!(ACTORS as readonly string[]).includes(raw)) {
    throw new CliError('USAGE', `${flag} must be one of ${ACTORS.join(', ')}`);
  }
  return raw as (typeof ACTORS)[number];
}

function confidenceFlag(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 1) {
    throw new CliError('USAGE', `${flag} must be a number between 0 and 1`);
  }
  return n;
}

/** Run inside the tenant transaction, rolling back and flagging under `--dry-run`. */
async function write<T extends object>(
  opts: GlobalOptions,
  ws: string,
  fn: (tx: TenantTx) => Promise<T>,
  /**
   * Whose posted cards this change may have made wrong.
   *
   * Run after the transaction commits and never on a dry run: a
   * `route.relabel` naming a member that a rollback un-made would be a job
   * asking about a change that did not happen.
   */
  changed?: (result: T) => readonly (string | undefined)[],
  warn?: (message: string) => void,
): Promise<T & { dryRun?: boolean }> {
  const h = openHandles();
  try {
    const run = () =>
      h.db.tenant(ws, async (tx) => {
        const r = await fn(tx);
        if (opts.dryRun === true) throw new DryRunRollback(r);
        return r;
      });
    try {
      const result = await run();
      if (changed !== undefined) {
        await relabelAfterChange({
          db: h.db,
          connectionString: databaseUrl(),
          workspaceId: ws,
          memberIds: changed(result),
          ...(warn !== undefined ? { warn } : {}),
        });
      }
      return result;
    } catch (err) {
      if (!isDryRunRollback<T>(err)) throw err;
      return { ...err.result, dryRun: true };
    }
  } finally {
    await h.close();
  }
}

export function registerMerge(program: Command): void {
  const merge = program
    .command('merge')
    .description('Merges: audit them, undo one, split an account out');

  merge
    .command('list')
    .description(
      'List merges, weakest first — the order to audit auto-merges in. --created-by system --since <date> is the wrong-merge report',
    )
    .option('--member <memberId>', 'Only the links holding this member together')
    .option('--created-by <actor>', `Only merges by this actor: ${ACTORS.join(', ')}`)
    .option('--method <method>', 'deterministic, probabilistic, manual or import')
    .option('--connection <id>', 'Only merges involving this connection')
    .option('--until <iso>', 'Only merges made at or before this instant')
    .option('--since <iso>', 'Only merges made at or after this instant')
    .option('--max-confidence <p>', 'Only merges at or below this confidence (0–1)')
    .option('--include-removed', 'Also show merges that have already been undone')
    .option('--newest', 'Most recent first instead of weakest first')
    .option('--limit <n>', 'At most this many', '25')
    .option('--offset <n>', 'Skip this many of the ordering', '0')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            member?: string;
            createdBy?: string;
            method?: string;
            connection?: string;
            until?: string;
            since?: string;
            maxConfidence?: string;
            includeRemoved?: boolean;
            newest?: boolean;
            limit: string;
            offset: string;
          },
        ) => {
          const ws = requireWorkspace(opts.workspace);
          const offset = nonNegativeInt(opts.offset, '--offset', 0);
          const options: ListLinksOptions = {
            ...(opts.connection !== undefined ? { connectionId: opts.connection } : {}),
            ...(opts.until !== undefined ? { until: isoDate(opts.until, '--until') } : {}),
            ...(opts.member !== undefined ? { memberId: opts.member } : {}),
            ...(actorFlag(opts.createdBy, '--created-by') !== undefined
              ? { createdBy: opts.createdBy }
              : {}),
            ...(opts.method !== undefined ? { method: opts.method } : {}),
            ...(opts.since !== undefined ? { since: isoDate(opts.since, '--since') } : {}),
            ...(confidenceFlag(opts.maxConfidence, '--max-confidence') !== undefined
              ? { maxConfidence: Number(opts.maxConfidence) }
              : {}),
            ...(opts.includeRemoved === true ? { includeRemoved: true } : {}),
            order: opts.newest === true ? 'newest' : 'weakest',
            limit: nonNegativeInt(opts.limit, '--limit', 25),
            // The engine pages on an opaque cursor; `--offset` is the terminal's
            // idiom for the same thing. Use `encodeCursor`: a plain
            // `base64url(String(offset))` would be refused as an invalid cursor
            // for every `--offset` above 0.
            ...(offset > 0 ? { cursor: encodeCursor(offset) } : {}),
          };
          const h = openHandles();
          try {
            out.result(await h.db.tenant(ws, (tx) => listLinks(tx, options)));
          } finally {
            await h.close();
          }
        },
      ),
    );

  merge
    .command('undo <linkId>')
    .description(
      'Undo one merge: remove the link and re-split whatever the remaining links no longer hold together',
    )
    .requiredOption('--reason <text>', 'Why; required for every undo and stored in the audit')
    .option(
      '--allow-relink',
      'Leave the pair open to being merged again. By default an undo that separates two accounts also records that they are not the same person, so the next match run does not re-create it',
    )
    .option(
      '--force',
      'Undo a merge somebody pinned. Needs --reason: a pin is a person’s decision and the audit row has to say why it was overruled',
    )
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & { reason?: string; allowRelink?: boolean; force?: boolean },
          linkId: string,
        ) => {
          if (!opts.reason?.trim()) throw new CliError('USAGE', 'Undo needs a non-empty --reason.');
          const ws = requireWorkspace(opts.workspace);
          out.result(
            await write(
              opts,
              ws,
              (tx) =>
                unmergeLink(tx, linkId, {
                  by: terminalActor(),
                  ...(opts.reason !== undefined ? { reason: opts.reason } : {}),
                  ...(opts.allowRelink === true ? { allowRelink: true } : {}),
                  ...(opts.force === true ? { allowPinned: true } : {}),
                }),
              (r) => [r.memberId, ...r.members],
              (m) => out.note(m),
            ),
          );
        },
      ),
    );

  merge
    .command('split <identityId>')
    .description(
      'Pull one account out of its member, removing every open link touching it in a single action',
    )
    .option('--reason <text>', 'Why; stored on the audit row')
    .option(
      '--never-again',
      'Also assert this account is not any of its former siblings, so no future run re-proposes them',
    )
    .option(
      '--force',
      'Remove pinned merges too. Needs --reason: a pin is a person’s decision and the audit row has to say why it was overruled',
    )
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & { reason?: string; neverAgain?: boolean; force?: boolean },
          identityId: string,
        ) => {
          const ws = requireWorkspace(opts.workspace);
          out.result(
            await write(
              opts,
              ws,
              (tx) =>
                splitMemberIdentity(tx, identityId, {
                  by: terminalActor(),
                  ...(opts.reason !== undefined ? { reason: opts.reason } : {}),
                  ...(opts.neverAgain === true ? { neverAgain: true } : {}),
                  ...(opts.force === true ? { allowPinned: true } : {}),
                }),
              (r) => r.members,
              (m) => out.note(m),
            ),
          );
        },
      ),
    );

  merge
    .command('bulk-undo')
    .description(
      'Undo every merge a filter selects, as one action that can itself be undone. Run it with --dry-run first',
    )
    .option('--member <memberId>', 'Only the merges holding this member together')
    .option(
      '--connection <id>',
      'Only merges with an account from this connection on either side — how "undo what that import merged" is spelled',
    )
    .option('--created-by <actor>', `Only merges by this actor: ${ACTORS.join(', ')}`)
    .option('--method <method>', 'deterministic, probabilistic, manual or import')
    .option('--since <iso>', 'Only merges made at or after this instant')
    .option('--until <iso>', 'Only merges made at or before this instant')
    .option('--max-confidence <p>', 'Only merges at or below this confidence (0–1)')
    .requiredOption(
      '--reason <text>',
      'Why. Required: the audit trail’s answer to "why is this community suddenly bigger" must not be blank',
    )
    .option(
      '--allow-relink',
      'Leave every separated pair open to being merged again, instead of recording that they are not the same people',
    )
    .option(
      '--force',
      'Include merges somebody pinned. Off by default: a filter that happens to catch one leaves it alone and counts it',
    )
    .option(
      '--scope-version <digest>',
      'Require the same removable links as the dry run. Also pass its --until',
    )
    .option('--preview <n>', 'Rows of preview to print', '25')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            member?: string;
            connection?: string;
            createdBy?: string;
            method?: string;
            since?: string;
            until?: string;
            maxConfidence?: string;
            reason: string;
            allowRelink?: boolean;
            force?: boolean;
            preview: string;
            scopeVersion?: string;
          },
        ) => {
          const ws = requireWorkspace(opts.workspace);
          const filter: BulkUnmergeFilter = {
            ...(opts.member !== undefined ? { memberId: opts.member } : {}),
            ...(opts.connection !== undefined ? { connectionId: opts.connection } : {}),
            ...(actorFlag(opts.createdBy, '--created-by') !== undefined
              ? { createdBy: opts.createdBy }
              : {}),
            ...(opts.method !== undefined ? { method: opts.method } : {}),
            ...(opts.since !== undefined ? { since: isoDate(opts.since, '--since') } : {}),
            ...(opts.until !== undefined ? { until: isoDate(opts.until, '--until') } : {}),
            ...(confidenceFlag(opts.maxConfidence, '--max-confidence') !== undefined
              ? { maxConfidence: Number(opts.maxConfidence) }
              : {}),
          };
          if (Object.keys(filter).length === 0) {
            throw new CliError(
              'USAGE',
              'bulk-undo needs at least one filter',
              'An empty filter would undo every merge in the workspace. Start with `--created-by system --since <date>`, and add `--dry-run`.',
            );
          }
          /*
           * `--dry-run` is honoured by the engine rather than by rolling a
           * transaction back, unlike the two writes above it. A bulk undo's
           * dry run is a *selection*, not a rehearsal: it writes nothing at
           * all. The optional version checks the removable links again.
           */
          out.result(
            await write(
              opts,
              ws,
              (tx) =>
                bulkUnmerge(tx, {
                  ...(opts.scopeVersion !== undefined
                    ? { scopeVersion: PreviewScopeVersion.parse(opts.scopeVersion) }
                    : {}),
                  filter,
                  by: terminalActor(),
                  reason: opts.reason,
                  dryRun: opts.dryRun === true,
                  previewLimit: nonNegativeInt(opts.preview, '--preview', 25),
                  ...(opts.allowRelink === true ? { allowRelink: true } : {}),
                  ...(opts.force === true ? { allowPinned: true } : {}),
                }),
              (r) => r.members,
              (m) => out.note(m),
            ),
          );
        },
      ),
    );

  const audit = program.command('audit').description('The audit trail');

  audit
    .command('undo <groupId>')
    .description(
      'Put back everything one bulk action did, by the id it returned. The reversal is itself undoable',
    )
    .option('--reason <text>', 'Why the batch is being reversed; stored on every row this writes')
    .option(
      '--allow-relink',
      'Only when reversing an action that added merges: leave the pairs open rather than recording that they are not the same people',
    )
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & { reason?: string; allowRelink?: boolean },
          groupId: string,
        ) => {
          const ws = requireWorkspace(opts.workspace);
          out.result(
            await write(
              opts,
              ws,
              (tx) =>
                undoGroup(tx, groupId, {
                  by: terminalActor(),
                  ...(opts.reason !== undefined ? { reason: opts.reason } : {}),
                  ...(opts.allowRelink === true ? { allowRelink: true } : {}),
                }),
              (r) => r.members,
              (m) => out.note(m),
            ),
          );
        },
      ),
    );

  audit
    .command('list')
    .description('Every change recorded, newest first: what happened, who did it and why')
    .option('--kind <kind>', 'merges, undone, splits, erasure-refusals')
    .option('--action <action>', 'link.added, link.removed, member.merged, identity.split, …')
    .option('--actor-type <actor>', `Only what this kind of actor did: ${ACTORS.join(', ')}`)
    .option('--since <iso>', 'Only events at or after this instant')
    .option('--limit <n>', 'At most this many', '25')
    .option('--offset <n>', 'Skip this many of the ordering', '0')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            kind?: string;
            action?: string;
            actorType?: string;
            since?: string;
            limit: string;
            offset: string;
          },
        ) => {
          const ws = requireWorkspace(opts.workspace);
          const offset = nonNegativeInt(opts.offset, '--offset', 0);
          const actorType = actorFlag(opts.actorType, '--actor-type');
          const h = openHandles();
          try {
            out.result(
              await h.db.tenant(ws, (tx) =>
                listAudit(tx, {
                  ...(opts.kind ? { kind: AuditKind.parse(opts.kind) } : {}),
                  ...(opts.action !== undefined ? { action: opts.action } : {}),
                  ...(actorType !== undefined ? { actorType } : {}),
                  ...(opts.since !== undefined ? { since: isoDate(opts.since, '--since') } : {}),
                  limit: nonNegativeInt(opts.limit, '--limit', 25),
                  ...(offset > 0 ? { cursor: encodeCursor(offset) } : {}),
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
