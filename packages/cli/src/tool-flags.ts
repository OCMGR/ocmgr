/** Validate shared CLI flags against the tool's Zod fields before opening a database. */

import { SegmentFilterError, SourceKind } from '@ocmgr/core';
import { classifyError, IdempotencyEventId, IdempotencyKey } from '@ocmgr/engine';
import type { Command } from 'commander';
import { z } from 'zod';
import { acceptsActivityOption } from './activity-options.js';
import { parseJsonFlag } from './context.js';
import { isoDate } from './date-flag.js';
import { CliError } from './errors.js';
import { isIntegerFlag } from './number-flag.js';

// Some options use the exact empty string to clear a value or override a default.
const emptyOptions: Record<string, string[]> = {
  backup: ['recipient'],
  serve: ['trustProxy'],
  'sso provider set': ['displayName'],
  'routing rule create': ['template', 'channelName', 'userName'],
  'routing rule update': ['eventTypes', 'template', 'channelName', 'userName'],
  'sink update': ['fields'],
};

/**
 * Refuse an option that takes a value and was given an empty one.
 *
 * `--segment "$SEGMENT"` with the variable unset arrives as an empty string.
 * Read as "no segment", it would widen a bulk tag or an export from one segment
 * to the whole community.
 */
function refuseBlankValues(command: Command, path: string): void {
  for (let current: Command | null = command; current; current = current.parent) {
    for (const option of current.options) {
      const key = option.attributeName();
      if (!option.required && (!option.optional || option.variadic)) continue;
      if (current.getOptionValueSource(key) !== 'cli') continue;
      const value: unknown = current.getOptionValue(key);
      if (
        value === '' &&
        (key === 'description' || key === 'note' || emptyOptions[path]?.includes(key))
      )
        continue;
      // An empty page token starts a paging loop. Import checkpoints are
      // JSON instead, where restarting must be an explicit null.
      if (key === 'cursor' && value === '' && path !== 'ingest' && path !== 'migration stage')
        continue;
      if (['workspace', 'actor', 'reason'].includes(key)) continue;
      if (path === 'digest' && key === 'sections') continue;
      if ((path === 'sink create' || path === 'sink update') && key === 'topics') continue;
      const blank = (text: unknown) => {
        if (typeof text !== 'string') return false;
        // A list with no entries would select every event or every field.
        if (key === 'eventTypes' || (key === 'fields' && path.startsWith('sink ')))
          return !text.split(',').some((entry) => entry.trim());
        return (key === 'delimiter' ? text : text.trim()) === '';
      };
      if (Array.isArray(value) ? value.some(blank) : blank(value))
        throw new CliError(
          'USAGE',
          `${option.long} needs a value, and the one given is empty.`,
          `Give ${option.long} a value, or leave it out. An unset shell variable arrives as an empty value.`,
        );
    }
  }
}

/** Parse one flag's value, naming the flag in what a refusal says. */
function parseFlag(schema: z.ZodType, value: unknown, flag: string): void {
  try {
    schema.parse(value);
  } catch (error) {
    // A filter's own problems already name their path inside the JSON.
    if (error instanceof SegmentFilterError || flag === '--filter') throw error;
    const { message, details } = classifyError(error);
    throw new CliError(
      'USAGE',
      message.replace(/^invalid input: /, '').replace(/\(root\): /g, `${flag}: `),
      'Check the value against the command’s `--help`.',
      details,
    );
  }
}

export async function validateToolFlags(command: Command, options: object): Promise<void> {
  const flags = options as Record<string, unknown>;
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
  const names: string[] = [];
  for (let current: Command | null = command; current?.parent; current = current.parent)
    names.unshift(current.name());
  const path = names.join(' ');
  refuseBlankValues(command, path);
  for (const [value, flag] of [
    [flags.limit, '--limit'],
    [flags.minMembers, '--min-members'],
  ] as const) {
    if (typeof value === 'string' && !isIntegerFlag(value))
      throw new CliError('USAGE', `${flag}: expected a whole number.`);
  }
  const explicit = (key: string) => command.getOptionValueSource(key) === 'cli';
  if (
    path === 'events destination create' &&
    flags.file !== undefined &&
    ['type', 'url', 'tokenStdin', 'topics', 'instructions'].some(explicit)
  )
    throw new CliError('USAGE', 'Use --file or the routine flags, not both.');
  if (path === 'migration stage' && flags.bundle !== undefined && explicit('cursor'))
    throw new CliError(
      'USAGE',
      '--cursor is for --page-file. A bundle resumes from its saved position.',
    );
  if (path === 'migration inspect') {
    if (flags.transport === 'bundle' && flags.bundle === undefined)
      throw new CliError('USAGE', '--transport bundle requires --bundle <directory>.');
    if (flags.bundle !== undefined && explicit('transport') && flags.transport !== 'bundle')
      throw new CliError(
        'USAGE',
        '--bundle requires the bundle transport. Omit --transport or use --transport bundle.',
      );
  }
  if (path === 'members search' && command.args[0]?.trim() === '')
    throw new CliError('USAGE', 'The search query cannot be empty. Omit it to list all members.');
  if (path === 'pieces install' && command.args[0]?.trim() === '')
    throw new CliError('USAGE', 'The piece name cannot be empty. Omit it to install all pieces.');
  parseFlag(IdempotencyKey, flags.idempotencyKey, '--idempotency-key');
  parseFlag(IdempotencyEventId, flags.eventId, '--event-id');
  for (const key of ['since', 'until'] as const)
    if (typeof flags[key] === 'string') isoDate(flags[key], `--${key}`);
  if (flags.enabled === true && flags.disabled === true)
    throw new CliError('USAGE', 'Choose --enabled or --disabled, not both.');
  if (typeof flags.reason === 'string' && flags.reason.trim() === '')
    throw new CliError('USAGE', '--reason must contain text.');
  const fields = [
    'expected',
    'limit',
    'reason',
    'filter',
    'source',
    'status',
    'actorType',
    'createdBy',
  ] as const;
  if (!fields.some((field) => flags[field] !== undefined)) return;
  const { TOOLS } = await import('@ocmgr/mcp');
  const tool = TOOLS.find((tool) => tool.cli === `ocmgr ${path}`);
  if (!(tool?.input instanceof z.ZodObject)) return;
  for (const field of fields) {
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
    if (field === 'expected' && tool.name !== 'submit_feedback') {
      try {
        flags.expectedFields = schema.parse(JSON.parse(String(value)));
      } catch {
        throw new CliError(
          'USAGE',
          '--expected needs a non-empty JSON object with valid readable fields.',
        );
      }
      continue;
    }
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
    parseFlag(
      schema,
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
      `--${field.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`,
    );
  }
}
