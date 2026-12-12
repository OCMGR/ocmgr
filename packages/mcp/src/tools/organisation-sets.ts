import {
  createOrganisationSet,
  deleteOrganisationSet,
  getOrganisationSet,
  listOrganisationSets,
  OrganisationSetCreateInput,
  OrganisationSetIdInput,
  OrganisationSetPageInput,
  OrganisationSetPreviewInput,
  OrganisationSetPreviewOutput,
  OrganisationSetUpdateInput,
  OrganisationSetView,
  previewOrganisationSet,
  refreshOrganisationSet,
  updateOrganisationSet,
} from '@ocmgr/engine';
import { z } from 'zod';
import { TOOL_PRIVACY } from '../tool-privacy.js';
import { defineTool, READ, WRITE } from './shared.js';

export const list_organisation_sets = defineTool({
  name: 'list_organisation_sets',
  privacy: TOOL_PRIVACY.list_organisation_sets,
  title: 'List organisation sets',
  description:
    'Saved organisation filters and materialised counts, excluding staff. Null evaluatedAt means a refresh is due.',
  input: OrganisationSetPageInput,
  output: z.object({ sets: z.array(OrganisationSetView), nextCursor: z.uuid().nullable() }),
  annotations: READ('List organisation sets'),
  write: false,
  cli: 'ocmgr organisations sets list',
  route: 'GET /v1/organisation-sets',
  handler: (ctx, input) => ctx.run((tx) => listOrganisationSets(tx, input)),
});
export const get_organisation_set = defineTool({
  name: 'get_organisation_set',
  privacy: TOOL_PRIVACY.get_organisation_set,
  title: 'Read organisation set',
  description:
    'Read a saved organisation set and a page of named organisations. Archived sets show each organisation’s last membership period.',
  input: OrganisationSetPageInput.extend({ id: z.uuid() }),
  output: z.object({
    set: OrganisationSetView,
    organisations: z.array(
      z.object({
        organisationId: z.uuid(),
        key: z.string(),
        name: z.string(),
        enteredAt: z.iso.datetime(),
        leftAt: z.iso.datetime().nullable(),
      }),
    ),
    nextCursor: z.uuid().nullable(),
  }),
  annotations: READ('Read organisation set'),
  write: false,
  cli: 'ocmgr organisations sets show',
  route: 'GET /v1/organisation-sets/{id}',
  handler: (ctx, input) => ctx.run((tx) => getOrganisationSet(tx, input)),
});
export const preview_organisation_set = defineTool({
  name: 'preview_organisation_set',
  privacy: TOOL_PRIVACY.preview_organisation_set,
  title: 'Preview organisation set',
  description:
    'Discover organisation filter fields and operators in this tool’s filter schema. Count companies matching an organisation-only filter and return up to twenty IDs before saving. Staff are excluded. This is read-only.',
  input: OrganisationSetPreviewInput,
  output: OrganisationSetPreviewOutput,
  annotations: READ('Preview organisation set'),
  write: false,
  cli: 'ocmgr organisations sets preview',
  route: 'POST /v1/organisation-sets/preview',
  handler: (ctx, input) => ctx.run((tx) => previewOrganisationSet(tx, input)),
});
export const create_organisation_set = defineTool({
  name: 'create_organisation_set',
  privacy: TOOL_PRIVACY.create_organisation_set,
  title: 'Create organisation set',
  description:
    'Save an organisation-only filter after preview_organisation_set. Materialises small workspaces immediately; larger ones refresh hourly. Emits organisation_set.entered/left transitions.',
  input: OrganisationSetCreateInput,
  output: OrganisationSetView,
  annotations: WRITE('Create organisation set', false),
  write: true,
  cli: 'ocmgr organisations sets create',
  route: 'POST /v1/organisation-sets',
  handler: (ctx, input) => ctx.run((tx) => createOrganisationSet(tx, input, ctx.actor)),
});
export const update_organisation_set = defineTool({
  name: 'update_organisation_set',
  privacy: TOOL_PRIVACY.update_organisation_set,
  title: 'Update organisation set',
  description:
    'Change a saved organisation set name, description or whole filter. Preview a changed filter before saving. Membership changes emit events.',
  input: OrganisationSetUpdateInput,
  output: OrganisationSetView,
  annotations: WRITE('Update organisation set', true),
  write: true,
  cli: 'ocmgr organisations sets update',
  route: 'PATCH /v1/organisation-sets/{id}',
  handler: (ctx, input) => ctx.run((tx) => updateOrganisationSet(tx, input, ctx.actor)),
});
export const delete_organisation_set = defineTool({
  name: 'delete_organisation_set',
  privacy: TOOL_PRIVACY.delete_organisation_set,
  title: 'Archive organisation set',
  description:
    'Soft-delete a saved organisation set and close current memberships with left events. Event and membership history remain.',
  input: OrganisationSetIdInput,
  output: z.object({ deleted: z.boolean() }),
  annotations: WRITE('Archive organisation set', true),
  write: true,
  cli: 'ocmgr organisations sets delete',
  route: 'DELETE /v1/organisation-sets/{id}',
  handler: (ctx, input) => ctx.run((tx) => deleteOrganisationSet(tx, input.id, ctx.actor)),
});
export const refresh_organisation_set = defineTool({
  name: 'refresh_organisation_set',
  privacy: TOOL_PRIVACY.refresh_organisation_set,
  title: 'Refresh organisation set',
  description:
    'Re-evaluate this organisation set now in bounded pages. The same evaluation runs hourly; unchanged memberships emit nothing.',
  input: OrganisationSetIdInput,
  output: z.object({ set: OrganisationSetView, entered: z.int(), left: z.int() }),
  annotations: WRITE('Refresh organisation set', true),
  write: true,
  cli: 'ocmgr organisations sets refresh',
  route: 'POST /v1/organisation-sets/{id}/refresh',
  handler: (ctx, input) => ctx.run((tx) => refreshOrganisationSet(tx, input.id)),
});
