import {
  addCsvToSegment,
  addSelectedToSegment,
  communityMoveCounts,
  createSegment,
  GetSegmentMemberStatusInput,
  getSegment,
  getSegmentMemberStatus,
  listSegments,
  previewSegment,
  refreshSegment,
  removeFromSegment,
  reviewSavepoint,
  type SegmentDefinition,
  SegmentMemberStatusInput,
  SegmentMemberStatusOutput,
  segmentFieldCatalogue,
  segmentHistoryFor,
  segmentStatus,
  setSegmentMemberStatus,
  updateSegment,
} from '@ocmgr/engine';
import {
  AddToSegmentInput,
  AddToSegmentOutput,
  CreateSegmentInput,
  CreateSegmentOutput,
  ListSegmentFieldsInput,
  ListSegmentFieldsOutput,
  ListSegmentsInput,
  ListSegmentsOutput,
  PreviewSegmentInput,
  PreviewSegmentOutput,
  RefreshSegmentInput,
  RefreshSegmentOutput,
  RemoveFromSegmentInput,
  RemoveFromSegmentOutput,
  SegmentHistoryInput,
  SegmentHistoryOutput,
  SegmentStatusInput,
  SegmentStatusOutput,
  UpdateSegmentInput,
} from '../schemas.js';
import { TOOL_PRIVACY } from '../tool-privacy.js';

import {
  defineTool,
  memberListOptions,
  READ,
  requireBulkCap,
  segmentDefinitionFor,
  segmentDefinitionView,
  WRITE,
} from './shared.js';

export const set_segment_member_status = defineTool({
  name: 'set_segment_member_status',
  privacy: TOOL_PRIVACY.set_segment_member_status,
  title: 'Set a contact status in a segment',
  description:
    'Set or clear a person’s status in a segment — for one member (`memberId`, in the path) or up to 500 (`memberIds`, the bulk form). Somebody added by hand keeps it on their explicit membership; somebody the filter matched keeps it on the membership the filter opened, without being pinned into the segment, and it lasts while the filter keeps matching them; somebody not in the segment is added explicitly with it, while clearing (`status: null`) for somebody not in it changes nothing and adds nobody. When the segment has a status vocabulary, a status outside it is refused. Does not change the segment filter.',
  input: SegmentMemberStatusInput,
  output: SegmentMemberStatusOutput,
  annotations: WRITE('Set segment member status', true),
  write: true,
  cli: 'ocmgr segments set-status',
  route: 'POST /v1/segments/{segment}/members/{memberId}/status',
  handler: (ctx, input) => ctx.run((tx) => setSegmentMemberStatus(tx, input, ctx.actor)),
});

export const get_segment_member_status = defineTool({
  name: 'get_segment_member_status',
  privacy: TOOL_PRIVACY.get_segment_member_status,
  title: 'Read a contact status in a segment',
  description: 'Read the status attached to explicit membership; null means no status is assigned.',
  input: GetSegmentMemberStatusInput,
  output: SegmentMemberStatusOutput,
  annotations: READ('Read segment member status'),
  write: false,
  cli: 'ocmgr segments member-status',
  route: 'GET /v1/segments/{segment}/members/{memberId}/status',
  handler: (ctx, input) => ctx.run((tx) => getSegmentMemberStatus(tx, input)),
});

