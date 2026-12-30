import type { SegmentFilter } from '@ocmgr/core';
/**
 * `tags`, `segments` and `custom-fields`: the CLI half of the label tools
 * (ADR 0019 — nothing is tool-only, and nothing is web-only).
 *
 * Tags and segments are addressed by name here, not by id, because that is what
 * a person at a terminal has: `ocmgr tags add <member> champion`. The
 * engine resolves a uuid too, so a script that kept an id keeps working.
 *
 * Every mutating command honours `--dry-run` the same way the rest of the CLI
 * does: the real work, in a transaction that is rolled back, so the counts are
 * real and nothing is written.
 */
import { lockWorkspace } from '@ocmgr/db';
import {
  addToSegment,
  archiveCustomField,
  BULK_MEMBER_LIMIT,
  BulkLimitError,
  CUSTOM_FIELD_VALUE_TYPES,
  classifyError,
  communityMoveCounts,
  createSegment,
  createTag,
  deleteTag,
  getSegment,
  listCustomFields,
  listSegments,
  listTags,
  previewSegment,
  refreshSegment,
  removeFromSegment,
  type SegmentDefinition,
  type SegmentStatusDef,
  segmentFieldCatalogue,
  segmentHistoryFor,
  segmentStatus,
  setCustomField,
  setOrganisationCustomField,
  tagMember,
  tagMembers,
  updateCustomField,
  updateSegment,
  updateTag,
} from '@ocmgr/engine';
import { SEGMENT_FIELD_GROUPS, SegmentHistoryInput, UpdateCustomFieldInput } from '@ocmgr/mcp';
import type { Command } from 'commander';
import { terminalActor } from '../actor.js';
import { databaseUrl, openHandles, parseJsonFlag, requireWorkspace } from '../context.js';
import { isoDate } from '../date-flag.js';
import { CliError } from '../errors.js';
import { positiveInt } from '../number-flag.js';
import type { Output } from '../output.js';
import { submitSegmentRefresh } from '../worker.js';
import { memberSelectionFlags, selectedMembers, selectionBatches } from './member-selection.js';
import type { ExportFilterOptions } from './read.js';
import { DryRunRollback, type GlobalOptions, isDryRunRollback, withOutput } from './shared.js';

/** Run a mutation, rolling it back under `--dry-run` but keeping its result. */
async function write<T extends object>(
  workspaceId: string,
  dryRun: boolean,
  fn: (
    tx: Parameters<Parameters<ReturnType<typeof openHandles>['db']['tenant']>[1]>[0],
  ) => Promise<T>,
): Promise<T & { dryRun?: boolean }> {
  const h = openHandles();
  try {
    try {
      return await h.db.tenant(workspaceId, async (tx) => {
        const result = await fn(tx);
        if (dryRun) throw new DryRunRollback(result);
        return result;
      });
    } catch (err) {
      if (!isDryRunRollback<T>(err)) throw err;
      return { ...err.result, dryRun: true };
    }
  } finally {
    await h.close();
  }
}

async function read<T>(
  workspaceId: string,
  fn: (
    tx: Parameters<Parameters<ReturnType<typeof openHandles>['db']['tenant']>[1]>[0],
  ) => Promise<T>,
): Promise<T> {
  const h = openHandles();
  try {
    return await h.db.tenant(workspaceId, fn);
  } finally {
    await h.close();
  }
}

/**
 * After a save commits, send `segment.refresh` for whatever it deferred (a
 * filter saved on a community over `INLINE_MEMBER_LIMIT`, a team-domain
 * change), so the segment is walked now rather than at the hourly sweep. With
 * no worker alive nothing would walk it at all, so say so and name the command
 * that does it here. Never fails the save: it has committed.
 */
