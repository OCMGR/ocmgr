import { CommunityEvent } from '@ocmgr/core';
import { z } from 'zod';

export const LUMA_API_URL = 'https://public-api.luma.com';
export const LumaConfig = z.strictObject({
  connector: z.literal('luma').optional(),
  enabled: z.boolean().default(true),
  since: z.union([z.iso.datetime({ offset: true }), z.iso.date()]).optional(),
  pageSize: z.number().int().min(1).max(100).default(50),
  trustEmails: z.boolean().default(false),
});
export type LumaConfig = z.infer<typeof LumaConfig>;
export const LumaCursor = z.strictObject({
  stream: z.enum(['events', 'registered_at', 'checked_in_at']).default('events'),
  after: z.string().nullable().default(null),
  eventAfter: z.string().nullable().default(null),
  events: z.array(CommunityEvent).default([]),
  eventIndex: z.number().int().nonnegative().default(0),
  highWater: z.string().nullable().default(null),
  previous: z.string().nullable().default(null),
  /**
   * When the walk began at the top of the listing, and the earliest start it
   * asked for. Carried through every page so that the walk's last page can
   * record what it covered (`SETTLED_KEY`).
   */
  cycleStart: z.string().nullable().default(null),
  cycleFrom: z.string().nullable().default(null),
  /**
   * A completed walk's coverage is trusted only once the next walk has listed
   * the same settled events. `listFrom` is where this walk's
   * listing starts (the window, or the pending coverage's `from` if earlier,
   * so every event the pending coverage counted is listed again); `ownDigest`
   * counts the settled events this walk lists inside the coverage it will
   * record; `verify` is the pending coverage this walk checks, and
   * `verifyDigest` what this walk lists inside it.
   */
  listFrom: z.string().nullable().default(null),
  ownDigest: z.string().nullable().default(null),
  verify: z
    .strictObject({ from: z.iso.datetime(), through: z.iso.datetime(), digest: z.string() })
    .nullable()
    .default(null),
  verifyDigest: z.string().nullable().default(null),
});
export type LumaCursor = z.infer<typeof LumaCursor>;
export const STATE_KEY = 'luma:watermarks';
export const Watermarks = z.record(z.string(), z.string());
/**
 * Every event that starts at or after `from` and settled by `through` has had
 * its final guest pass. This coverage replaces per-event completion marks,
 * so the store does not grow with the calendar's history when `since` is fixed
 * far back. A later walk must verify coverage before it is stored here.
 */
export const SETTLED_KEY = 'luma:settled';
export const SettledCoverage = z.strictObject({
  from: z.iso.datetime(),
  through: z.iso.datetime(),
});
export type SettledCoverage = z.infer<typeof SettledCoverage>;
/**
 * The coverage the last completed walk recorded, not yet trusted.
 * A listing walk can miss an event that is created, or moved across the page
 * cursor, while it runs; that event would then count as having had its final
 * pass. So the walk records what it covered here, with a digest of the
 * settled events it listed inside it, and the next walk promotes it to
 * `SETTLED_KEY` only if it lists the same ones. Until then it is used as
 * coverage; if the next walk lists something else, all coverage is dropped,
 * including older trusted coverage, and the walk after re-reads every
 * settled event's guests. A newly listed event may be inside that older band.
 */
export const PENDING_KEY = 'luma:settled-pending';
export const PendingCoverage = z.strictObject({
  from: z.iso.datetime(),
  through: z.iso.datetime(),
  digest: z.string(),
});
export type PendingCoverage = z.infer<typeof PendingCoverage>;