export const list_segments = defineTool({
  name: 'list_segments',
  privacy: TOOL_PRIVACY.list_segments,
  title: 'List segments',
  description:
    'The saved audiences in this community. A segment is two things at once: a saved filter (the language of list_segment_fields, or the older query-and-filters search_members takes) and an explicit list of people somebody added by hand or through the API — `explicitCount` is the second half. Every row carries its membership: `memberCount`, `enteredLast7d`, `leftLast7d` and `evaluatedAt`, read off the materialised table in page-scoped queries. Rows also include Monday UTC sizeHistory, teamExcluded, shared sentence and usedBy counts. `segment_status` adds only `filterCount` on top of these; reach for it when you want one segment, not as a way to price a list.',
  input: ListSegmentsInput,
  output: ListSegmentsOutput,
  annotations: READ('List segments'),
  write: false,
  cli: 'ocmgr segments list',
  route: 'GET /v1/segments',
  handler: async (ctx, input) => {
    const page = await ctx.run((tx) =>
      listSegments(tx, {
        ...(input.pinned === undefined ? {} : { pinned: input.pinned }),
        ...(input.query !== undefined ? { query: input.query } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
      }),
    );
    return {
      ...page,
      segments: page.segments.map((s) => ({
        ...s,
        definition: segmentDefinitionView(s.definition),
      })),
    };
  },
});

export const create_segment = defineTool({
  name: 'create_segment',
  privacy: TOOL_PRIVACY.create_segment,
  title: 'Create a segment',
  description:
    'Save an audience. Pass `filter` (the same tree as preview_segment and search_members), or legacy `definition.filter`, to make it a live filter — "everyone tagged champion who was active since June" stays true as the community changes — or omit it for a segment whose members are only the ones somebody adds. Captures the calling actor as owner. An existing name returns created:false with the existing segment and keeps its original owner; none of the supplied filter, definition, description or statuses is applied. Use update_segment to change it.',
  input: CreateSegmentInput,
  output: CreateSegmentOutput,
  annotations: WRITE('Create a segment', true),
  write: true,
  cli: 'ocmgr segments create',
  route: 'POST /v1/segments',
  handler: async (ctx, input) => {
    const segment = await ctx.run((tx) =>
      createSegment(tx, {
        name: input.name,
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.filter !== undefined
          ? { definition: { filter: input.filter } as SegmentDefinition }
          : input.definition !== undefined
            ? { definition: segmentDefinitionFor(input.definition) }
            : {}),
        ...(input.statuses !== undefined ? { statuses: input.statuses } : {}),
        actor: ctx.actor,
      }).then(async (created) => ({
        ...(await segmentStatus(tx, created.id)),
        created: created.created,
      })),
    );
    // Past the inline bound the save only marks the segment; send the walk now,
    // after the commit, so it is not at "Refreshing…" until the hourly sweep.
    await ctx.enqueueSegmentRefresh?.().catch(() => undefined);
    return { ...segment, definition: segmentDefinitionView(segment.definition) };
  },
});

export const update_segment = defineTool({
  name: 'update_segment',
  privacy: TOOL_PRIVACY.update_segment,
  title: 'Change a segment',
  description:
    'Rename a segment, describe it, set its status vocabulary (`statuses`, at most eight, each a key, a label and one of four tones), or rewrite its saved filter. The definition is **replaced whole**, not merged — send the one you want the segment to have, and `{}` to clear the filter and leave only the people somebody added by hand. A definition that actually changed re-walks the membership in this call, so people enter and leave as a result of it; on a community too large to walk inline the segment is marked instead and `segment.refresh` does it, which is what `evaluatedAt` being absent afterwards means. Explicit membership is untouched either way: a filter that stops matching somebody a person put there does not remove them.',
  input: UpdateSegmentInput,
  output: SegmentStatusOutput,
  annotations: WRITE('Change a segment', true),
  write: true,
  cli: 'ocmgr segments update',
  route: 'PATCH /v1/segments/{id}',
  handler: async (ctx, input) => {
    const segment = await ctx.run((tx) =>
      updateSegment(tx, {
        expected: input.expected,
        segment: input.segment,
        ...(input.pinned === undefined ? {} : { pinned: input.pinned }),
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.filter !== undefined
          ? { definition: { filter: input.filter } as SegmentDefinition }
          : input.definition !== undefined
            ? { definition: segmentDefinitionFor(input.definition) }
            : {}),
        ...(input.statuses !== undefined ? { statuses: input.statuses } : {}),
        ...(input.append_status === undefined ? {} : { appendStatus: input.append_status }),
        actor: ctx.actor,
      }).then((updated) => segmentStatus(tx, updated.id)),
    );
    // As create_segment: a deferred walk is sent once the save has committed.
    await ctx.enqueueSegmentRefresh?.().catch(() => undefined);
    return { ...segment, definition: segmentDefinitionView(segment.definition) };
  },
});

