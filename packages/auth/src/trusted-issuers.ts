import { createPublicKey, randomUUID } from 'node:crypto';
import {
  AddTrustedIssuerInput,
  CopyTrustedIssuerInput,
  checkExpected,
  type TrustedIssuer,
  TrustedIssuerView,
  UpdateTrustedIssuerInput,
} from '@ocmgr/core';

export {
  AddTrustedIssuerInput,
  CopyTrustedIssuerInput,
  type TrustedIssuer,
  TrustedIssuerGrant,
  TrustedIssuerView,
  UpdateTrustedIssuerInput,
} from '@ocmgr/core';

import { schema, type TenantDb } from '@ocmgr/db';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { OcmgrAuth } from './config.js';
import { trimSlash } from './mcp.js';
import { fetchDiscovery, oidcEndpointAllowed, oidcTransport, SsoError } from './sso.js';

const publicHttpsUrl = z
  .string()
  .max(2048)
  .refine((value) => {
    const url = URL.parse(value);
    return !!url && !url.hash && oidcEndpointAllowed(value);
  }, 'Use a public HTTPS URL without credentials or a fragment.');
const issuerUrl = publicHttpsUrl.refine(
  (value) => !URL.parse(value)?.search,
  'Issuer URLs cannot contain a query.',
);
const issuers = schema.authTrustedIssuer;
type IssuerRow = typeof issuers.$inferSelect;
type Auth = Pick<OcmgrAuth, 'db' | 'publicUrl'>;
type AuthTx = Parameters<Parameters<Auth['db']['transaction']>[0]>[0];

function view(row: IssuerRow): TrustedIssuer {
  const { organizationId, createdAt, updatedAt, ...rest } = row;
  return TrustedIssuerView.parse({
    ...rest,
    workspaceId: organizationId,
    createdAt: createdAt.toISOString(),
    updatedAt: updatedAt.toISOString(),
  });
}

/** The JWKS URI is discovered once and pinned. Keys themselves may rotate there.
 * The production transport is public-only, DNS-pinned, bounded, no redirects;
 * the optional fetch is a test seam, never a request-controlled setting.
 */
export async function discoverTrustedIssuer(issuer: string, fetcher = oidcTransport()) {
  if (!issuerUrl.safeParse(issuer).success)
    throw new SsoError('USAGE', 'Trusted issuers require a public HTTPS issuer URL.');
  const metadata = await fetchDiscovery(
    fetcher,
    `${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`,
  );
  try {
    if (!metadata.ok) throw new Error();
    const doc = z
      .object({ issuer: z.literal(issuer), jwks_uri: publicHttpsUrl })
      .parse(await metadata.json());
    await discoverPublicJwks(doc.jwks_uri, fetcher);
    return { issuer, jwksUri: doc.jwks_uri };
  } catch (error) {
    if (error instanceof SsoError) throw error;
    // Do not echo upstream bodies or URLs that might contain credentials.
    throw new SsoError(
      'CONFIG',
      'Issuer discovery or JWKS validation failed. Check the exact issuer URL and its public signing keys.',
    );
  }
}

/** Validate and read a pinned public key endpoint through the SSO transport. */
export async function discoverPublicJwks(jwksUri: string, fetcher = oidcTransport()) {
  if (!publicHttpsUrl.safeParse(jwksUri).success)
    throw new SsoError('USAGE', 'Signing keys require a public HTTPS JWKS URL.');
  const response = await fetchDiscovery(fetcher, jwksUri);
  try {
    if (!response.ok) throw new Error();
    const jwks = z
      .object({ keys: z.array(z.record(z.string(), z.unknown())).min(1) })
      .parse(await response.json());
    const keys = jwks.keys.filter((key) => {
      if (
        !['RSA', 'EC', 'OKP'].includes(String(key.kty)) ||
        (key.use !== undefined && key.use !== 'sig') ||
        (key.key_ops !== undefined &&
          !(Array.isArray(key.key_ops) && key.key_ops.includes('verify')))
      )
        return false;
      // Neither symmetric material nor private key fields belong in discovery.
      if (['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k'].some((field) => field in key)) return false;
      try {
        return createPublicKey({ key, format: 'jwk' }).type === 'public';
      } catch {
        return false;
      }
    });
    if (!keys.length) throw new Error();
    return { keys };
  } catch {
    throw new SsoError('CONFIG', 'JWKS validation failed. Check the public signing keys.');
  }
}

class DryRun<T> {
  constructor(readonly result: T) {}
}

/** Owner management beside SSO. Auth writes use the restricted auth handle;
 * audit writes use a separate db.tenant transaction, as SSO/SCIM do. An audit
 * failure is surfaced, but cannot roll back an already committed auth change.
 * The terminal operator exception matches ssoAccess; served callers pass userId.
 */
