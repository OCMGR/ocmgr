import { z } from 'zod';
export const ResetTwoFactorInput = z.strictObject({ userId: z.string().min(1).max(256) });
export const WorkspaceUsersOutput = z.object({
  callerId: z.string().nullable(),
  users: z.array(
    z.object({
      userId: z.string(),
      name: z.string(),
      email: z.string(),
      role: z.string(),
      joinedAt: z.string(),
      twoFactorEnabled: z.boolean(),
      passkeys: z.number().int().nonnegative(),
      provisioned: z.boolean(),
      lastSignInMethod: z.enum(['sso', 'two_factor', 'email_link', 'social', 'passkey']).nullable(),
      isCaller: z.boolean(),
    }),
  ),
  invitations: z.array(
    z.object({
      id: z.string(),
      email: z.string(),
      role: z.string().nullable(),
      expiresAt: z.string(),
    }),
  ),
});
export const AgentConnection = z.object({
  enterprise: z
    .object({
      issuerId: z.string(),
      issuer: z.string(),
      personName: z.string(),
      disconnectedAt: z.string().nullable(),
      revokedAt: z.string().nullable(),
    })
    .optional(),
  grantId: z.string(),
  clientId: z.string(),
  name: z.string(),
  uri: z.string().nullable(),
  kind: z.enum(['cimd', 'registered']),
  userId: z.string(),
  email: z.string(),
  scopes: z.array(z.string()),
  authorisedAt: z.string(),
  lastRenewedAt: z.string().nullable(),
  /** Whether the grant reaches the workspace's own MCP endpoint. */
  workspace: z.boolean(),
  /** Gateway slugs the grant reaches; tells two grants from one client URL apart. */
  gateways: z.array(z.string()),
  mine: z.boolean(),
});
/** What one grant reaches: the shape disconnect_agent's `only` and the browser revoke share. */
export const GrantTargets = z.union([
  z.strictObject({ grantId: z.string().min(1) }),
  z.strictObject({
    workspace: z.boolean().default(false).describe('The workspace’s own MCP endpoint.'),
    gateways: z
      .array(z.string().regex(/^[a-z0-9-]{1,40}$/))
      .max(50)
      .default([])
      .describe('Gateway slugs.'),
  }),
]);
export const MyWorkspacesOutput = z.object({
  person: z
    .boolean()
    .describe('False for an API key or a terminal: only this workspace is listed.'),
  workspaces: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      role: z.enum(['owner', 'member', 'viewer']).nullable(),
      current: z.boolean().describe('The workspace this connection reads and writes.'),
      mcpUrl: z
        .string()
        .nullable()
        .describe("This workspace's own MCP address; add it as a separate connector."),
    }),
  ),
});
export interface WorkspaceAccess {
  /** A viewer may read only history they authored; undefined permits workspace history. */
  historyActor?(): Promise<{ type: 'user'; id: string } | undefined>;
  /** The signed-in person's workspaces; null without a person (API key, terminal). */
  memberships?(): Promise<
    { workspaceId: string; name: string; role: 'owner' | 'member' | 'viewer' }[] | null
  >;
  reconnect?(
    clientId: string,
    grantId: string,
    dryRun?: boolean,
  ): Promise<{ reconnected: number; dryRun?: boolean }>;
  users(): Promise<z.infer<typeof WorkspaceUsersOutput>>;
  agents(): Promise<z.infer<typeof AgentConnection>[]>;
  disconnect(
    clientId: string,
    userId: string,
    only?: z.infer<typeof GrantTargets>,
  ): Promise<{ revoked: number }>;
}