export async function queueDeferredSegments(
  out: Output,
  workspaceId: string,
  segmentId?: string,
): Promise<void> {
  const h = openHandles();
  try {
    const { queued, segmentIds } = await submitSegmentRefresh({
      db: h.db,
      connectionString: databaseUrl(),
      ops: h.pool,
      workspaceId,
      segmentId,
    });
    if (segmentIds.length === 0) return;
    const n = `${segmentIds.length} segment${segmentIds.length === 1 ? '' : 's'}`;
    out.note(
      queued
        ? `segments: queued a full walk of ${n}; a worker is evaluating it now.`
        : `segments: ${n} still need a full walk and no worker is running, so membership stays incomplete until one does. Run ocmgr segments refresh ${segmentIds[0]} to walk it now, or start ocmgr worker.`,
    );
  } catch (err) {
    out.note(
      `warning: could not queue a segment refresh (${classifyError(err).message}); the hourly sweep will walk it.`,
    );
  } finally {
    await h.close();
  }
}

export function registerLabels(program: Command): void {
  registerTags(program);
  registerSegments(program);
  registerCustomFields(program);
}

function registerTags(program: Command): void {
  const tags = program
    .command('tags')
    .description('Tags: the community’s own labels on people (never matching signals)');

  tags
    .command('list')
    .description('Every tag, with how many members carry it')
    .option('--query <text>', 'Only tags whose name contains this text')
    .option('--include-archived', 'Include archived tags and their dates')
    .option('--include-deleted', 'Alias for --include-archived')
    .option('--limit <n>', 'Page size (default 25, max 200)')
    .option('--cursor <cursor>', 'Continue from a previous page (opaque)')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            query?: string;
            includeDeleted?: boolean;
            includeArchived?: boolean;
            limit?: string;
            cursor?: string;
          },
        ) => {
          const ws = requireWorkspace(opts.workspace);
          const limit = positiveInt(opts.limit, '--limit');
          out.result(
            await read(ws, (tx) =>
              listTags(tx, {
                ...(opts.query !== undefined ? { query: opts.query } : {}),
                ...(opts.includeDeleted === true || opts.includeArchived === true
                  ? { includeDeleted: true }
                  : {}),
                ...(limit !== undefined ? { limit } : {}),
                ...(opts.cursor !== undefined ? { cursor: opts.cursor } : {}),
              }),
            ),
          );
        },
      ),
    );

  tags
    .command('create <name>')
    .description('Define a tag (an existing name returns that tag, rather than a second one)')
    .option('--description <text>', 'What the tag is for')
    .action(
      withOutput(async (out, opts: GlobalOptions & { description?: string }, name: string) => {
        const ws = requireWorkspace(opts.workspace);
        out.result(
          await write(ws, opts.dryRun === true, (tx) =>
            createTag(tx, {
              name,
              ...(opts.description !== undefined ? { description: opts.description } : {}),
              actor: terminalActor(),
            }),
          ),
        );
      }),
    );

  tags
    .command('add <memberId> <tag>')
    .description('Put a tag on a member; an unused name creates the tag')
    .action(
      withOutput(async (out, opts: GlobalOptions, memberId: string, tag: string) => {
        const ws = requireWorkspace(opts.workspace);
        out.result(
          await write(ws, opts.dryRun === true, (tx) =>
            tagMember(tx, { memberId, tag, actor: terminalActor() }),
          ),
        );
      }),
    );

  tags
    .command('update <tag>')
    .option('--expected <json>', 'Require these fields to still match before saving')
    .description('Rename a tag or change its description ("team" cannot be renamed)')
    .option('--name <name>', 'The new name; everybody who carries it keeps it')
    .option('--description <text>', 'What the tag is for')
    .action(
      withOutput(
        async (out, opts: GlobalOptions & { name?: string; description?: string }, tag: string) => {
          const ws = requireWorkspace(opts.workspace);
          if (opts.name === undefined && opts.description === undefined) {
            throw new CliError('USAGE', 'give --name, --description, or both');
          }
          out.result(
            await write(ws, opts.dryRun === true, (tx) =>
              updateTag(tx, {
                expected: opts.expectedFields,
                tag,
                ...(opts.name !== undefined ? { name: opts.name } : {}),
                ...(opts.description !== undefined ? { description: opts.description } : {}),
                actor: terminalActor(),
              }),
            ),
          );
        },
      ),
    );

  memberSelectionFlags(tags.command('bulk <tag> [memberId...]'))
    .description(
      'Tag selected members or remove a tag with --remove (up to 10,000; one audit row per member)',
    )
    .option('--remove', 'Take the tag off rather than putting it on')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & ExportFilterOptions & { remove?: boolean; all?: boolean },
          tag: string,
          memberIds: string[] = [],
        ) => {
          const ws = requireWorkspace(opts.workspace);
          out.result(
            await write(ws, opts.dryRun === true, async (tx) => {
              const selected = await selectedMembers(tx, memberIds, opts);
              const batches = [];
              for (const ids of selectionBatches(selected))
                batches.push(
                  await tagMembers(tx, {
                    memberIds: ids,
                    tag,
                    remove: opts.remove === true,
                    actor: terminalActor(),
                  }),
                );
              return batches.length === 1
                ? { ...batches[0], selected: selected.length }
                : { selected: selected.length, batches };
            }),
          );
        },
      ),
    );

  tags
    .command('remove <memberId> <tag>')
    .description('Take a tag off a member; the tag itself stays defined')
    .action(
      withOutput(async (out, opts: GlobalOptions, memberId: string, tag: string) => {
        const ws = requireWorkspace(opts.workspace);
        out.result(
          await write(ws, opts.dryRun === true, (tx) =>
            tagMembers(tx, {
              memberIds: [memberId],
              tag,
              remove: true,
              actor: terminalActor(),
            }).then((result) => ({
              memberId: result.memberIds[0],
              tagId: result.tagId,
              name: result.name,
              removed: result.changed > 0,
            })),
          ),
        );
      }),
    );

  tags
    .command('delete <tag>')
    .option('--dry-run', 'Preview affected people, organisations and segments without archiving')
    .description('Archive a tag: the assignments go, the record that it existed stays')
    .action(
      withOutput(async (out, opts: GlobalOptions, tag: string) => {
        const ws = requireWorkspace(opts.workspace);
        out.result(
          await write(ws, opts.dryRun === true, (tx) =>
            deleteTag(tx, { tag, actor: terminalActor(), dryRun: opts.dryRun === true }),
          ),
        );
      }),
    );
}

