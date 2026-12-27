import { RoutingFilterInput, SourceKind, type ToneLabel } from '@ocmgr/core';
import { z } from 'zod';
import type { ListActivityOptions } from './query.js';

export const ActivityRoutingDraft = z.object({
  source: SourceKind.optional(),
  event_types: z.array(z.string()).optional(),
  filter: RoutingFilterInput,
  uncarried: z
    .array(z.string())
    .describe('Feed conditions with no exact routing equivalent. Review these before saving.'),
  required: z
    .array(z.string())
    .describe('Inputs still needed by create_routing_rule. Nothing has been saved.'),
});

/** Translate only equivalent conditions. In particular, activity tags are never actor tags. */
export function activityRoutingDraft(
  options: ListActivityOptions,
): z.infer<typeof ActivityRoutingDraft> {
  const uncarried: string[] = [];
  for (const [key, present] of Object.entries({
    segment: options.segment !== undefined,
    organisation: options.organisation !== undefined,
    title: options.title !== undefined,
    date: options.since !== undefined || options.until !== undefined,
    needs_reply: options.needsReply !== undefined,
    is_contribution: options.isContribution !== undefined,
    initiated_by_member: options.initiatedByMember !== undefined,
    // Feed first contribution is across all sources; routing is first activity on this source.
    first_contribution: options.firstContribution !== undefined,
    exclude_activity_tags: Boolean(options.excludeActivityTags?.length),
    team_only: options.team === true,
    tone: options.tone?.includes('unclear') ?? false,
  }))
    if (present) uncarried.push(key);
  const tone = options.tone?.filter(
    (label): label is z.infer<typeof ToneLabel> => label !== 'unclear',
  );
  return {
    ...(options.source === undefined ? {} : { source: options.source }),
    ...(options.type === undefined ? {} : { event_types: [options.type] }),
    filter: {
      not_team: options.team === false,
      ...(options.memberId === undefined ? {} : { member: options.memberId }),
      ...(options.tags?.length ? { activity_tags: [...options.tags] } : {}),
      ...(options.actorTags?.length ? { tags: [...options.actorTags] } : {}),
      ...(tone?.length ? { tone } : {}),
    },
    uncarried,
    required: [
      'name',
      'destination_connection_id',
      'destination_channel_id or destination_user_id or destination_user_email',
      ...(options.source || options.memberId ? [] : ['source or filter.member']),
    ],
  };
}
