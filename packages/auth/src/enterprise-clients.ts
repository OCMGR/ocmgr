import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  AddEnterpriseClientInput,
  checkExpected,
  type EnterpriseClient,
  EnterpriseClientView,
  UpdateEnterpriseClientInput,
} from '@ocmgr/core';
import { schema, type TenantDb } from '@ocmgr/db';
import { and, eq, sql } from 'drizzle-orm';
import type { z } from 'zod';
import type { OcmgrAuth } from './config.js';
import { SsoError } from './sso.js';
import { discoverPublicJwks } from './trusted-issuers.js';

export {
  AddEnterpriseClientInput,
  type EnterpriseClient,
  EnterpriseClientAuthMethod,
  EnterpriseClientIssuance,
  EnterpriseClientView,
  UpdateEnterpriseClientInput,
} from '@ocmgr/core';

export const ENTERPRISE_CLIENT_DISCOVERY = 'ocmgr-enterprise';
export const enterpriseGrantTypes = (grants: string[]) =>
  [...new Set(grants)]
    .sort()
    .map(
      (grant) =>
        `urn:ietf:params:oauth:grant-type:${grant === 'jwt_bearer' ? 'jwt-bearer' : 'token-exchange'}`,
    );
const clients = schema.authEnterpriseClient;
const oauth = schema.oauthClient;
type Auth = Pick<OcmgrAuth, 'db'>;
type Tx = Parameters<Parameters<Auth['db']['transaction']>[0]>[0];
type Row = typeof clients.$inferSelect;
function view(row: Row, clientId: string): EnterpriseClient {
  const {
    organizationId,
    oauthClientId: _oauthId,
    createdAt,
    updatedAt,
    disabledAt,
    secretRotatedAt,
    ...rest
  } = row;
  return EnterpriseClientView.parse({
    ...rest,
    workspaceId: organizationId,
    clientId,
    createdAt: createdAt.toISOString(),
    updatedAt: updatedAt.toISOString(),
    disabledAt: disabledAt?.toISOString() ?? null,
    secretRotatedAt: secretRotatedAt?.toISOString() ?? null,
  });
}
// Matches oauth-provider 1.7.31 defaultHasher/storeClientSecret('hashed') and
// verifyStoredClientSecret: SHA-256 of UTF-8, unpadded base64url. No private imports.
function hashSecret(secret: string) {
  return createHash('sha256').update(secret, 'utf8').digest('base64url');
}
class DryRun<T> {
  constructor(readonly result: T) {}
}

/** Auth writes roll back together; tenant audit follows commit, as for SSO/trust.
 * The operator exception is terminal-only. Hosted MCP must withhold issuance;
 * accepting hosted here also keeps a future adapter from accidentally disclosing it.
 */
