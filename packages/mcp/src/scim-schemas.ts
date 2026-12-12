import { z } from 'zod';
export const ScimCreateInput = z.strictObject({
  days: z.number().int().min(30).max(730).default(365),
});
export const ScimRevokeInput = z.strictObject({ credentialId: z.string().min(1).max(255) });
export const ScimTokenOutput = z.object({
  baseUrl: z.string(),
  token: z.string(),
  credentialId: z.string(),
  expiresAt: z.string(),
});
export const ScimStatusOutput = z.object({
  state: z.enum(['connected', 'disconnected']),
  connectionId: z.string().nullable(),
  baseUrl: z.string(),
  credentials: z.array(
    z.object({
      id: z.string(),
      createdAt: z.string(),
      expiresAt: z.string(),
      lastUsedAt: z.string().nullable(),
      status: z.string(),
    }),
  ),
  activeUsers: z.number(),
  groups: z.number(),
  lastRequestAt: z.string().nullable(),
  events: z.array(
    z.object({
      id: z.string(),
      type: z.string(),
      createdAt: z.string(),
      credentialId: z.string().nullable(),
      email: z.string().optional(),
      role: z.string().optional(),
      sessionsEnded: z.number().optional(),
      agentConnectionsEnded: z.number().optional(),
    }),
  ),
});
export interface ScimAccess {
  status(): Promise<z.infer<typeof ScimStatusOutput>>;
  create(days?: number): Promise<z.infer<typeof ScimTokenOutput>>;
  rotate(): Promise<z.infer<typeof ScimTokenOutput>>;
  revoke(credentialId: string): Promise<{ revoked: boolean }>;
  remove(): Promise<{ removed: boolean }>;
}
