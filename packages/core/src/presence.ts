import { z } from 'zod';
import { CalendarDay } from './calendar.js';
import { compareInstants } from './compare.js';

const visitTime = (which: string) =>
  z.iso
    .datetime()
    .optional()
    .describe(
      `${which} on the record's UTC day. Required for event and last_seen; omit for daily_active.`,
    );
const PresenceShape = z.strictObject({
  externalId: z
    .string()
    .min(1)
    .max(512)
    .describe(
      "The account's ID on this source. For a generic source, the id you pushed for the person.",
    ),
  day: CalendarDay,
  basis: z.enum(['event', 'last_seen', 'daily_active']),
  firstAt: visitTime('The first observed time'),
  lastAt: visitTime('The last observed time'),
});
type PresenceShape = z.infer<typeof PresenceShape>;

function refine(v: PresenceShape, ctx: z.RefinementCtx, dateOnlySnapshots: boolean): void {
  if (
    (v.firstAt && v.firstAt.slice(0, 10) !== v.day) ||
    (v.lastAt && v.lastAt.slice(0, 10) !== v.day)
  )
    ctx.addIssue({ code: 'custom', message: 'Presence timestamps must belong to the UTC day.' });
  if (v.firstAt && v.lastAt && compareInstants(v.firstAt, v.lastAt) > 0)
    ctx.addIssue({ code: 'custom', message: 'firstAt must precede lastAt.' });
  const dateOnly = dateOnlySnapshots && v.basis === 'last_seen' && !v.firstAt && !v.lastAt;
  if (v.basis !== 'daily_active' && (!v.firstAt || !v.lastAt) && !dateOnly)
    ctx.addIssue({ code: 'custom', message: 'Observed visits require firstAt and lastAt.' });
  if (v.basis === 'daily_active' && (v.firstAt || v.lastAt))
    ctx.addIssue({ code: 'custom', message: 'Daily reports do not establish visit times.' });
}

/** Source-account presence, deliberately outside identity evidence and contribution activity. */
export const PresenceSignal = PresenceShape.superRefine((v, ctx) => refine(v, ctx, false));
export type PresenceSignal = z.infer<typeof PresenceSignal>;

/**
 * Presence as an importer reads it from a report: as `PresenceSignal`,
 * except that a `last_seen` snapshot may state its day and
 * no time. Slack's member analytics export gives a last-active *date*; the day
 * is evidence, a time would be invented. Never accepted from `push_presence`,
 * whose `last_seen` still carries the snapshot's timestamps.
 */
export const ImportedPresenceSignal = PresenceShape.superRefine((v, ctx) => refine(v, ctx, true));
export type ImportedPresenceSignal = z.infer<typeof ImportedPresenceSignal>;