export function trustedIssuerAccess(
  auth: Auth,
  db: Pick<TenantDb, 'tenant'>,
  input: { workspaceId: string; userId?: string; operator?: boolean; dryRun?: boolean },
  dependencies: { fetch?: typeof fetch } = {},
) {
  const { workspaceId } = input;
  const scoped = eq(issuers.organizationId, workspaceId);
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
      throw new SsoError('FORBIDDEN', 'Trusted issuer configuration requires a workspace owner.');
  }
  async function mutate<T extends IssuerRow>(action: string, fn: (tx: AuthTx) => Promise<T>) {
    let row: T;
    try {
      row = await auth.db.transaction(async (tx) => {
        // Same lock as SSO management: copy cannot race provider replacement.
        await tx.execute(
          sql`select id from auth_organization where id = ${workspaceId}::uuid for update`,
        );
        await owner(tx);
        const result = await fn(tx);
        if (input.dryRun) throw new DryRun(result);
        return result;
      });
    } catch (error) {
      if (error instanceof DryRun) return view(error.result);
      throw error;
    }
    await db.tenant(workspaceId, async (tx) => {
      await tx.insert(schema.auditEvents).values({
        actorType: input.operator ? 'system' : 'user',
        actorId: input.operator ? null : (input.userId ?? null),
        action,
        subjects: { workspaceId, trustedIssuerId: row.id },
        after: { enabled: action === 'idp.remove_trusted_issuer' ? false : row.enabled },
      });
    });
    return view(row);
  }
  async function insert(
    tx: AuthTx,
    config: z.output<typeof AddTrustedIssuerInput>,
    discovery: { jwksUri: string },
  ) {
    const [row] = await tx
      .insert(issuers)
      .values({
        id: randomUUID(),
        organizationId: workspaceId,
        issuer: config.issuer,
        jwksUri: discovery.jwksUri,
        acceptedAudiences: [...new Set(config.acceptedAudiences ?? [trimSlash(auth.publicUrl)])],
        allowedGrants: [...new Set(config.allowedGrants)],
        enabled: config.enabled,
        createdBy: input.userId ?? null,
      })
      .onConflictDoNothing({ target: [issuers.organizationId, issuers.issuer] })
      .returning();
    if (!row) throw new SsoError('CONFLICT', 'This workspace already trusts that issuer.');
    return row;
  }
  async function setEnabled(id: string, enabled: boolean) {
    return mutate(
      enabled ? 'idp.enable_trusted_issuer' : 'idp.disable_trusted_issuer',
      async (tx) => {
        const [row] = await tx
          .update(issuers)
          .set({ enabled, updatedAt: new Date() })
          .where(and(scoped, eq(issuers.id, id)))
          .returning();
        if (!row) throw new SsoError('NOT_FOUND', 'Trusted issuer not found in this workspace.');
        return row;
      },
    );
  }
  return {
    assertOwner: () => owner(),
    async list() {
      await owner();
      return (
        await auth.db.select().from(issuers).where(scoped).orderBy(issuers.issuer, issuers.id)
      ).map(view);
    },
    async add(raw: z.input<typeof AddTrustedIssuerInput>) {
      await owner();
      const config = AddTrustedIssuerInput.parse(raw);
      const discovery = await discoverTrustedIssuer(config.issuer, dependencies.fetch);
      return mutate('idp.add_trusted_issuer', (tx) => insert(tx, config, discovery));
    },
    async update(id: string, raw: z.input<typeof UpdateTrustedIssuerInput>) {
      const { expected, ...config } = UpdateTrustedIssuerInput.parse(raw);
      return mutate('idp.update_trusted_issuer', async (tx) => {
        if (expected) {
          const [current] = await tx
            .select()
            .from(issuers)
            .where(and(scoped, eq(issuers.id, id)));
          if (!current)
            throw new SsoError('NOT_FOUND', 'Trusted issuer not found in this workspace.');
          checkExpected(expected, view(current), ['acceptedAudiences', 'allowedGrants']);
        }
        const [row] = await tx
          .update(issuers)
          .set({
            ...config,
            ...(config.acceptedAudiences
              ? { acceptedAudiences: [...new Set(config.acceptedAudiences)] }
              : {}),
            ...(config.allowedGrants ? { allowedGrants: [...new Set(config.allowedGrants)] } : {}),
            updatedAt: new Date(),
          })
          .where(and(scoped, eq(issuers.id, id)))
          .returning();
        if (!row) throw new SsoError('NOT_FOUND', 'Trusted issuer not found in this workspace.');
        return row;
      });
    },
    enable: (id: string) => setEnabled(id, true),
    disable: (id: string) => setEnabled(id, false),
    async remove(id: string) {
      return mutate('idp.remove_trusted_issuer', async (tx) => {
        const [row] = await tx
          .delete(issuers)
          .where(and(scoped, eq(issuers.id, id)))
          .returning();
        if (!row) throw new SsoError('NOT_FOUND', 'Trusted issuer not found in this workspace.');
        return row;
      });
    },
    async copyFromSsoProvider(raw: z.input<typeof CopyTrustedIssuerInput>) {
      await owner();
      const config = CopyTrustedIssuerInput.parse(raw);
      // Project no secret-bearing configuration. SAML entity ids are not OIDC issuers.
      const provider = async (tx: Pick<Auth['db'], 'select'>) => {
        const [row] = await tx
          .select({
            id: schema.authSsoProvider.id,
            issuer: schema.authSsoProvider.issuer,
            oidc: sql<boolean>`${schema.authSsoProvider.oidcConfig} is not null and ${schema.authSsoProvider.samlConfig} is null`,
          })
          .from(schema.authSsoProvider)
          .where(eq(schema.authSsoProvider.organizationId, workspaceId))
          .limit(1);
        if (!row) throw new SsoError('NOT_FOUND', 'This workspace has no SSO provider.');
        if (!row.oidc) throw new SsoError('CONFIG', 'Copy requires an OIDC SSO provider.');
        return row;
      };
      const source = await provider(auth.db);
      const discovery = await discoverTrustedIssuer(source.issuer, dependencies.fetch);
      return mutate('idp.copy_trusted_issuer_from_sso', async (tx) => {
        const current = await provider(tx);
        if (current.id !== source.id || current.issuer !== source.issuer)
          throw new SsoError(
            'CONFLICT',
            'The SSO provider changed during discovery. Retry the copy.',
          );
        return insert(tx, { ...config, issuer: source.issuer }, discovery);
      });
    },
  };
}
export type TrustedIssuerAccess = ReturnType<typeof trustedIssuerAccess>;
