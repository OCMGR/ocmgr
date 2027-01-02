import { vendorBaseUrl } from '@ocmgr/core';
import { z } from 'zod';

export { vendorBaseUrl } from '@ocmgr/core';

export const MeetupConfig = z.strictObject({
  baseUrl: vendorBaseUrl(['meetup.com'], 'https://api.meetup.com/gql-ext'),
  urlname: z.string().min(1),
  pageSize: z.number().int().min(1).max(50).default(50),
});
export type MeetupConfig = z.infer<typeof MeetupConfig>;
export const MeetupCursor = z.strictObject({
  /** The group and API endpoint owning every saved edge and event ID. */
  scope: z.string().optional(),
  stream: z.enum(['members', 'events', 'rsvps']).default('members'),
  after: z.string().nullable().default(null),
  eventAfter: z.string().nullable().default(null),
  moreEvents: z.boolean().default(false),
  events: z
    .array(
      z.strictObject({
        id: z.string(),
        // Only the ID is read again. The rest is in checkpoints saved earlier.
        title: z.string().nullish(),
        dateTime: z.string().nullish(),
        eventUrl: z.string().nullish(),
      }),
    )
    .max(50)
    .default([]),
  eventIndex: z.number().int().nonnegative().default(0),
});
export type MeetupCursor = z.infer<typeof MeetupCursor>;
