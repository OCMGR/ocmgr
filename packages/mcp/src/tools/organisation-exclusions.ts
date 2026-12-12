import {
  ExcludeOrganisationInput,
  ExcludeOrganisationOutput,
  excludeOrganisation,
  ListOrganisationExclusionsInput,
  ListOrganisationExclusionsOutput,
  listOrganisationExclusions,
  RestoreOrganisationInput,
  RestoreOrganisationOutput,
  restoreOrganisation,
} from '@ocmgr/engine';
import { ToolAccessError } from '../context.js';
import { TOOL_PRIVACY } from '../tool-privacy.js';
import { defineTool, READ, WRITE } from './shared.js';

export const exclude_organisation = defineTool({
  name: 'exclude_organisation',
  privacy: TOOL_PRIVACY.exclude_organisation,
  title: 'Exclude an organisation',
  description:
    'Admin: mark one exact key as not an organisation. Retains its row and history, leaves people untouched, and dissolves its downstream organisation records. Reversible with restore_organisation; already excluded is CONFLICT.',
  input: ExcludeOrganisationInput,
  output: ExcludeOrganisationOutput,
  annotations: WRITE('Exclude an organisation', false),
  write: true,
  adminOnly: true,
  cli: 'ocmgr organisations exclude',
  route: 'POST /v1/organisations/{id}/exclude',
  handler: (ctx, input) => {
    if (!ctx.adminEnabled)
      throw new ToolAccessError('FORBIDDEN', 'Organisation exclusions require admin scope.');
    return ctx.run((tx) => excludeOrganisation(tx, input, ctx.actor));
  },
});
export const restore_organisation = defineTool({
  name: 'restore_organisation',
  privacy: TOOL_PRIVACY.restore_organisation,
  title: 'Restore an organisation',
  description:
    'Admin: end an exclusion, retaining its history and emitting an organisation update to restore downstream eligibility. Rebuilds its memberships and counts immediately from retained evidence, keeping its id. Returns restored: false when no exclusion is active.',
  input: RestoreOrganisationInput,
  output: RestoreOrganisationOutput,
  annotations: WRITE('Restore an organisation', true),
  write: true,
  adminOnly: true,
  cli: 'ocmgr organisations restore',
  route: 'POST /v1/organisations/{id}/exclude/remove',
  handler: (ctx, input) => {
    if (!ctx.adminEnabled)
      throw new ToolAccessError('FORBIDDEN', 'Organisation exclusions require admin scope.');
    return ctx.run((tx) => restoreOrganisation(tx, input, ctx.actor));
  },
});
export const list_organisation_exclusions = defineTool({
  name: 'list_organisation_exclusions',
  privacy: TOOL_PRIVACY.list_organisation_exclusions,
  title: 'List organisation exclusions',
  description:
    'Page through active organisation exclusions in key order, with reason, actor and date. Excluded keys remain readable through get_organisation so they can be restored.',
  input: ListOrganisationExclusionsInput,
  output: ListOrganisationExclusionsOutput,
  annotations: READ('List organisation exclusions'),
  write: false,
  cli: 'ocmgr organisations exclusions',
  route: 'GET /v1/organisations/exclusions',
  handler: (ctx, input) => ctx.run((tx) => listOrganisationExclusions(tx, input)),
});