export const add_to_segment = defineTool({
  name: 'add_to_segment',
  privacy: TOOL_PRIVACY.add_to_segment,
  title: 'Add members to a segment',
  description:
    'Put people in a segment explicitly. Explicit membership is kept separately from the saved filter and is never recomputed away, which is what makes "add this person to the champions list" mean something when no filter could express why. Adding somebody already in it is not an error. Select by member_ids, filter (the search/export filters), all:true, or a CSV connection_id; at most 10,000 people. dry_run previews and rolls back every change.',
  input: AddToSegmentInput,
  output: AddToSegmentOutput,
  annotations: WRITE('Add members to a segment', true),
  write: true,
  cli: 'ocmgr segments add',
  route: 'POST /v1/segments/{id}/members',
  handler: (ctx, input) =>
    ctx.run(async (tx) => {
      if (input.connection_id !== undefined)
        return reviewSavepoint(tx, input.dry_run === true, async (nested) => {
          const result = await addCsvToSegment(nested, {
            segment: input.segment,
            connectionId: input.connection_id as string,
            actor: ctx.actor,
          });
          return {
            ...result,
            selected: result.memberIds.length,
            ...(input.dry_run ? { dryRun: true } : {}),
          };
        });
      return addSelectedToSegment(tx, {
        segment: input.segment,
        ...(input.member_ids === undefined ? {} : { memberIds: input.member_ids }),
        ...(input.filter === undefined
          ? {}
          : { filter: memberListOptions({ filters: input.filter }) }),
        all: input.all ?? false,
        dryRun: input.dry_run ?? false,
        actor: ctx.actor,
      });
    }),
});

export const remove_from_segment = defineTool({
  name: 'remove_from_segment',
  privacy: TOOL_PRIVACY.remove_from_segment,
  title: 'Remove members from a segment',
  description:
    'Take people off a segment’s explicit list. It does not change the saved filter, so somebody the filter still matches stays in the segment — stillMatched names those people; notMember names requested people who were not in it.',
  input: RemoveFromSegmentInput,
  output: RemoveFromSegmentOutput,
  annotations: WRITE('Remove members from a segment', true),
  write: true,
  cli: 'ocmgr segments remove',
  route: 'POST /v1/segments/{id}/members/remove',
  handler: (ctx, input) => {
    requireBulkCap('remove_from_segment', input.member_ids);
    return ctx.run((tx) =>
      removeFromSegment(tx, {
        segment: input.segment,
        memberIds: input.member_ids,
        actor: ctx.actor,
      }),
    );
  },
});

export const segment_status = defineTool({
  name: 'segment_status',
  privacy: TOOL_PRIVACY.segment_status,
  title: 'Get a segment and who is in it',
  description:
    'One segment with its materialised membership counts: the total membership, and how much came from the filter rather than somebody adding a person by hand. Counts reflect the latest refresh; this call does not re-evaluate the filter. Includes community sizeHistory, teamExcluded, shared sentence, usedBy and durable refresh progress.',
  input: SegmentStatusInput,
  output: SegmentStatusOutput,
  annotations: READ('Get a segment and who is in it'),
  write: false,
  cli: 'ocmgr segments status',
  route: 'GET /v1/segments/{id}',
  handler: async (ctx, input) => {
    const status = await ctx.run((tx) => segmentStatus(tx, input.segment));
    return { ...status, definition: segmentDefinitionView(status.definition) };
  },
});

export const list_segment_fields = defineTool({
  name: 'list_segment_fields',
  privacy: TOOL_PRIVACY.list_segment_fields,
  title: 'List the fields a segment filter may name',
  description:
    'The vocabulary of the filter language, as data: every field a condition may name, the operators each one takes, its type, and an example condition ready to drop into a filter. Read this before writing a filter — it is a **closed** list, and an operator a field does not take, or a field that does not exist, is refused at the call that tried to save it rather than matching nobody for a fortnight. It is per workspace, so the customer’s own custom fields are in it with their real types. What is deliberately absent is the whole enrichment class — revenue, funding stage, tech stack, industry, sentiment — because none of it is a thing this graph holds.',
  input: ListSegmentFieldsInput,
  output: ListSegmentFieldsOutput,
  annotations: READ('List the fields a segment filter may name'),
  write: false,
  cli: 'ocmgr segments fields',
  route: 'GET /v1/segments/fields',
  handler: (ctx, input) =>
    ctx.run(async (tx) => {
      const { fields, ...vocabulary } = await segmentFieldCatalogue(tx);
      return {
        ...vocabulary,
        fields: (input.group === undefined
          ? fields
          : fields.filter((f) => f.group === input.group)
        ).map((f) => ({
          id: f.id,
          group: f.group,
          label: f.label,
          type: f.type,
          operators: [...f.operators],
          ...(f.values !== undefined ? { values: [...f.values] } : {}),
          description: f.description,
          example: f.example as unknown as Record<string, unknown>,
        })),
      };
    }),
});

