import { expectedFields } from '@ocmgr/core';
import { z } from 'zod';
import { BulkMemberFilter } from './members.js';

import { cursor, limit, memberId, tagRef } from './shared.js';

export const TagView = z.object({
  created: z.boolean().optional(),
  archivedAt: z.iso.datetime().optional(),
  restored: z
    .boolean()
    .optional()
    .describe(
      'True when create_tag restored an archived tag. Old assignments are not restored; dependent segments are re-evaluated.',
    ),
  affectedSegments: z
    .array(z.object({ id: z.uuid(), name: z.string() }))
    .optional()
    .describe('Segments referencing the restored tag.'),
  id: z.string().describe('The tag id.'),
  name: z.string().describe('The tag’s name, as somebody typed it.'),
  description: z.string().optional().describe('What the tag is for, when anybody said.'),
  entityTypes: z
    .array(z.string())
    .describe(
      'Descriptive entity kinds: contact, organization and activity. This is not an access restriction; applying a tag may add a kind.',
    ),
  memberCount: z.int().describe('How many members carry it.'),
  activity_count: z.int().describe('How many activity threads carry it.'),
  organisationCount: z.int().describe('How many organisations carry it.'),
  createdAt: z.iso.datetime().describe('When it was first used.'),
  deletedAt: z.iso.datetime().optional().describe('Set when the tag was deleted; it keeps its id.'),
});

export const ListTagsInput = z.strictObject({
  include_archived: z
    .boolean()
    .default(false)
    .describe(
      'Include archived tags with the date they were archived; false by default. include_deleted remains a compatibility alias.',
    ),
  query: z.string().optional().describe('Case-insensitive substring of the tag name.'),
  include_deleted: z
    .boolean()
    .optional()
    .describe(
      'Include tags that were deleted. Deleting a tag keeps the row and drops the assignments.',
    ),
  limit: limit.optional(),
  cursor: cursor.optional(),
});

export const ListTagsOutput = z.object({
  tags: z.array(TagView).describe('The workspace’s tags, by name.'),
  total: z.int().describe('How many tags match, before the limit.'),
  limit: z.int().describe('The page size used.'),
  nextCursor: z.string().optional().describe('Pass back as `cursor` for the next page.'),
});

export const CreateTagInput = z.strictObject({
  name: z
    .string()
    .min(1)
    .describe(
      'The tag’s name. Re-using an existing name returns that tag rather than making a second one.',
    ),
  description: z.string().optional().describe('What it is for, for whoever reads the list next.'),
  entity_types: z
    .array(z.string())
    .optional()
    .describe(
      'Initial descriptive entity kinds; defaults to ["contact"]. Not an application restriction. organisation is normalized to organization.',
    ),
});

const UpdateTagInputFields = z.strictObject({
  tag: tagRef.describe('The tag to change, by name or id.'),
  name: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Rename it. Everybody who carries it keeps it under the new name. The reserved "team" tag cannot be renamed, and no tag can be renamed to "team".',
    ),
  description: z.string().optional().describe('What it is for, for whoever reads the list next.'),
});
export const UpdateTagInput = UpdateTagInputFields.extend({
  expected: expectedFields(UpdateTagInputFields.shape, 'name', 'description'),
});

export const TagMemberInput = z.strictObject({
  member_id: memberId,
  tag: tagRef.describe(
    'The tag to apply, by name or id. A name nobody has used yet creates the tag.',
  ),
});

export const TagMemberOutput = z.object({
  memberId: z.string().describe('The member the tag is on, after following merges.'),
  tagId: z.string().describe('The tag id.'),
  name: z.string().describe('The tag’s name.'),
  created: z
    .boolean()
    .describe('False when the member already carried it — applying a tag twice is not an error.'),
});

// The item schema without its own `$schema`: nested inside a tool's draft-07
// inputSchema, a 2020-12 dialect marker is a second dialect in one document,
// which a strict client may refuse along with the whole tools/list.
const { $schema: _dialect, ...memberIdItemSchema } = z.toJSONSchema(memberId, {
  io: 'input',
  target: 'draft-7',
});

export const TagMembersInput = z
  .strictObject({
    member_ids: z
      .array(z.unknown())
      .min(1)
      .max(10_000)
      .pipe(z.array(memberId))
      // Reject the size before UUID parsing; discovery still describes the items.
      .meta({ items: memberIdItemSchema })
      .optional(),
    filter: BulkMemberFilter,
    all: z.boolean().optional().describe('Select the whole community, at most 10,000 people.'),
    dry_run: z
      .boolean()
      .optional()
      .describe('Return the real selection and changes, then roll back every write.'),
    tag: tagRef,
    remove: z.boolean().optional(),
  })
  .refine(
    (v) =>
      [v.member_ids !== undefined, v.filter !== undefined, v.all === true].filter(Boolean)
        .length === 1,
    {
      message: 'Give member_ids, filter, or all:true, exactly one.',
    },
  );

export const TagMembersOutput = z.object({
  dryRun: z.boolean().optional(),
  selected: z.int().optional(),
  tagId: z.string().describe('The tag id.'),
  name: z.string().describe('The tag’s name.'),
  action: z.enum(['added', 'removed']).describe('What the call did.'),
  memberIds: z.array(z.string()).describe('The members named, after following merges.'),
  changed: z.int().describe('Members whose assignment this call changed.'),
  unchanged: z
    .int()
    .describe('Members that already carried it (adding) or did not (removing): not an error.'),
  auditIds: z
    .array(z.string())
    .describe('One audit row per member named — the whole trail of the bulk action.'),
});