/**
 * `--filter '<json>'` into a filter tree.
 *
 * Parsed as JSON here and validated by the language itself down in the engine,
 * which is what makes a mistake `USAGE` naming the path — `all[1].op` — rather
 * than a stack trace or, worse, a segment that matches nobody. `filterFlag` in
 * `routing.ts` is the same shape for the same reason.
 */
function filterFlag(raw: string | undefined): SegmentFilter | undefined {
  const parsed = parseJsonFlag(raw, '--filter');
  if (parsed === undefined) return undefined;
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new CliError(
      'USAGE',
      '--filter must be a JSON object',
      'For example: --filter \'{"all":[{"field":"contact.tags","op":"any_of","value":["champion"]}]}\'. Run `ocmgr segments fields` for the fields and operators.',
    );
  }
  return parsed as SegmentFilter;
}

/**
 * `--statuses '<json>'` into a status vocabulary (ADR 0036): a list of
 * `{key, label, tone}`. Parsed here, validated by the engine, which names the
 * entry that is wrong.
 */
function statusesFlag(raw: string | undefined): SegmentStatusDef[] | undefined {
  const parsed = parseJsonFlag(raw, '--statuses');
  if (parsed === undefined) return undefined;
  if (!Array.isArray(parsed)) {
    throw new CliError(
      'USAGE',
      '--statuses must be a JSON list',
      'For example: --statuses \'[{"key":"contacted","label":"Contacted","tone":"accent"}]\'. Tones: accent, healthy, danger, muted.',
    );
  }
  return parsed as SegmentStatusDef[];
}