export function enterpriseClientAccess(
  auth: Auth,
  db: Pick<TenantDb, 'tenant'>,
  input: {
    workspaceId: string;
    userId?: string;
    operator?: boolean;
    dryRun?: boolean;
    hosted?: boolean;
  },
  dependencies: { fetch?: typeof fetch } = {},
) {
  const { workspaceId } = input;
  const scoped = eq(clients.organizationId, workspaceId);
  async function owner(tx: Pick<Auth['db'], 'select'> = auth.db) {
    if (input.operator) return;
    const [member] = input.userId
      ? await tx
          .select({ role: schema.authMember.role })
          .from(schema.authMember)
          .where(
            and(
              eq(schema.authMember.organizationId, workspaceId),
              eq(schema.authMember.userId, input.userId),
            ),
          )
          .limit(1)
          .for('share')
      : [];
    if (member?.role !== 'owner')
      throw new SsoError(
        'FORBIDDEN',
        'Enterprise client configuration requires a workspace owner.',
      );
  }
  function issuanceAllowed() {
    if (input.hosted)
      throw new SsoError('FORBIDDEN', 'Issue client secrets in Settings → Security or the CLI.');
  }
  async function find(tx: Pick<Auth['db'], 'select'>, id: string) {
    const [row] = await tx
      .select({ registration: clients, clientId: oauth.clientId })
      .from(clients)
      .innerJoin(oauth, eq(oauth.id, clients.oauthClientId))
      .where(and(scoped, eq(clients.id, id)))
      .limit(1);
    if (!row) throw new SsoError('NOT_FOUND', 'Enterprise client not found in this workspace.');
    return row;
  }
  async function mutate<T extends { client: EnterpriseClient }>(
    action: string,
    fn: (tx: Tx) => Promise<T>,
  ): Promise<T> {
    let result: T;
    try {
      result = await auth.db.transaction(async (tx) => {
        await tx.execute(
          sql`select id from auth_organization where id = ${workspaceId}::uuid for update`,
        );
        await owner(tx);
        const value = await fn(tx);
        if (input.dryRun) throw new DryRun(value);
        return value;
      });
    } catch (error) {
      if (error instanceof DryRun) return error.result;
      throw error;
    }
    await db.tenant(workspaceId, async (tx) => {
      await tx.insert(schema.auditEvents).values({
        actorType: input.operator ? 'system' : 'user',
        actorId: input.operator ? null : (input.userId ?? null),
        action,
        subjects: { workspaceId, enterpriseClientId: result.client.id },
        after: {
          enabled: action === 'idp.remove_enterprise_client' ? false : result.client.enabled,
        },
      });
    });
    return result;
  }
  async function update(
    id: string,
    raw: z.input<typeof UpdateEnterpriseClientInput>,
    action = 'idp.update_enterprise_client',
  ) {
    await owner();
    const { expected, ...config } = UpdateEnterpriseClientInput.parse(raw);
    // Discover before taking the workspace lock; re-read authority and registration inside it.
    if (config.jwksUri !== undefined) {
      const current = await find(auth.db, id);
      if (current.registration.authMethod !== 'private_key_jwt')
        throw new SsoError('USAGE', 'Secret clients cannot configure a JWKS URI.');
      await discoverPublicJwks(config.jwksUri, dependencies.fetch);
    }
    const result = await mutate(action, async (tx) => {
      const current = await find(tx, id);
      if (expected)
        checkExpected(expected, view(current.registration, current.clientId), ['allowedGrants']);
      const now = new Date();
      const [row] = await tx
        .update(clients)
        .set({
          ...config,
          ...(config.allowedGrants
            ? { allowedGrants: [...new Set(config.allowedGrants)].sort() }
            : {}),
          ...(config.enabled === undefined
            ? {}
            : { disabledAt: config.enabled ? null : (current.registration.disabledAt ?? now) }),
          updatedAt: now,
        })
        .where(and(scoped, eq(clients.id, id)))
        .returning();
      if (!row) throw new SsoError('NOT_FOUND', 'Enterprise client not found in this workspace.');
      await tx
        .update(oauth)
        .set({
          name: row.name,
          grantTypes: enterpriseGrantTypes(row.allowedGrants),
          jwksUri: row.jwksUri,
          updatedAt: now,
        })
        .where(eq(oauth.id, row.oauthClientId));
      return { client: view(row, current.clientId) };
    });
    return result.client;
  }
  return {
    assertOwner: () => owner(),
    async list() {
      await owner();
      return (
        await auth.db
          .select({ registration: clients, clientId: oauth.clientId })
          .from(clients)
          .innerJoin(oauth, eq(oauth.id, clients.oauthClientId))
          .where(scoped)
          .orderBy(clients.name, clients.id)
      ).map((r) => view(r.registration, r.clientId));
    },
    async get(id: string) {
      await owner();
      const r = await find(auth.db, id);
      return view(r.registration, r.clientId);
    },
    async add(raw: z.input<typeof AddEnterpriseClientInput>) {
      await owner();
      const config = AddEnterpriseClientInput.parse(raw);
      if (config.authMethod !== 'private_key_jwt') issuanceAllowed();
      if (config.jwksUri) await discoverPublicJwks(config.jwksUri, dependencies.fetch);
      return mutate('idp.add_enterprise_client', async (tx) => {
        const id = randomUUID();
        const clientId = `dcl_${randomBytes(24).toString('base64url')}`;
        // Previews exercise constraints/rollback but never generate or hash a credential.
        const secret =
          !input.dryRun && config.authMethod !== 'private_key_jwt'
            ? `dcs_${randomBytes(32).toString('base64url')}`
            : undefined;
        await tx.insert(oauth).values({
          id,
          clientId,
          name: config.name,
          clientSecret: secret ? hashSecret(secret) : null,
          clientDiscoveryId: ENTERPRISE_CLIENT_DISCOVERY,
          tokenEndpointAuthMethod: config.authMethod,
          jwksUri: config.jwksUri ?? null,
          grantTypes: enterpriseGrantTypes(config.allowedGrants),
          scopes: ['read', 'write', 'admin'],
        });
        const [row] = await tx
          .insert(clients)
          .values({
            id: randomUUID(),
            organizationId: workspaceId,
            oauthClientId: id,
            ...config,
            allowedGrants: [...new Set(config.allowedGrants)].sort(),
            jwksUri: config.jwksUri ?? null,
            createdBy: input.userId ?? null,
            disabledAt: config.enabled ? null : new Date(),
          })
          .returning();
        if (!row) throw new SsoError('CONFIG', 'Client registration failed.');
        return { client: view(row, clientId), ...(secret ? { clientSecret: secret } : {}) };
      });
    },
    update,
    enable: (id: string) => update(id, { enabled: true }, 'idp.enable_enterprise_client'),
    disable: (id: string) => update(id, { enabled: false }, 'idp.disable_enterprise_client'),
    async rotateSecret(id: string) {
      return mutate('idp.rotate_enterprise_client_secret', async (tx) => {
        const current = await find(tx, id);
        issuanceAllowed();
        if (current.registration.authMethod === 'private_key_jwt')
          throw new SsoError(
            'USAGE',
            'Private key clients rotate their signing keys at the pinned JWKS URI.',
          );
        const secret = input.dryRun ? undefined : `dcs_${randomBytes(32).toString('base64url')}`;
        let registration = current.registration;
        if (secret) {
          const now = new Date();
          await tx
            .update(oauth)
            .set({ clientSecret: hashSecret(secret), updatedAt: now })
            .where(eq(oauth.id, current.registration.oauthClientId));
          const [row] = await tx
            .update(clients)
            .set({ secretRotatedAt: now, updatedAt: now })
            .where(and(scoped, eq(clients.id, id)))
            .returning();
          if (!row)
            throw new SsoError('NOT_FOUND', 'Enterprise client not found in this workspace.');
          registration = row;
        }
        return {
          client: view(registration, current.clientId),
          ...(secret ? { clientSecret: secret } : {}),
        };
      });
    },
    async remove(id: string) {
      const result = await mutate('idp.remove_enterprise_client', async (tx) => {
        const current = await find(tx, id);
        // Keep the instance client inert and its id unreusable. Grant/audit history survives.
        await tx.delete(clients).where(and(scoped, eq(clients.id, id)));
        return { client: view(current.registration, current.clientId) };
      });
      return result.client;
    },
  };
}
export type EnterpriseClientAccess = ReturnType<typeof enterpriseClientAccess>;
