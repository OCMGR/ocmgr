import { OrganisationLinkRow } from '@ocmgr/core';
import { MigrationOrganisationAssertion, OrganisationExclusionView } from '@ocmgr/engine';

import { z } from 'zod';

import { cursor, limit, ORGANISATION_SORTS, organisationRef, tagRef } from './shared.js';

export const OrganisationView = z.object({
  hasLogo: z.boolean().optional().describe('A private stored thumbnail is available.'),
  id: z.string().describe('The organisation id.'),
  key: z.string().describe('`domain:<domain>` or `github:<login>` — stable across rebuilds.'),
  kind: z
    .enum(['email_domain', 'github_org'])
    .describe('Which derivation found it: a corporate email domain, or a GitHub org login.'),
  name: z.string().describe('What a person reads: "Acme" from acme.io, or the org login.'),
  domain: z.string().optional().describe('The email domain, for an email_domain organisation.'),
  githubLogin: z.string().optional().describe('The org login, for a github_org organisation.'),
  employees: z
    .int()
    .optional()
    .describe(
      'Headcount, and **only** ever from a BYO enrichment provider. Absent means nobody has told us — it is never estimated from member count, because a guess reads exactly like a fact.',
    ),
  members: z
    .int()
    .describe(
      'Community members. Organisation detail headline counts always exclude staff, independently of the people list.',
    ),
  growth12w: z.int().describe('Members whose first-seen falls in the last twelve weeks.'),
  growthPercent: z
    .int()
    .optional()
    .describe(
      'That figure against the twelve weeks before it, as a percentage. Absent when nobody joined in the prior window — there is no denominator, and inventing one would be a lie about the shape of the growth.',
    ),
  sources: z
    .record(z.string(), z.int())
    .describe('How many of its members are on each source: {"github": 12, "slack": 9}.'),
  activity90d: z.int().describe('Events from its members in the last ninety days.'),
  activeMembers90d: z
    .int()
    .nonnegative()
    .describe(
      'Distinct members in scope with a contribution in [now−90 days, now); erased members excluded.',
    ),
  activeMembersPrev90d: z
    .int()
    .nonnegative()
    .describe('Distinct members in scope with a contribution in [now−180 days, now−90 days).'),
  activeTrend12w: z
    .array(z.int().nonnegative())
    .length(12)
    .describe(
      'Distinct active community members per ISO week, Monday UTC, oldest first and current week last. Contribution rollup refreshes hourly; team is always excluded.',
    ),
  engagement: z
    .enum(['warming', 'active', 'cooling', 'quiet'])
    .describe(
      'Quiet below max(2, ceil(10% of members)); otherwise warming with at least 2 more active members and 25% growth, cooling with at least 2 fewer and 20% decline, active otherwise. Compares consecutive 90-day contribution windows.',
    ),
  firstSeen: z.iso.datetime().optional().describe('When the first of them appeared.'),
  lastSeen: z.iso.datetime().optional().describe('When the most recent of them was last seen.'),
  tags: z
    .array(z.string())
    .describe('Tags on the organisation — the same tag vocabulary as people.'),
});

export const ListOrganisationsInput = z.strictObject({
  filter: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      'Organisation filter tree: all/any/not and organisation conditions. Independent of member fields; invalid fields name their path.',
    ),
  query: z.string().optional().describe('Case-insensitive substring of the name, domain or login.'),
  filters: z
    .strictObject({
      min_members: z
        .int()
        .optional()
        .describe('Minimum community members, default 2. Set 0 to include smaller organisations.'),
      corporate_only: z
        .boolean()
        .optional()
        .describe(
          'Drop freemail domains (default true; false opts out). They are already excluded when the aggregate is built, so this only matters for rows built before a domain was added to the list.',
        ),
      tags: z
        .array(z.string())
        .optional()
        .describe('Only organisations carrying one of these tags.'),
      team: z
        .boolean()
        .optional()
        .describe(
          'Whether the workspace’s own staff count. **Defaults to false**, which is what every headline count means by "people": members, growth, per-source presence, ninety-day activity and first/last seen are all worked out over the community alone, and an organisation only your own staff are in (usually your own company) is left out. true counts everybody, staff included — the materialised totals (CLI --team). Unlike search_members and get_organisation, where true means staff only.',
        ),
    })
    .optional()
    .describe('Narrow the list; every filter is optional and they combine with AND.'),
  sort: z
    .enum(ORGANISATION_SORTS)
    .optional()
    .describe(
      'members (default) is largest first; growth is fastest growing over twelve weeks; activity is the last ninety days; name is alphabetical; impact is weighted activity; warming ranks the change in active members between consecutive 90-day windows, then current active count, name and id.',
    ),
  limit: limit.optional(),
  cursor: cursor.optional(),
});