/** `--filter-tag a --filter-tag b`, `--query`, `--filter '<json>'`, … into a saved filter. */
function definitionFrom(opts: {
  query?: string;
  company?: string;
  seenSince?: string;
  filterTag?: string[];
  filter?: string;
}): SegmentDefinition | undefined {
  const filter = filterFlag(opts.filter);
  // Saved filters also accept legacy dates that can name a different instant.
  const activeSince = isoDate(opts.seenSince, '--seen-since');
  const definition: SegmentDefinition = {
    ...(filter !== undefined ? { filter } : {}),
    ...(opts.query !== undefined ? { query: opts.query } : {}),
    ...(opts.company !== undefined ? { company: opts.company } : {}),
    ...(activeSince !== undefined ? { activeSince } : {}),
    ...(opts.filterTag !== undefined && opts.filterTag.length > 0 ? { tags: opts.filterTag } : {}),
  };
  return Object.keys(definition).length === 0 ? undefined : definition;
}

function registerSegments(program: Command): void {
  const segments = program
    .command('segments')
    .description('Segments: a saved filter plus the people somebody added by hand');

  segments
    .command('list')
    .description('Every segment, with its membership, its last seven days and when it was walked')
    .option('--pinned', 'Only segments pinned to Home')
    .option('--query <text>', 'Only segments whose name contains this text')
    .option('--limit <n>', 'Page size (default 25, max 200)')
    .option('--cursor <cursor>', 'Continue from a previous page (opaque)')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            query?: string;
            limit?: string;
            cursor?: string;
            pinned?: boolean;
          },
        ) => {
          const ws = requireWorkspace(opts.workspace);
          const limit = positiveInt(opts.limit, '--limit');
          out.result(
            await read(ws, (tx) =>
              listSegments(tx, {
                ...(opts.pinned === undefined ? {} : { pinned: opts.pinned }),
                ...(opts.query !== undefined ? { query: opts.query } : {}),
                ...(limit !== undefined ? { limit } : {}),
                ...(opts.cursor !== undefined ? { cursor: opts.cursor } : {}),
              }),
            ),
          );
        },
      ),
    );

  segments
    .command('status <segment>')
    .description(
      'One segment with its saved filter evaluated: who is in it, and how they got there',
    )
    .action(
      withOutput(async (out, opts: GlobalOptions, segment: string) => {
        const ws = requireWorkspace(opts.workspace);
        out.result(await read(ws, (tx) => segmentStatus(tx, segment)));
      }),
    );

  segments
    .command('status-add <segment> <key> <label>')
    .description('Append a status without replacing existing statuses or their automatic filters')
    .option('--tone <tone>', 'accent, healthy, danger or muted', 'muted')
    .option('--filter <json>', 'Assign this status automatically when this filter matches')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & { tone: string; filter?: string },
          segment: string,
          key: string,
          label: string,
        ) => {
          const statuses =
            statusesFlag(
              JSON.stringify([
                {
                  key,
                  label,
                  tone: opts.tone,
                  ...(opts.filter ? { filter: filterFlag(opts.filter) } : {}),
                },
              ]),
            ) ?? [];
          const appended = statuses[0];
          if (!appended) throw new Error('No status supplied');
          out.result(
            await write(requireWorkspace(opts.workspace), opts.dryRun === true, async (tx) => {
              await lockWorkspace(tx, 'exclusive', 'cli.segment.refresh');
              return updateSegment(tx, {
                segment,
                appendStatus: appended,
                actor: terminalActor(),
              });
            }),
          );
        },
      ),
    );

  segments
    .command('fields')
    .description('Every field a filter may name, with the operators each one takes')
    .option('--group <group>', 'Only contact, activity or organisation fields')
    .action(
      withOutput(async (out, opts: GlobalOptions & { group?: string }) => {
        const ws = requireWorkspace(opts.workspace);
        // Refused as `list_segment_fields` refuses it: a misspelled group
        // would filter to nothing, which reads as "this workspace has no fields".
        const group = oneOf(
          opts.group === 'organization' ? 'organisation' : opts.group,
          '--group',
          SEGMENT_FIELD_GROUPS,
        );
        const { fields, ...vocabulary } = await read(ws, (tx) => segmentFieldCatalogue(tx));
        out.result({
          ...vocabulary,
          fields: group === undefined ? fields : fields.filter((f) => f.group === group),
        });
      }),
    );

  segments
    .command('preview')
    .description('Who a filter would select, without saving it')
    .requiredOption('--filter <json>', 'The filter tree; see `ocmgr segments fields`')
    .option('--team', 'Include staff in the preview')
    .option('--no-team', 'Exclude staff from the preview (default)')
    .action(
      withOutput(async (out, opts: GlobalOptions & { filter: string; team?: boolean }) => {
        const ws = requireWorkspace(opts.workspace);
        const filter = filterFlag(opts.filter) as SegmentFilter;
        out.result(
          await read(ws, (tx) =>
            previewSegment(tx, Object.keys(filter).length === 0 ? {} : { filter }, {
              team: opts.team === true,
            }),
          ),
        );
      }),
    );

  segments
    .command('create <name>')
    .description('Save an audience: a filter, an explicit list, or both')
    .option('--description <text>', 'What the segment is for')
    .option('--filter <json>', 'Filter: a filter tree; see `ocmgr segments fields`')
    .option('--query <text>', 'Filter: free text over name, handle, company and email')
    .option('--company <name>', 'Filter: members whose golden record names this company')
    .option('--seen-since <date>', 'Filter: members seen at or after this date')
    .option('--filter-tag <tag...>', 'Filter: members carrying at least one of these tags')
    .option(
      '--statuses <json>',
      'A status vocabulary: a list of {key, label, tone, filter?} (filter assigns this status automatically), at most eight; tones accent, healthy, danger, muted',
    )
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            description?: string;
            filter?: string;
            query?: string;
            company?: string;
            seenSince?: string;
            filterTag?: string[];
            statuses?: string;
          },
          name: string,
        ) => {
          const ws = requireWorkspace(opts.workspace);
          const definition = definitionFrom(opts);
          const statuses = statusesFlag(opts.statuses);
          const saved = await write(ws, opts.dryRun === true, (tx) =>
            createSegment(tx, {
              name,
              ...(opts.description !== undefined ? { description: opts.description } : {}),
              ...(definition !== undefined ? { definition } : {}),
              ...(statuses !== undefined ? { statuses } : {}),
              actor: terminalActor(),
            }).then(async (created) => {
              if (!created.created)
                out.note(
                  `Segment "${name}" already exists; reused it. Submitted filters, description and statuses were not applied. Use ocmgr segments update "${name}" to change it.`,
                );
              return { ...(await segmentStatus(tx, created.id)), created: created.created };
            }),
          );
          out.result(saved);
          if (opts.dryRun !== true) await queueDeferredSegments(out, ws);
        },
      ),
    );

  segments
    .command('update <segment>')
    .option('--expected <json>', 'Require these fields to still match before saving')
    .option('--pin', 'Pin to Home (at most six segments)')
    .option('--unpin', 'Remove from Home')
    .description('Rename a segment, describe it, or rewrite its saved filter')
    .option('--name <name>', 'Rename it; the id and the history are kept')
    .option('--description <text>', 'What the segment is for')
    .option('--filter <json>', 'Replace the saved filter whole; it is never merged')
    .option('--clear-filter', 'Leave only the people somebody added by hand')
    .option(
      '--statuses <json>',
      'Replace the status vocabulary whole: a list of {key, label, tone, filter?} (filter assigns this status automatically); [] clears it',
    )
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            pin?: boolean;
            unpin?: boolean;
            name?: string;
            description?: string;
            filter?: string;
            clearFilter?: boolean;
            statuses?: string;
          },
          segment: string,
        ) => {
          const ws = requireWorkspace(opts.workspace);
          if (opts.pin === true && opts.unpin === true) {
            throw new CliError('USAGE', '--pin and --unpin are opposites; pass one');
          }
          if (opts.clearFilter === true && opts.filter !== undefined) {
            throw new CliError('USAGE', '--filter and --clear-filter contradict each other');
          }
          /*
           * A definition is replaced whole rather than merged, so clearing one
           * is `{}` — the same value `updateSegment` compares against to decide
           * whether the membership has to be re-walked.
           */
          const filter = filterFlag(opts.filter);
          const definition: SegmentDefinition | undefined =
            opts.clearFilter === true ? {} : filter !== undefined ? { filter } : undefined;
          const statuses = statusesFlag(opts.statuses);
          const saved = await write(ws, opts.dryRun === true, (tx) =>
            updateSegment(tx, {
              expected: opts.expectedFields,
              ...(opts.unpin ? { pinned: false } : opts.pin ? { pinned: true } : {}),
              segment,
              ...(opts.name !== undefined ? { name: opts.name } : {}),
              ...(opts.description !== undefined ? { description: opts.description } : {}),
              ...(definition !== undefined ? { definition } : {}),
              ...(statuses !== undefined ? { statuses } : {}),
              actor: terminalActor(),
            }).then((updated) => segmentStatus(tx, updated.id)),
          );
          out.result(saved);
          if (opts.dryRun !== true) await queueDeferredSegments(out, ws);
        },
      ),
    );

  segments
    .command('history <segment>')
    .description('Who entered and left the segment, newest first')
    .option('--direction <direction>', 'entered, left or status (default all)')
    .option('--include <fields>', 'Comma-separated title,organisation')
    .option('--since <date>', 'Only transitions at or after this instant')
    .option('--limit <n>', 'Page size (default 50, max 500)')
    .option('--cursor <cursor>', 'Continue from a previous page (opaque)')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            since?: string;
            limit?: string;
            cursor?: string;
            direction?: string;
            include?: string;
          },
          segment: string,
        ) => {
          const ws = requireWorkspace(opts.workspace);
          const limit = positiveInt(opts.limit, '--limit');
          // USAGE for a typo, as `segment_history` refuses it, rather than the
          // timestamptz cast's DATABASE exit — and the instant JavaScript read
          // is the one sent on, as ISO: `--since 2026` is a year to `Date` and
          // nothing to Postgres, so passing the raw text on would exit 4.
          const since = isoDate(opts.since, '--since');
          const input = SegmentHistoryInput.parse({
            segment,
            since,
            limit,
            cursor: opts.cursor,
            direction: opts.direction,
            include: opts.include?.split(',').map((v) => v.trim()),
          });
          out.result(
            await read(ws, async (tx) => {
              const row = await getSegment(tx, segment);
              return segmentHistoryFor(tx, row.id, {
                ...(input.direction !== undefined ? { direction: input.direction } : {}),
                ...(input.include !== undefined ? { include: input.include } : {}),
                ...(input.since !== undefined ? { since: input.since } : {}),
                ...(input.limit !== undefined ? { limit: input.limit } : {}),
                ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
              });
            }),
          );
        },
      ),
    );

  segments
    .command('refresh <segment>')
    .description('Re-evaluate the saved filter over the whole community now')
    .action(
      withOutput(async (out, opts: GlobalOptions, segment: string) => {
        const ws = requireWorkspace(opts.workspace);
        out.result(
          await write(ws, opts.dryRun === true, async (tx) => {
            const row = await getSegment(tx, segment);
            const walked = await refreshSegment(tx, row.id, {
              by: 'segment.refresh.requested',
            });
            return {
              segmentId: row.id,
              status: 'walked' as const,
              memberCount: walked.memberCount,
              evaluatedAt: walked.evaluatedAt,
              ...(await communityMoveCounts(tx, walked)),
            };
          }),
        );
      }),
    );

  memberSelectionFlags(segments.command('add <segment> [memberId...]'))
    .description('Add selected members explicitly, up to 10,000 (never recomputed away)')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & ExportFilterOptions & { all?: boolean },
          segment: string,
          memberIds: string[] = [],
        ) => {
          out.result(
            await write(requireWorkspace(opts.workspace), opts.dryRun === true, async (tx) => {
              const selected = await selectedMembers(tx, memberIds, opts);
              const batches = [];
              for (const ids of selectionBatches(selected))
                batches.push(
                  await addToSegment(tx, { segment, memberIds: ids, actor: terminalActor() }),
                );
              return batches.length === 1
                ? { ...batches[0], selected: selected.length }
                : { selected: selected.length, batches };
            }),
          );
        },
      ),
    );

  segments
    .command('remove <segment> <memberId...>')
    .description('Remove explicitly-added members from a segment')
    .action(
      withOutput(async (out, opts: GlobalOptions, segment: string, memberIds: string[]) => {
        const ws = requireWorkspace(opts.workspace);
        if (memberIds.length > BULK_MEMBER_LIMIT) {
          throw new BulkLimitError(memberIds.length, BULK_MEMBER_LIMIT, 'segments remove');
        }
        out.result(
          await write(ws, opts.dryRun === true, (tx) =>
            removeFromSegment(tx, { segment, memberIds, actor: terminalActor() }),
          ),
        );
      }),
    );
}

