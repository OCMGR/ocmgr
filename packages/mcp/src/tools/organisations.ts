import {
  assertTeamTagAdmin,
  exportOrganisationPages,
  getOrganisation,
  listOrganisations,
  organisationsToCsv,
  renderExport,
  tagOrganisation,
  tagOrganisations,
  untagOrganisation,
} from '@ocmgr/engine';
import { z } from 'zod';
import {
  ExportOrganisationsInput,
  ExportOrganisationsOutput,
  GetOrganisationInput,
  GetOrganisationOutput,
  ListOrganisationsInput,
  ListOrganisationsOutput,
  refuseBlankFilters,
  TagOrganisationInput,
  TagOrganisationOutput,
  UntagOrganisationInput,
  UntagOrganisationOutput,
} from '../schemas.js';
import { TOOL_PRIVACY } from '../tool-privacy.js';

import {
  collectToolExport,
  DEFAULT_INLINE_EXPORT_BYTES,
  defineTool,
  linkSettingsOf,
  organisationListOptions,
  READ,
  WRITE,
} from './shared.js';

export const list_organisations = defineTool({
  name: 'list_organisations',
  privacy: TOOL_PRIVACY.list_organisations,
  title: 'List organisations',
  description:
    'Who the community’s people work for, with how many of them there are, how fast that is growing over twelve weeks, which sources they are on, and how active they have been in ninety days. Includes distinct contribution-active members for consecutive 90-day windows, engagement, a weekly community trend and the whole filtered warming count. Use sort:warming to rank the increase in active members. Every count leaves the workspace’s own staff out unless `filters.team` is true — the same rule as every other headline number — and an organisation only staff are in is not listed. No source states an organisation — these are derived from non-enrichment corporate email domains and GitHub org memberships, freemail excluded — so treat a row as "people whose addresses point here", not as a verified company record. `employees` appears only when an enrichment provider supplied it; it is never estimated.',
  input: ListOrganisationsInput,
  output: ListOrganisationsOutput,
  annotations: READ('List organisations'),
  write: false,
  cli: 'ocmgr organisations list',
  route: 'GET /v1/organisations',
  handler: (ctx, input) => ctx.run((tx) => listOrganisations(tx, organisationListOptions(input))),
});

