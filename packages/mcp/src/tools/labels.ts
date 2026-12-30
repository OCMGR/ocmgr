import {
  ArchiveCustomFieldInput,
  ArchiveCustomFieldOutput,
  archiveCustomField,
  createTag,
  deleteTag,
  listCustomFields,
  listTags,
  RequestRefusedError,
  setCustomField,
  setOrganisationCustomField,
  tagMember,
  tagSelectedMembers,
  untagMember,
  updateCustomField,
  updateTag,
} from '@ocmgr/engine';
import { ToolAccessError } from '../context.js';
import {
  CreateTagInput,
  DeleteTagInput,
  DeleteTagOutput,
  ListCustomFieldsInput,
  ListCustomFieldsOutput,
  ListTagsInput,
  ListTagsOutput,
  SetCustomFieldInput,
  SetCustomFieldOutput,
  SetOrganisationCustomFieldInput,
  SetOrganisationCustomFieldOutput,
  TagMemberInput,
  TagMemberOutput,
  TagMembersInput,
  TagMembersOutput,
  TagView,
  UntagMemberInput,
  UntagMemberOutput,
  UpdateCustomFieldInput,
  UpdateCustomFieldOutput,
  UpdateTagInput,
} from '../schemas.js';
import { TOOL_PRIVACY } from '../tool-privacy.js';

import { defineTool, memberListOptions, READ, WRITE } from './shared.js';

export const list_tags = // -------------------------------------------------------------------------
  // Tags, segments and custom fields (ADR 0023)
  // -------------------------------------------------------------------------

  defineTool({
    name: 'list_tags',
    privacy: TOOL_PRIVACY.list_tags,
    title: 'List tags',
    description:
      'Every tag in this community, with how many members carry each one. A tag is a label somebody put on a person — "champion", "speaker", "at risk" — and it is the community’s own opinion, not a fact the sources reported: tags never influence whether two accounts are treated as the same person. Use it before tagging anything, so you re-use the name that already exists instead of inventing a near-duplicate.',
    input: ListTagsInput,
    output: ListTagsOutput,
    annotations: READ('List tags'),
    write: false,
    cli: 'ocmgr tags list',
    route: 'GET /v1/tags',
    handler: (ctx, input) =>
      ctx.run((tx) =>
        listTags(tx, {
          ...(input.query !== undefined ? { query: input.query } : {}),
          includeDeleted: input.include_archived || input.include_deleted === true,
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
          ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
        }),
      ),
  });

export const create_tag = defineTool({
  name: 'create_tag',
  privacy: TOOL_PRIVACY.create_tag,
  title: 'Create a tag',
  description:
    'Define a tag so it can be applied to people. The reserved team tag requires admin scope. Creating a name that already exists returns the existing tag rather than a second one with the same name, so this is safe to call when you are not sure — which is the point, because two tags called "Champion" and "champion" are the mess this prevents. Nothing is applied to anybody by this call; tag_member does that.',
  input: CreateTagInput,
  output: TagView,
  annotations: WRITE('Create a tag', true),
  write: true,
  cli: 'ocmgr tags create',
  route: 'POST /v1/tags',
  handler: (ctx, input) =>
    ctx.run((tx) =>
      createTag(tx, {
        name: input.name,
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.entity_types !== undefined ? { entityTypes: input.entity_types } : {}),
        actor: ctx.actor,
        admin: ctx.adminEnabled === true,
      }),
    ),
});

export const update_tag = defineTool({
  name: 'update_tag',
  privacy: TOOL_PRIVACY.update_tag,
  title: 'Rename or describe a tag',
  description:
    'Rename a tag or change its description. Editing the reserved team tag requires admin scope. Everybody who carries it keeps it under the new name, and every audit row that names it still resolves, because it is the same tag. The reserved "team" tag — what marks somebody as the workspace’s own staff — cannot be renamed, and no other tag can be renamed to it.',
  input: UpdateTagInput,
  output: TagView,
  annotations: WRITE('Rename or describe a tag', true),
  write: true,
  cli: 'ocmgr tags update',
  route: 'PATCH /v1/tags/{id}',
  handler: (ctx, input) => {
    // Refuse a call that changes nothing, as `ocmgr tags update` does, to avoid
    // a `tag.updated` audit row for no change at all.
    if (input.name === undefined && input.description === undefined)
      throw new RequestRefusedError('USAGE', 'give name, description, or both');
    return ctx.run((tx) =>
      updateTag(tx, {
        expected: input.expected,
        tag: input.tag,
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        actor: ctx.actor,
        admin: ctx.adminEnabled === true,
      }),
    );
  },
});