/**
 * A closed-vocabulary flag, refused here as the tools' Zod enums refuse it.
 * Unchecked, `--type bogus` would silently define a string field, and
 * `--subject bogus` would reach the `custom_fields_subject` check constraint
 * and return a database failure rather than a call to fix.
 */
function oneOf<T extends string>(
  raw: string | undefined,
  flag: string,
  values: readonly T[],
): T | undefined {
  if (raw === undefined) return undefined;
  if (!(values as readonly string[]).includes(raw)) {
    throw new CliError('USAGE', `${flag} must be one of ${values.join(', ')}, got "${raw}"`);
  }
  return raw as T;
}

function registerCustomFields(program: Command): void {
  const fields = program
    .command('custom-fields')
    .description('The workspace’s own fields, defined by whatever imports and pushes have sent');

  fields
    .command('list')
    .description('Every custom-field definition, with how many members hold a value')
    .option('--include-archived', 'Include archived definitions')
    .option('--subject <subject>', 'member, organisation or both')
    .option('--entity-type <type>', 'Only fields that apply to this entity type, e.g. contact')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            includeArchived?: boolean;
            entityType?: string;
            subject?: 'member' | 'organisation' | 'both';
          },
        ) => {
          const ws = requireWorkspace(opts.workspace);
          const subject = oneOf(opts.subject, '--subject', [
            'member',
            'organisation',
            'both',
          ] as const);
          out.result(
            await read(ws, (tx) =>
              listCustomFields(tx, {
                includeArchived: opts.includeArchived === true,
                ...(opts.entityType !== undefined ? { entityType: opts.entityType } : {}),
                ...(subject === undefined ? {} : { subject }),
              }),
            ),
          );
        },
      ),
    );

  fields
    .command('update <field>')
    .option('--expected <json>', 'Require these fields to still match before saving')
    .description('Rename, describe or change agent visibility of a custom field')
    .option('--agent-visible', 'Allow values in pseudonymous agent outputs')
    .option('--no-agent-visible', 'Withhold values from pseudonymous agent outputs')
    .option('--name <name>', 'Display name')
    .option('--description <text>', 'Field description')
    .option('--dry-run', 'Preview without changing the definition')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & { agentVisible?: boolean; name?: string; description?: string },
          field: string,
        ) => {
          const input = UpdateCustomFieldInput.parse({
            expected: opts.expectedFields,
            field,
            ...(opts.agentVisible === undefined ? {} : { agent_visible: opts.agentVisible }),
            ...(opts.name === undefined ? {} : { name: opts.name }),
            ...(opts.description === undefined ? {} : { description: opts.description }),
          });
          out.result(
            await write(requireWorkspace(opts.workspace), opts.dryRun === true, (tx) =>
              updateCustomField(tx, input, terminalActor()),
            ),
          );
        },
      ),
    );

  fields
    .command('delete <field>')
    .description('Archive a definition from the catalogue; keep its values and saved filters')
    .option('--restore', 'Restore an archived definition')
    .option('--dry-run', 'Preview without changing the definition')
    .action(
      withOutput(async (out, opts: GlobalOptions & { restore?: boolean }, field: string) => {
        out.result(
          await write(requireWorkspace(opts.workspace), opts.dryRun === true, (tx) =>
            archiveCustomField(tx, { field, archived: !opts.restore }, terminalActor()),
          ),
        );
      }),
    );

  fields
    .command('set-organisation <organisation> <field> [value]')
    .option('--expected <json>', 'Require these fields to still match before saving')
    .description('Set an organisation custom value; omit the value to clear it')
    .option('--name <name>', 'Display name for a new field')
    .option('--type <type>', 'Value type for a new field')
    .option('--subject <subject>', 'organisation or both; both shares a definition')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & { name?: string; type?: string; subject?: 'organisation' | 'both' },
          organisation: string,
          field: string,
          value?: string,
        ) => {
          if (opts.subject !== undefined && !['organisation', 'both'].includes(opts.subject))
            throw new CliError('USAGE', '--subject must be organisation or both');
          oneOf(opts.type, '--type', CUSTOM_FIELD_VALUE_TYPES);
          out.result(
            await write(requireWorkspace(opts.workspace), opts.dryRun === true, (tx) =>
              setOrganisationCustomField(tx, {
                expected: opts.expectedFields,
                organisation,
                field,
                value: value ?? null,
                actor: terminalActor(),
                ...(opts.subject === undefined ? {} : { subject: opts.subject }),
                ...(opts.name === undefined ? {} : { name: opts.name }),
                ...(opts.type === undefined ? {} : { valueType: opts.type }),
              }),
            ),
          );
        },
      ),
    );

  fields
    .command('set <memberId> <field> [value]')
    .option('--expected <json>', 'Require these fields to still match before saving')
    .option('--subject <subject>', 'member or both; both shares the definition')
    .description('Set one custom-field value on a member; omit the value to clear it')
    .option('--name <name>', 'Display name, used only when this call defines the field')
    .option('--type <type>', 'string, url, int, number, date, boolean or enum (new fields only)')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & { name?: string; type?: string; subject?: 'member' | 'both' },
          memberId: string,
          field: string,
          value?: string,
        ) => {
          const ws = requireWorkspace(opts.workspace);
          const subject = oneOf(opts.subject, '--subject', ['member', 'both'] as const);
          oneOf(opts.type, '--type', CUSTOM_FIELD_VALUE_TYPES);
          out.result(
            await write(ws, opts.dryRun === true, (tx) =>
              setCustomField(tx, {
                expected: opts.expectedFields,
                actor: terminalActor(),
                memberId,
                ...(subject === undefined ? {} : { subject }),
                field,
                value: value ?? null,
                ...(opts.type !== undefined ? { valueType: opts.type } : {}),
                ...(opts.name !== undefined ? { name: opts.name } : {}),
              }),
            ),
          );
        },
      ),
    );
}