export const get_organisation = defineTool({
  name: 'get_organisation',
  privacy: TOOL_PRIVACY.get_organisation,
  title: 'Get an organisation',
  description:
    'One organisation and a page of the people in it, most recently seen first. Address it by key ("domain:acme.io", "github:acme") or by id — the key is stable across rebuilds, so it is the one to hold on to. Headline counts always exclude staff. `team: false` leaves staff out of the people list, with teamExcluded reporting how many; `team: true` selects staff only. Includes contribution-active counts, engagement and a twelve-week community trend, and while OCMGR_LINKS=on the tracked links that brought its people in (team left out unless team: true).',
  input: GetOrganisationInput,
  output: GetOrganisationOutput,
  annotations: READ('Get an organisation'),
  write: false,
  cli: 'ocmgr organisations show',
  route: 'GET /v1/organisations/{id}',
  handler: (ctx, input) =>
    ctx.run((tx) =>
      getOrganisation(tx, input.id, {
        ...(input.team !== undefined ? { team: input.team } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
        links: linkSettingsOf(ctx),
      }),
    ),
});

export const tag_organisation = defineTool({
  name: 'tag_organisation',
  privacy: TOOL_PRIVACY.tag_organisation,
  title: 'Tag an organisation',
  description:
    'Put a label on a company — "customer", "partner", "hiring" — from the same vocabulary as tags on people, so a name means one thing across both. A tag is the community’s own opinion and never reaches the matcher. The reserved team tag requires admin scope.',
  input: TagOrganisationInput,
  output: TagOrganisationOutput,
  annotations: WRITE('Tag an organisation', true),
  write: true,
  cli: 'ocmgr organisations tag',
  route: 'POST /v1/organisations/{id}/tags',
  handler: (ctx, input) =>
    ctx.run(async (tx) => {
      await assertTeamTagAdmin(tx, input.tag, ctx.adminEnabled === true);
      return tagOrganisation(tx, { organisation: input.id, tag: input.tag, actor: ctx.actor });
    }),
});

export const untag_organisation = defineTool({
  name: 'untag_organisation',
  privacy: TOOL_PRIVACY.untag_organisation,
  title: 'Remove a tag from an organisation',
  description:
    'Take a label off a company. The reserved team tag requires admin scope. The tag itself survives — this removes the assignment, not the vocabulary.',
  input: UntagOrganisationInput,
  output: UntagOrganisationOutput,
  annotations: WRITE('Remove a tag from an organisation', true),
  write: true,
  cli: 'ocmgr organisations untag',
  route: 'POST /v1/organisations/{id}/tags/remove',
  handler: (ctx, input) =>
    ctx.run(async (tx) => {
      await assertTeamTagAdmin(tx, input.tag, ctx.adminEnabled === true);
      return untagOrganisation(tx, { organisation: input.id, tag: input.tag, actor: ctx.actor });
    }),
});

export const export_organisations = defineTool({
  name: 'export_organisations',
  privacy: TOOL_PRIVACY.export_organisations,
  title: 'Export organisations',
  description:
    'The organisations matching a filter as CSV or JSON — the same filters the screen applies, so an export matches what somebody was looking at. Small exports come back inline. REST attachments stream the whole export; local MCP may return a private server path. Hosted MCP refuses an oversized envelope, so narrow its filters or use the authenticated REST download.',
  input: ExportOrganisationsInput.superRefine(refuseBlankFilters),
  output: ExportOrganisationsOutput,
  annotations: READ('Export organisations'),
  write: false,
  cli: 'ocmgr organisations export',
  route: 'GET /v1/export/organisations',
  handler: async (ctx, input) => {
    const format = input.format ?? 'csv';
    const { rows, ...result } = await collectToolExport(
      ctx,
      renderExport(
        exportOrganisationPages(ctx.run, {
          ...organisationListOptions(input.filter ?? {}),
          ...(input.filter?.organisation_ids
            ? { organisationIds: input.filter.organisation_ids }
            : {}),
        }),
        {
          format,
          workspaceId: ctx.workspaceId,
          subject: 'organisations',
          csv: organisationsToCsv,
        },
      ),
      {
        format,
        subject: 'organisations',
        inlineBytes: ctx.inlineExportBytes ?? DEFAULT_INLINE_EXPORT_BYTES,
        ...(ctx.exportDir === undefined ? {} : { dir: ctx.exportDir }),
      },
    );
    return { format, organisations: rows, ...result };
  },
});

export const tag_organisations = defineTool({
  name: 'tag_organisations',
  privacy: TOOL_PRIVACY.tag_organisations,
  title: 'Tag organisations',
  description:
    'Label up to 500 organisations in one transaction with one audit record. The reserved team tag requires admin scope. Aliases resolve before deduplication.',
  input: z.strictObject({
    organisations: z
      .array(z.string().min(1))
      .min(1)
      .max(500)
      .describe('Organisation keys or UUIDs to tag; at most 500, resolved in this workspace.'),
    tag: z
      .string()
      .trim()
      .min(1)
      .describe('Tag name or UUID; a new name creates an organisation tag.'),
  }),
  output: z.object({
    organisationIds: z.array(z.uuid()),
    changed: z.int(),
    unchanged: z.int(),
    auditId: z.uuid(),
  }),
  annotations: WRITE('Tag organisations', true),
  write: true,
  cli: 'ocmgr organisations tag-bulk',
  route: 'POST /v1/organisations/tags',
  handler: (ctx, input) =>
    ctx.run(async (tx) => {
      await assertTeamTagAdmin(tx, input.tag, ctx.adminEnabled === true);
      return tagOrganisations(tx, { ...input, actor: ctx.actor });
    }),
});