export const tag_member = defineTool({
  name: 'tag_member',
  privacy: TOOL_PRIVACY.tag_member,
  title: 'Tag a member',
  description:
    'Put a tag on a person. The reserved team tag requires admin scope. Give the tag by name; a name nobody has used yet is created. The tag lands on the *member*, so it survives a later merge (the survivor keeps both members’ tags) and a split leaves it where it was. Tagging somebody twice is not an error and writes nothing the second time. This is an opinion you are recording, not evidence: it will never cause two accounts to be joined. No idempotency_key is needed: repeated tag assignments are already idempotent and emit no duplicate transition; key workflow completion on eventId.',
  input: TagMemberInput,
  output: TagMemberOutput,
  annotations: WRITE('Tag a member', true),
  write: true,
  cli: 'ocmgr tags add',
  route: 'POST /v1/members/{id}/tags',
  handler: (ctx, input) =>
    ctx.run((tx) =>
      tagMember(tx, {
        memberId: input.member_id,
        tag: input.tag,
        actor: ctx.actor,
        admin: ctx.adminEnabled === true,
      }),
    ),
});

export const untag_member = defineTool({
  name: 'untag_member',
  privacy: TOOL_PRIVACY.untag_member,
  title: 'Remove a tag from a member',
  description:
    'Take a tag off a person. The reserved team tag requires admin scope. The tag itself stays defined and everybody else keeps it; only this member’s assignment goes. Removing a tag the member does not have answers `removed: false` rather than failing.',
  input: UntagMemberInput,
  output: UntagMemberOutput,
  annotations: WRITE('Remove a tag from a member', true),
  write: true,
  cli: 'ocmgr tags remove',
  route: 'POST /v1/members/{id}/tags/remove',
  handler: (ctx, input) =>
    ctx.run((tx) =>
      untagMember(tx, {
        memberId: input.member_id,
        tag: input.tag,
        admin: ctx.adminEnabled === true,
      }),
    ),
});

export const tag_members = defineTool({
  name: 'tag_members',
  privacy: TOOL_PRIVACY.tag_members,
  title: 'Tag or untag many members',
  description:
    'The reserved team tag requires admin scope. Put one tag on up to 10,000 selected people at once, or take it off them with `remove: true` — tag_member and untag_member for a set, in one transaction. Every member named gets an audit row, the ones the call did not change included, so a bulk action somebody regrets can be read back exactly. Select by member_ids, filter (the export/search filters), or all:true. Selections above 10,000 are refused before any change. dry_run reports the real selection and rolls back every write. A tag is an opinion, not evidence: it never causes two accounts to be joined. No idempotency_key is needed: repeated tag assignments are already idempotent and emit no duplicate transition; key workflow completion on eventId.',
  input: TagMembersInput,
  output: TagMembersOutput,
  annotations: WRITE('Tag or untag many members', true),
  write: true,
  cli: 'ocmgr tags bulk',
  route: 'POST /v1/tags/{id}/members',
  handler: (ctx, input) =>
    ctx.run((tx) =>
      tagSelectedMembers(tx, {
        ...(input.member_ids === undefined ? {} : { memberIds: input.member_ids }),
        ...(input.filter === undefined
          ? {}
          : { filter: memberListOptions({ filters: input.filter }) }),
        all: input.all ?? false,
        dryRun: input.dry_run ?? false,
        tag: input.tag,
        ...(input.remove !== undefined ? { remove: input.remove } : {}),
        actor: ctx.actor,
        admin: ctx.adminEnabled === true,
      }),
    ),
});

export const list_custom_fields = defineTool({
  name: 'list_custom_fields',
  privacy: TOOL_PRIVACY.list_custom_fields,
  title: 'List custom fields',
  description:
    'The workspace’s own fields — whatever a customer’s CSV columns and API pushes have defined, beyond the attributes ocmgr models itself. Each says its key (what a push or an import calls it), its display name, its value type, and how many members hold a value. Read this before setting one, so you write to the field that exists rather than defining a near-duplicate key.',
  input: ListCustomFieldsInput,
  output: ListCustomFieldsOutput,
  annotations: READ('List custom fields'),
  write: false,
  cli: 'ocmgr custom-fields list',
  route: 'GET /v1/custom-fields',
  handler: (ctx, input) =>
    ctx.run((tx) =>
      listCustomFields(tx, {
        includeArchived: input.include_archived === true,
        ...(input.entity_type !== undefined ? { entityType: input.entity_type } : {}),
        ...(input.subject === undefined ? {} : { subject: input.subject }),
      }),
    ),
});

