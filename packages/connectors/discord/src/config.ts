import { vendorBaseUrl } from '@ocmgr/core';
import { z } from 'zod';

export { vendorBaseUrl } from '@ocmgr/core';

export const DiscordConfig = z
  .strictObject({
    enabled: z.boolean().optional(),
    baseUrl: vendorBaseUrl(['discord.com'], 'https://discord.com/api/v10'),
    guildId: z.string().regex(/^\d+$/).optional(),
    app: z.enum(['instance', 'customer']).optional(),
    pageSize: z.number().int().min(1).max(100).default(100),
    messages: z.boolean().default(true),
  })
  .superRefine((config, ctx) => {
    if (!config.guildId && config.app !== 'instance')
      ctx.addIssue({
        code: 'custom',
        path: ['guildId'],
        message: 'Server ID is required for a customer bot.',
      });
    if (config.app === 'instance' && config.baseUrl !== 'https://discord.com/api/v10')
      ctx.addIssue({
        code: 'custom',
        path: ['baseUrl'],
        message: 'The instance bot uses the Discord API only.',
      });
  });
export type DiscordConfig = z.infer<typeof DiscordConfig>;
export const DiscordCursor = z.strictObject({
  /** Pin the chosen traversal mode until this cursor completes, despite config changes. */
  incremental: z.boolean().optional(),
  stream: z
    .enum(['members', 'channels', 'messages', 'threads', 'thread_messages', 'archives'])
    .default('members'),
  archiveChannels: z
    .array(
      z.strictObject({ id: z.string().regex(/^\d+$/), name: z.string(), type: z.number().int() }),
    )
    .max(500)
    .default([]),
  archiveIndex: z.number().int().nonnegative().default(0),
  archiveKind: z.enum(['public', 'private', 'joined']).default('public'),
  archiveBefore: z.string().nullable().default(null),
  threadBatch: z
    .strictObject({
      channels: z
        .array(z.strictObject({ id: z.string().regex(/^\d+$/), name: z.string() }))
        .min(1)
        .max(100),
      index: z.number().int().nonnegative(),
      returnTo: z.enum(['threads', 'archives', 'done']),
    })
    .optional(),
  after: z.string().nullable().default(null),
  before: z.string().nullable().default(null),
  threadAfter: z.string().regex(/^\d+$/).nullable().default(null),
  messageHighWater: z.string().regex(/^\d+$/).nullable().default(null),
  channels: z
    .array(z.strictObject({ id: z.string(), name: z.string() }))
    .max(500)
    .default([]),
  channelIndex: z.number().int().nonnegative().default(0),
});
export type DiscordCursor = z.infer<typeof DiscordCursor>;
export const DiscordPollState = z.object({
  guildId: z.string().regex(/^\d+$/),
  channels: z.record(z.string().regex(/^\d+$/), z.string().regex(/^\d+$/)),
});