export const UntagMemberInput = z.strictObject({
  member_id: memberId,
  tag: tagRef.describe('The tag to remove, by name or id.'),
});

export const UntagMemberOutput = z.object({
  memberId: z.string().describe('The member, after following merges.'),
  tagId: z.string().describe('The tag id.'),
  name: z.string().describe('The tag’s name.'),
  removed: z.boolean().describe('False when the member did not carry it.'),
});

export const CustomFieldView = z.object({
  agentVisible: z.boolean(),
  archivedAt: z.string().optional(),
  subject: z.enum(['member', 'organisation', 'both']),
  organisationCount: z.int(),
  id: z.string().describe('The field id.'),
  key: z.string().describe('The caller’s own key: a pushed field id, or a CSV header.'),
  name: z.string().describe('What a person reads; may be renamed without breaking pushes.'),
  valueType: z.string().describe('string, url, int, number, date, boolean or enum.'),
  entityTypes: z.array(z.string()).describe('What the field applies to.'),
  description: z.string().optional().describe('What it means, when anybody said.'),
  providedBy: z
    .string()
    .optional()
    .describe('The system that created the field, when a person did not.'),
  memberCount: z.int().describe('How many members hold a value for it.'),
  createdAt: z.iso.datetime().describe('When it was first seen.'),
});

export const ListCustomFieldsInput = z.strictObject({
  include_archived: z.boolean().optional(),
  subject: z.enum(['member', 'organisation', 'both']).optional(),
  entity_type: z
    .string()
    .optional()
    .describe('Only fields that apply to this entity type, e.g. "contact".'),
});

export const ListCustomFieldsOutput = z.object({
  fields: z.array(CustomFieldView).describe('The workspace’s custom-field definitions, by key.'),
});

const SetCustomFieldFields = z.strictObject({
  subject: z.enum(['member', 'both']).optional(),
  member_id: memberId,
  field: z
    .string()
    .min(1)
    .describe('The field’s key or id. A key nobody has used yet defines the field.'),
  value: z
    .string()
    .nullable()
    .describe('The value. Null clears it, which is what omitting a custom field means to a push.'),
  value_type: z
    .enum(['string', 'url', 'int', 'number', 'date', 'boolean', 'enum'])
    .optional()
    .describe('Only used when this call defines the field; an existing field keeps its type.'),
  name: z.string().optional().describe('Only used when this call defines the field.'),
});

// The stored field type is authoritative; only the engine can resolve it.
export const SetCustomFieldInput = SetCustomFieldFields.extend({
  expected: expectedFields(SetCustomFieldFields.shape, 'value'),
});

export const SetCustomFieldOutput = z.object({
  memberId: z.string().describe('The member, after following merges.'),
  fieldId: z.string().describe('The field id.'),
  key: z.string().describe('The field’s key.'),
  name: z.string().describe('The field’s name.'),
  value: z.string().nullable().describe('The value now held, or null if it was cleared.'),
  replaced: z.boolean().describe('True when this replaced a different value.'),
  previousValue: z
    .string()
    .nullable()
    .optional()
    .describe('What the member held before, when it held anything.'),
});

export const DeleteTagInput = z.strictObject({
  dry_run: z
    .boolean()
    .optional()
    .describe(
      'Preview affected assignment counts and segments without archiving. Review before calling again without dry_run.',
    ),
  tag: tagRef.describe('The tag to delete, by name or id.'),
});

export const DeleteTagOutput = z.object({
  id: z.string().describe('The tag id, which the row keeps.'),
  name: z.string().describe('The tag’s name.'),
  deletedAt: z.iso.datetime().optional().describe('When archived; absent in a preview.'),
  dryRun: z.boolean(),
  affectedSegments: z
    .array(z.object({ id: z.uuid(), name: z.string() }))
    .describe(
      'Segments whose filters or automatic statuses reference this tag and will need fixing.',
    ),
  members: z.int().describe('Member assignments removed with it.'),
  organisations: z.int().describe('Organisation assignments removed with it.'),
});

const SetOrganisationCustomFieldInputFields = SetCustomFieldFields.omit({
  member_id: true,
  subject: true,
}).extend({
  organisation: z.string().min(1),
  subject: z.enum(['organisation', 'both']).optional(),
});
export const SetOrganisationCustomFieldInput = SetOrganisationCustomFieldInputFields.extend({
  expected: expectedFields(SetOrganisationCustomFieldInputFields.shape, 'value'),
});
export const SetOrganisationCustomFieldOutput = SetCustomFieldOutput.omit({
  memberId: true,
}).extend({ organisationId: z.string() });

const UpdateCustomFieldInputFields = z.strictObject({
  field: z.string().trim().min(1),
  agent_visible: z.boolean().optional(),
  name: z.string().trim().min(1).max(200).optional(),
  description: z.string().max(4000).optional(),
});
export const UpdateCustomFieldInput = UpdateCustomFieldInputFields.extend({
  expected: expectedFields(
    UpdateCustomFieldInputFields.shape,
    'name',
    'description',
    'agent_visible',
  ),
}).refine(
  (input) =>
    input.agent_visible !== undefined ||
    input.name !== undefined ||
    input.description !== undefined,
  { message: 'Supply at least one of agent_visible, name or description.' },
);
export const UpdateCustomFieldOutput = CustomFieldView;
