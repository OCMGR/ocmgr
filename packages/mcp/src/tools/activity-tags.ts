import { assertTeamTagAdmin, getTag, tagActivity } from '@ocmgr/engine';
import { z } from 'zod';
import { TOOL_PRIVACY } from '../tool-privacy.js';
import { defineTool, WRITE } from './shared.js';

const input = z.strictObject({
  event_id: z.uuid(),
  also: z
    .array(z.uuid())
    .max(499)
    .optional()
    .describe('More event IDs to tag or untag atomically, at most 500 total.'),
  tag: z
    .string()
    .trim()
    .min(1)
    .describe(
      'Tag id or name. In a REST path, URL-encode names (including slashes); prefer the id returned by tag_activity.',
    ),
});
const result = z.object({
  eventId: z.uuid(),
  tagId: z.uuid(),
  name: z.string(),
  changed: z.boolean(),
});
const output = result.extend({
  results: z.array(result).optional().describe('Per-event results when also is supplied.'),
});

export const tag_activity = defineTool({
  name: 'tag_activity',
  privacy: TOOL_PRIVACY.tag_activity,
  title: 'Tag an activity thread',
  description:
    'Label the thread root using the shared tag vocabulary. The reserved team tag requires admin scope. Never reads message content. Re-evaluates routing after the write commits. No idempotency_key is needed: repeated tag assignments are already idempotent and emit no duplicate transition; key workflow completion on eventId.',
  input,
  output,
  annotations: { ...WRITE('Tag an activity thread', true), openWorldHint: true },
  write: true,
  cli: 'ocmgr activity tag',
  route: 'POST /v1/activity/{event_id}/tags',
  handler: async (ctx, input) => {
    const results = await ctx.run(async (tx) => {
      await assertTeamTagAdmin(tx, input.tag, ctx.adminEnabled === true);
      const results = [];
      for (const eventId of new Set([input.event_id, ...(input.also ?? [])]))
        results.push(await tagActivity(tx, { eventId, tag: input.tag, actor: ctx.actor }));
      return results;
    });
    for (const result of results) if (result.changed) await ctx.activityTagged?.(result.eventId);
    const first = results[0];
    if (!first) throw new Error('Activity selection returned no result');
    return { ...first, ...(input.also ? { results } : {}) };
  },
});
export const untag_activity = defineTool({
  name: 'untag_activity',
  privacy: TOOL_PRIVACY.untag_activity,
  title: 'Untag an activity thread',
  description:
    'Remove a thread label reversibly. The reserved team tag requires admin scope. Keeps attribution and audit history.',
  input,
  output,
  annotations: WRITE('Untag an activity thread', true),
  write: true,
  cli: 'ocmgr activity untag',
  route: 'DELETE /v1/activity/{event_id}/tags/{tag}',
  handler: (ctx, input) =>
    ctx.run(async (tx) => {
      await assertTeamTagAdmin(tx, input.tag, ctx.adminEnabled === true);
      const tag = (await getTag(tx, input.tag)).id;
      const results = [];
      for (const eventId of new Set([input.event_id, ...(input.also ?? [])]))
        results.push(await tagActivity(tx, { eventId, tag, remove: true, actor: ctx.actor }));
      const first = results[0];
      if (!first) throw new Error('Activity selection returned no result');
      return { ...first, ...(input.also ? { results } : {}) };
    }),
});