export const preview_segment = defineTool({
  name: 'preview_segment',
  privacy: TOOL_PRIVACY.preview_segment,
  title: 'See who a filter would select',
  description:
    'Run a filter without saving it: how many members it selects, and up to ten of them. This is the call to make while you are building a filter — it compiles through the same compiler a saved segment does, so the default count matches the saved community headline. Pass team: true to preview everyone, including staff; saved headline counts still exclude staff. A filter that is not valid comes back as USAGE naming the path in the tree that is wrong, so you can fix the one condition rather than guessing. Returns the shared sentence, excluded staff count (unless team:true), and each sample member’s organisation where known. No addresses are returned: a preview is a read like any other.',
  input: PreviewSegmentInput,
  output: PreviewSegmentOutput,
  annotations: READ('See who a filter would select'),
  write: false,
  cli: 'ocmgr segments preview',
  route: 'POST /v1/segments/preview',
  handler: (ctx, input) =>
    ctx.run((tx) =>
      previewSegment(
        tx,
        Object.keys(input.filter).length === 0
          ? {}
          : {
              filter: input.filter as unknown as NonNullable<SegmentDefinition['filter']>,
            },
        input.team === undefined ? {} : { team: input.team },
      ),
    ),
});

export const segment_history = defineTool({
  name: 'segment_history',
  privacy: TOOL_PRIVACY.segment_history,
  title: 'Who entered and left a segment',
  description:
    'A segment’s arrivals and departures, newest first — the thing a saved search cannot tell you and a segment can. Each transition says who moved, which way, when, and which hook or job moved them. One membership becomes two entries if it has since closed. Filter by direction; totals cover the whole since-window regardless of direction or pagination. Opt into title and organisation with include; no addresses are returned.',
  input: SegmentHistoryInput,
  output: SegmentHistoryOutput,
  annotations: READ('Who entered and left a segment'),
  write: false,
  cli: 'ocmgr segments history',
  route: 'GET /v1/segments/{id}/history',
  handler: (ctx, input) =>
    ctx.run(async (tx) => {
      // By name or by id, like every other segment call; `segmentHistory`
      // itself takes an id, and a surface that only accepted one would be the
      // single place a person could not type "Champions".
      const segment = await getSegment(tx, input.segment);
      return segmentHistoryFor(tx, segment.id, {
        ...(input.direction !== undefined ? { direction: input.direction } : {}),
        ...(input.include !== undefined ? { include: input.include } : {}),
        ...(input.since !== undefined ? { since: input.since } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
      });
    }),
});

export const refresh_segment = defineTool({
  name: 'refresh_segment',
  privacy: TOOL_PRIVACY.refresh_segment,
  title: 'Re-evaluate a segment now',
  description:
    'Walk the whole community against a segment’s filter and move whoever has started or stopped matching. It is not usually needed: every write in the pipeline re-checks the segments it could have affected, and an hourly sweep catches the filters that go stale on their own (a "last 30 days" one stops matching somebody at midnight with no row moving anywhere). Reach for it after a bulk import, or when `segment_status` came back with no `evaluatedAt`, which means there is no completed evaluation of the current membership. This explicit request completes every page before returning, including without a worker. Saves may defer automatic refreshes; segment_status exposes their progress. Nobody is removed who was added explicitly.',
  input: RefreshSegmentInput,
  output: RefreshSegmentOutput,
  annotations: WRITE('Re-evaluate a segment now', true),
  write: true,
  cli: 'ocmgr segments refresh',
  route: 'POST /v1/segments/{id}/refresh',
  handler: (ctx, input) =>
    ctx.run(async (tx) => {
      const segment = await getSegment(tx, input.segment);
      const walked = await refreshSegment(tx, segment.id, {
        by: 'segment.refresh.requested',
      });
      return {
        segmentId: segment.id,
        status: 'walked' as const,
        memberCount: walked.memberCount,
        evaluatedAt: walked.evaluatedAt,
        ...(await communityMoveCounts(tx, walked)),
      };
    }),
});