export const set_custom_field = defineTool({
  name: 'set_custom_field',
  privacy: TOOL_PRIVACY.set_custom_field,
  title: 'Set a custom field on a member',
  description:
    'Write one custom-field value for a person, replacing whatever was there — a custom field is a current value, not a history. A key nobody has used defines the field. Pass `value: null` to clear it. These are values somebody asserted about a real person: they are erased with the rest of their data on a redaction request, and they never take part in matching.',
  input: SetCustomFieldInput,
  output: SetCustomFieldOutput,
  annotations: WRITE('Set a custom field on a member', true),
  write: true,
  cli: 'ocmgr custom-fields set',
  route: 'POST /v1/members/{id}/custom-fields',
  handler: (ctx, input) =>
    ctx.run((tx) =>
      setCustomField(tx, {
        expected: input.expected,
        agentChannel: ctx.agentChannel === true,
        ...(input.subject === undefined ? {} : { subject: input.subject }),
        memberId: input.member_id,
        field: input.field,
        value: input.value,
        ...(input.value_type !== undefined ? { valueType: input.value_type } : {}),
        ...(input.name !== undefined ? { name: input.name } : {}),
        actor: ctx.actor,
      }),
    ),
});

export const delete_tag = defineTool({
  name: 'delete_tag',
  privacy: TOOL_PRIVACY.delete_tag,
  title: 'Delete a tag',
  description:
    'Archive a tag: every member loses it, and the tag itself is marked deleted rather than removed, so audit rows that name it still resolve and re-creating the name revives the same tag. First use dry_run:true to review affected segments and assignment counts. Restoring the name does not restore assignments. Use untag_member when only one person should lose it.',
  input: DeleteTagInput,
  output: DeleteTagOutput,
  annotations: WRITE('Delete a tag', true),
  write: true,
  cli: 'ocmgr tags delete',
  route: 'POST /v1/tags/{id}/delete',
  handler: (ctx, input) =>
    ctx.run((tx) =>
      deleteTag(tx, { tag: input.tag, actor: ctx.actor, dryRun: input.dry_run === true }),
    ),
});

export const set_organisation_custom_field = defineTool({
  name: 'set_organisation_custom_field',
  privacy: TOOL_PRIVACY.set_organisation_custom_field,
  title: 'Set an organisation custom field',
  description:
    'Set a corporate assertion on the canonical organisation. An unknown key defines an organisation field. Null clears the value while retaining the row. Explicit subject both shares a definition with members. Never matching evidence.',
  input: SetOrganisationCustomFieldInput,
  output: SetOrganisationCustomFieldOutput,
  annotations: WRITE('Set an organisation custom field', true),
  write: true,
  cli: 'ocmgr custom-fields set-organisation',
  route: 'POST /v1/organisations/{id}/custom-fields',
  handler: (ctx, input) =>
    ctx.run((tx) =>
      setOrganisationCustomField(tx, {
        expected: input.expected,
        agentChannel: ctx.agentChannel === true,
        organisation: input.organisation,
        field: input.field,
        value: input.value,
        actor: ctx.actor,
        ...(input.subject === undefined ? {} : { subject: input.subject }),
        ...(input.name === undefined ? {} : { name: input.name }),
        ...(input.value_type === undefined ? {} : { valueType: input.value_type }),
      }),
    ),
});

export const archive_custom_field = defineTool({
  name: 'archive_custom_field',
  privacy: TOOL_PRIVACY.archive_custom_field,
  title: 'Archive or restore a custom field',
  description:
    'Remove a custom-field definition from the catalogue and filter pickers, or restore it. Existing values, saved filters and audit history are retained. New manual values require restoration first.',
  input: ArchiveCustomFieldInput,
  output: ArchiveCustomFieldOutput,
  annotations: WRITE('Archive or restore a custom field', true),
  write: true,
  cli: 'ocmgr custom-fields delete',
  route: 'POST /v1/custom-fields/archive',
  handler: (ctx, input) => ctx.run((tx) => archiveCustomField(tx, input, ctx.actor)),
});

export const update_custom_field = defineTool({
  name: 'update_custom_field',
  privacy: TOOL_PRIVACY.update_custom_field,
  title: 'Update a custom field definition',
  description:
    'Rename or describe a custom field, or choose whether its values may reach agents in pseudonymous mode. Admin only. Existing values and the field key stay intact.',
  input: UpdateCustomFieldInput,
  output: UpdateCustomFieldOutput,
  annotations: WRITE('Update a custom field definition', true),
  write: true,
  adminOnly: true,
  cli: 'ocmgr custom-fields update',
  route: 'PATCH /v1/custom-fields/{field}',
  handler: (ctx, input) => {
    if (!ctx.adminEnabled)
      throw new ToolAccessError('FORBIDDEN', 'update_custom_field needs the admin scope.');
    return ctx.run((tx) => updateCustomField(tx, input, ctx.actor, ctx.agentChannel));
  },
});
