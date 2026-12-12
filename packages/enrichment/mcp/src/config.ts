import { createHash } from 'node:crypto';
import { endpoint } from '@ocmgr/connector-oauth';
import { z } from 'zod';
export const McpUrl = z
  .string()
  .max(2048)
  .refine((value) => {
    try {
      const u = endpoint(value);
      return !u.search;
    } catch {
      return false;
    }
  }, 'Use HTTPS (HTTP only on loopback), without credentials, query or fragment')
  .transform((value) => new URL(value).href);
export const McpConfig = z
  .strictObject({
    url: McpUrl,
    tool: z.string().min(1).max(128),
    keyKinds: z
      .array(z.enum(['email', 'linkedin', 'domain']))
      .min(1)
      .max(3),
    argument: z.string().min(1).max(128),
    mapping: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
    costRank: z.number().int().min(0).max(1000000),
    auth: z.enum(['secret', 'oauth2', 'cimd', 'none']).default('secret'),
  })
  .refine(
    (config) =>
      config.auth !== 'none' ||
      ['localhost', '127.0.0.1', '[::1]'].includes(new URL(config.url).hostname),
    'Unauthenticated MCP is permitted only on loopback',
  );
export type McpConfig = z.infer<typeof McpConfig>;
export function mcpCacheNamespace(config: McpConfig): string {
  return `mcp:${createHash('sha256')
    .update(JSON.stringify(McpConfig.parse(config)))
    .digest('hex')}`;
}