export const ListOrganisationsOutput = z.object({
  organisations: z
    .array(OrganisationView)
    .describe(
      'Organisations derived from non-enrichment corporate email domains and GitHub org memberships. No source states an organisation; these are worked out, and freemail is excluded because gmail.com is not an employer.',
    ),
  total: z.int().describe('How many match, before the limit.'),
  limit: z.int().describe('The page size that was applied.'),
  sort: z.enum(ORGANISATION_SORTS).describe('The ordering that was applied.'),
  newThisMonth: z.int().describe('How many of them first appeared this calendar month.'),
  warmingCount: z
    .int()
    .nonnegative()
    .describe('Warming organisations in the entire filtered set, before pagination.'),
  nextCursor: z.string().optional().describe('Pass back as `cursor` for the next page.'),
});

export const GetOrganisationInput = z.strictObject({
  id: organisationRef,
  team: z
    .boolean()
    .optional()
    .describe(
      'Who the people list shows; headline counts always leave staff out. Omit: everyone, staff included (the CLI default). false: the community only, with teamExcluded counting the staff left out (CLI --no-team). true: staff only. Tracked links leave staff out unless true. Unlike list_organisations, where true means everyone.',
    ),
  limit: limit.optional(),
  cursor: cursor.optional(),
});

export const GetOrganisationOutput = OrganisationView.extend({
  teamExcluded: z
    .int()
    .nonnegative()
    .describe(
      'Staff left out of this organisation by team:false; zero when team is omitted or true.',
    ),

  exclusion: OrganisationExclusionView.optional().describe(
    'Active exclusion of this exact key. The row stays readable with zero members so it can be restored.',
  ),
  customFields: z.array(
    z.object({
      key: z.string(),
      name: z.string(),
      valueType: z.string(),
      value: z.string().nullable(),
    }),
  ),
  aliases: z.array(z.string()).describe('Live alternate organisation keys.'),
  sourceAssertions: z
    .array(MigrationOrganisationAssertion)
    .optional()
    .describe(
      'Dated Common Room corporate assertions matched by exact domain; these never replace derived membership counts.',
    ),
  peopleTotal: z
    .int()
    .describe(
      'How many people the `team` filter selected — what `people` is a page of, and what `nextCursor` counts down from. May differ from `members`, which always excludes staff on organisation detail.',
    ),
  people: z
    .array(
      z.object({
        memberId: z.string().describe('Pass it to get_member.'),
        name: z.string().optional().describe('Best known display name.'),
        handle: z.string().optional().describe('Best known handle.'),
        title: z.string().optional().describe('The golden record’s job title — personal data.'),
        firstSeen: z.iso
          .datetime()
          .optional()
          .describe('When they joined this organisation’s row.'),
        lastSeen: z.iso.datetime().optional().describe('When they were last seen anywhere.'),
        team: z.boolean().describe('True when they are one of the workspace’s own.'),
      }),
    )
    .describe('One page of the people who work there, most recently seen first.'),
  limit: z.int().describe('The page size that was applied.'),
  nextCursor: z.string().optional().describe('Pass back as `cursor` for the next page.'),
  links: z
    .array(OrganisationLinkRow)
    .optional()
    .describe(
      'Tracked links that brought its people in: per link, people here with a personal click and their conversions credited to it, at most ten, most conversions first. On the first page of people only. Your team is left out unless team: true; bots, previews and scanners never count. Only while OCMGR_LINKS=on.',
    ),
});

export const TagOrganisationInput = z.strictObject({
  id: organisationRef,
  tag: tagRef.describe('The tag to apply, by name or id. A name nobody has used yet creates it.'),
});

export const TagOrganisationOutput = z.object({
  organisationId: z.string().describe('The organisation the tag is on.'),
  tagId: z.string().describe('The tag id.'),
  name: z.string().describe('The tag’s name.'),
  created: z
    .boolean()
    .describe('False when it already carried it — tagging twice is not an error.'),
});

export const UntagOrganisationInput = TagOrganisationInput.extend({
  tag: z
    .string()
    .trim()
    .min(1)
    .describe('The existing tag to remove, by name or id. This never creates a tag.'),
});

export const UntagOrganisationOutput = TagOrganisationOutput.extend({
  tagId: z.string().nullable().describe('The tag id, or null when no such tag exists.'),
  removed: z.boolean().describe('False when the organisation did not carry it.'),
});

export const ExportOrganisationsInput = z.strictObject({
  filter: ListOrganisationsInput.pick({ query: true, filters: true, filter: true, sort: true })
    .extend({
      organisation_ids: z
        .array(organisationRef)
        .min(1)
        .max(200)
        .optional()
        .describe(
          'Export these selected organisation IDs or stable keys, intersected with any other filters.',
        ),
    })
    .optional()
    .describe(
      'The same filters the Organisations screen applies, so an export matches the screen.',
    ),
  format: z
    .enum(['csv', 'json'])
    .optional()
    .describe('csv for a spreadsheet, json for the full records. Defaults to csv.'),
});

export const ExportOrganisationsOutput = z.object({
  format: z.string().describe('The format produced.'),
  organisations: z.int().describe('How many organisations are in the export.'),
  bytes: z.int().describe('Size of the export.'),
  content: z
    .string()
    .optional()
    .describe('The export itself, when it was small enough to return inline.'),
  path: z
    .string()
    .optional()
    .describe('For local MCP only, the private server file used instead of inline content.'),
  truncated: z.boolean().describe('True when a local export went to a file instead of inline.'),
});
