import { z } from 'zod';
import { ToneLabel } from './transient-body.js';

/**
 * The narrowing clauses a rule may carry.
 *
 * They are per-source by nature — a GitHub rule filters repositories, a
 * Discourse rule categories — and a rule may set none of them, which means
 * "every event of these types on this source".
 *
 * Two of them are not lists and are the interesting ones:
 *
 * - **`not_team` defaults to true.** Routing exists to tell you what the
 *   *community* is doing; a channel that also relays your own colleagues
 *   talking to each other is a channel people mute within a week, and a muted
 *   channel is a retention feature that has stopped working. Somebody who
 *   genuinely wants their own team's activity says so.
 * - **`first_time_contributor`** is the "somebody new just showed up" rule,
 *   meaning the actor has no *earlier* activity on this source at all.
 */
export const RoutingFilterInput = z
  .strictObject({
    needs_reply: z
      .strictObject({ after_hours: z.int().min(1).max(168) })
      .optional()
      .describe(
        'Unanswered community thread roots older than after_hours (1–168), excluding handled threads. Evaluated every five minutes; null thread references never match.',
      ),
    organisation_tags: z
      .array(z.string().min(1))
      .optional()
      .describe(
        'Any of these tags on the actor’s derived organisations, by case-insensitive name or id. Source may be omitted to watch all sources.',
      ),
    tone: z
      .array(ToneLabel)
      .max(4)
      .optional()
      .describe(
        'Any of these event tone labels. Unjudged events, and labels under 0.5 confidence (unclear), never match.',
      ),
    activity_tags: z
      .array(z.string().min(1))
      .optional()
      .describe('Any of these activity thread tags, by name or id; not actor tags.'),
    /**
     * Slack channels, by id (`C…`) or by name (`support` or `#support`).
     * Ids are what the destination picker stores, because a channel that is
     * renamed keeps its id and loses its name.
     */
    channel_ids: z
      .array(z.string().min(1))
      .optional()
      .describe(
        'Slack channels this rule cares about, by id (C…) or by name (support, or #support). Ids are what the channel picker stores, because a renamed channel keeps its id.',
      ),
    /** Discourse categories, by numeric id or by name. */
    category_ids: z
      .array(z.string().min(1))
      .optional()
      .describe('Discourse categories, by numeric id or by name.'),
    /** GitHub repositories, as `owner/name`. */
    repo_names: z
      .array(z.string().min(1))
      .optional()
      .describe('GitHub repositories, as owner/name.'),
    /** Only people carrying one of these tags. Case-insensitive. */
    tags: z
      .array(z.string().min(1))
      .optional()
      .describe(
        'Only people carrying one of these tags. Case-insensitive. Tags are the community’s own labels, so this is how "tell me when a champion does anything" is expressed.',
      ),
    /** Leave the workspace's own staff out. On unless it is turned off. */
    not_team: z
      .boolean()
      .optional()
      .describe(
        'Leave the workspace’s own staff out. **On unless you turn it off** — a channel that also relays your colleagues talking to each other is one people mute, and a muted channel is a routing rule that has stopped working.',
      ),
    /** Only the actor's first activity on this source. */
    first_time_contributor: z
      .boolean()
      .optional()
      .describe(
        'Only somebody’s first activity on this source, not counting badges. The "a new person just showed up" rule. Asked of the person, not the account, so a second account we have just matched to somebody who has been here a year is not announced as new.',
      ),
    /** Only this member, following merges: the "Notify me" watch (ADR 0036). */
    member: z
      .uuid()
      .optional()
      .describe(
        'Only this member, following merges. Source may be omitted to watch all sources. Cannot combine with a segment trigger.',
      ),
    /**
     * The segment a segment rule watches (ADR 0036, decision 9), by id or by
     * name on the way in and by id once stored. Only with the event types
     * `segment.entered` / `segment.left`, and they only with it.
     */
    segment: z
      .string()
      .min(1)
      .optional()
      .describe(
        'The segment a **segment rule** watches, by id or name (stored as the id): with event_types `segment.entered` and/or `segment.left`, the rule posts the member card — never message text — when somebody enters or leaves it. Only with those event types, and they only with it; a segment rule takes `not_team` and `tags` and no source clause.',
      ),
  })
  .describe(
    'The narrowing clauses. Every clause set must hold (they are ANDed) and each list matches if any of its values does (an OR). An unrecognised key is refused rather than stored, so a typo fails at this call instead of silently matching nothing.',
  );

/** Persisted rules fill defaults; request bodies keep the same optional fields. */
export const RoutingFilter = RoutingFilterInput.extend({
  not_team: RoutingFilterInput.shape.not_team.default(true),
  first_time_contributor: RoutingFilterInput.shape.first_time_contributor.default(false),
});
export type RoutingFilter = z.output<typeof RoutingFilter>;
export type RoutingFilterInput = z.input<typeof RoutingFilterInput>;
