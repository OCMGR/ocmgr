import { vendorBaseUrl } from '@ocmgr/core';
import { z } from 'zod';

export { vendorBaseUrl } from '@ocmgr/core';

export const DevConfig = z.strictObject({
  baseUrl: vendorBaseUrl(['dev.to'], 'https://dev.to/api'),
  organization: z.string().min(1),
  /** Optional daily full reconciliation; no universal updated-since contract. */
  enabled: z.boolean().default(false),
  pageSize: z.number().int().min(1).max(100).default(30),
  /** Resolve public profiles; disabled/capped lookups use listing fields only. */
  profiles: z.boolean().default(true),
  /** Most unique username lookups one backfill page may spend. */
  maxProfileCalls: z.number().int().min(0).max(200).default(100),
});
export type DevConfig = z.infer<typeof DevConfig>;
export const DevCursor = z.strictObject({
  /** Bind positional pages and saved article IDs to the walk that produced them. */
  scope: z.string().optional(),
  stream: z.enum(['users', 'articles', 'comments']).default('users'),
  page: z.number().int().positive().default(1),
  articles: z
    .array(z.strictObject({ id: z.number().int(), title: z.string(), url: z.string() }))
    .max(100)
    .default([]),
  // Accept offset cursors so they restart the article idempotently.
  commentOffset: z.number().int().nonnegative().default(0),
  commentAfter: z
    .string()
    .regex(/^[0-9a-p]+$/i)
    .nullable()
    .default(null),
  articleIndex: z.number().int().nonnegative().default(0),
  moreArticles: z.boolean().default(false),
});
export type DevCursor = z.infer<typeof DevCursor>;
