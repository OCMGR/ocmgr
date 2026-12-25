/** Validate shared CLI flags against the tool's Zod fields before opening a database. */

import { SourceKind } from '@ocmgr/core';
import { IdempotencyEventId, IdempotencyKey } from '@ocmgr/engine';
import type { Command } from 'commander';
import { z } from 'zod';
import { acceptsActivityOption } from './activity-options.js';
import { parseJsonFlag } from './context.js';
import { CliError } from './errors.js';

export async function validateToolFlags(command: Command, options: object): Promise<void> {
  const flags = options as Record<string, unknown>;
  // An unset shell variable must never turn a file export into stdout.
  if (typeof flags.out === 'string' && !flags.out.trim())
    throw new CliError('USAGE', '--out requires a non-empty path.');
  // Commander accepts the activity feed's options on either side of a
  // subcommand. Refuse explicit controls its read cannot apply.
  const activity = command.parent;
  const action = command.name();
  if (activity?.name() === 'activity') {
    for (const option of activity.options) {
      const key = option.attributeName();
      if (activity.getOptionValueSource(key) === 'cli' && !acceptsActivityOption(action, key))
        throw new CliError('USAGE', `${option.long} is unavailable for activity ${action}.`);
    }
  }
  IdempotencyKey.parse(flags.idempotencyKey);
  IdempotencyEventId.parse(flags.eventId);
  if (flags.enabled === true && flags.disabled === true)
    throw new CliError('USAGE', 'Choose --enabled or --disabled, not both.');
  if (typeof flags.reason === 'string' && flags.reason.trim() === '')
    throw new CliError('USAGE', '--reason must contain text.');
  const fields = [
    'limit',
    'since',
    'until',
    'reason',
    'filter',
    'source',
    'status',
    'actorType',
    'createdBy',
  ] as const;
  if (!fields.some((field) => flags[field] !== undefined)) return;
  const names: string[] = [];
  for (let current: Command | null = command; current?.parent; current = current.parent)
    names.unshift(current.name());
  const { TOOLS } = await import('@ocmgr/mcp');
  const tool = TOOLS.find((tool) => tool.cli === `ocmgr ${names.join(' ')}`);
  if (!(tool?.input instanceof z.ZodObject)) return;
  for (const field of fields) {
    // Other commands normalize human dates before passing them to their tool.
    // Merge/audit forward the literal instant, so validate those as written.
    if ((field === 'since' || field === 'until') && !['merge', 'audit'].includes(names[0] ?? ''))
      continue;
    const value = flags[field];
    const name =
      field === 'actorType' ? 'actor_type' : field === 'createdBy' ? 'created_by' : field;
    let schema = tool.input.shape[name] as z.ZodType | undefined;
    // Member/activity reads and exports nest source in filters/filter. The CLI exposes it
    // as --source, and must validate it before the workspace existence query.
    if (field === 'source' && schema === undefined) {
      const filters = tool.input.shape.filters ?? tool.input.shape.filter;
      const nested = filters instanceof z.ZodOptional ? filters.unwrap() : filters;
      if (nested instanceof z.ZodObject) schema = nested.shape.source;
    }
    if (value === undefined || schema === undefined) continue;
    if (
      field === 'source' &&
      tool.name === 'create_routing_rule' &&
      !SourceKind.safeParse(value).success
    )
      throw new CliError(
        'USAGE',
        'Invalid --source.',
        `Valid source kinds: ${SourceKind.options.join(', ')}.`,
      );
    const input =
      field === 'limit'
        ? Number(value)
        : field === 'filter' && typeof value === 'string'
          ? parseJsonFlag(value, '--filter')
          : value;
    // Export, sink and bulk tools wrap the tree alongside other audience selectors.
    // Their CLI --filter flag names only that tree, just as list/search do.
    schema.parse(
      field === 'filter' &&
        [
          'export_members',
          'export_organisations',
          'create_sink',
          'update_sink',
          'tag_members',
          'add_to_segment',
        ].includes(tool.name)
        ? { filter: input }
        : input,
    );
  }
}
