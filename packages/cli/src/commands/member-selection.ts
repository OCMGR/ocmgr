import type { TenantTx } from '@ocmgr/db';
import { selectMembers } from '@ocmgr/engine';
import type { Command } from 'commander';
import { CliError } from '../errors.js';
import { type ExportFilterOptions, exportFilters, MEMBER_SELECTION_LIMIT } from './read.js';

export const SELECTION_LIMIT = MEMBER_SELECTION_LIMIT;

export function memberSelectionFlags(command: Command): Command {
  return command
    .option('--filter <json>', 'Select all matching members, up to 10,000; see segments fields')
    .option('--query <text>', 'Select by name, handle, email or company')
    .option('--source <kind>', 'Select members with an account on this source kind')
    .option('--connection <id>', 'Select members with an account on this connection')
    .option('--company <name>', 'Select by profile company')
    .option('--tag <name...>', 'Select members carrying these tags')
    .option('--organisation <key>', 'Select by organisation key or ID')
    .option('--segment <id-or-name>', 'Select the people in this segment')
    .option('--seen-since <date>', 'Select by last seen date')
    .option('--contributed-since <date>', 'Select by activity date')
    .option('--team', 'Include staff in a filter selection', false)
    .option('--no-team', 'Exclude staff (the default)')
    .option('--only-team', 'Select staff only')
    .option('--all', 'Select the whole community, up to 10,000');
}

export async function selectedMembers(
  tx: TenantTx,
  ids: string[],
  opts: ExportFilterOptions & { all?: boolean },
) {
  const selector =
    opts.all ||
    opts.filter !== undefined ||
    opts.query !== undefined ||
    opts.source !== undefined ||
    opts.connection !== undefined ||
    opts.company !== undefined ||
    opts.tag !== undefined ||
    opts.organisation !== undefined ||
    opts.segment !== undefined ||
    opts.seenSince !== undefined ||
    opts.contributedSince !== undefined ||
    opts.onlyTeam;
  if (ids.length && selector)
    throw new CliError('USAGE', 'Give member IDs or selection filters, not both.');
  if (!ids.length && !selector)
    throw new CliError('USAGE', 'Give member IDs, selection filters, or --all.');
  return selectMembers(tx, selector ? { filter: exportFilters(opts) ?? {} } : { memberIds: ids });
}

export function selectionBatches(ids: string[]) {
  return Array.from({ length: Math.ceil(ids.length / 500) }, (_, i) =>
    ids.slice(i * 500, (i + 1) * 500),
  );
}
