import { randomBytes, randomUUID } from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import { domainToASCII } from 'node:url';
import { isPublicRoutableHost } from '@better-auth/core/utils/host';
import { type OIDCDiscoveryDocument, selectTokenEndpointAuthMethod } from '@better-auth/sso';
import { isFreemailDomain, ssoPresetName } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import {
  EgressDestinationError,
  egressFetch,
  ResponseBodyLimitError,
  readBytesBounded,
} from '@ocmgr/egress';
import { and, eq, lt, ne, type SQL, sql } from 'drizzle-orm';
import type { OcmgrAuth } from './config.js';
import { revokeUserGrants } from './connectors.js';
import {
  manualSamlMetadata,
  normalizedSamlMetadata,
  parseSamlMetadata,
  type SamlProviderInput,
  samlSp,
} from './saml.js';
import { MAX_SSO_ROUTING_DOMAINS } from './sso-routing.js';

export class SsoError extends Error {
  constructor(
    public readonly code: 'FORBIDDEN' | 'CONFIG' | 'CONFLICT' | 'NOT_FOUND' | 'USAGE' | 'CONNECTOR',
    message: string,
    public readonly hint?: string,
  ) {
    super(message);
  }
}
export function ssoDomain(input: string): string {
  const bare = input.trim();
  // domainToASCII parses a URL host and otherwise accepts paths and escapes.
  const domain = /^[\p{L}\p{M}\p{N}.-]+$/u.test(bare) ? domainToASCII(bare.toLowerCase()) : '';
  if (
    domain.length > 253 ||
    !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain)
  )
    throw new SsoError('USAGE', 'Use a bare corporate domain, such as example.com.');
  if (isFreemailDomain(domain))
    throw new SsoError('CONFIG', 'Freemail domains cannot be used for SSO.');
  return domain;
}

/**
 * The domain used to enforce a policy on an existing account. Social providers
 * can supply Unicode email domains. Keep the stored mailbox as the account key;
 * compare its DNS name in the same ASCII form used by verified providers.
 */
function policyDomain(raw: string): string {
  // Reject ASCII URL syntax before domainToASCII, which otherwise accepts paths.
  if (!/^[a-zA-Z0-9.\u0080-\u{10ffff}-]+$/u.test(raw)) return '';
  return domainToASCII(raw).replace(/\.$/, '');
}

export function ssoPolicyEmailDomain(email: string): string {
  return /^[^@\s]+@[^@\s]+$/u.test(email) ? policyDomain(email.slice(email.indexOf('@') + 1)) : '';
}
function isTestIssuer(url: URL, origin?: string): boolean {
  return process.env.NODE_ENV === 'test' && url.hostname === '127.0.0.1' && url.origin === origin;
}

/** Discovery can name multiple vendor hosts. Browser origin trust stays local. */
export function oidcEndpointAllowed(value: string, testOrigin?: string): boolean {
  const url = URL.parse(value);
  if (!url || url.username || url.password) return false;
  return (
    isTestIssuer(url, testOrigin) ||
    (url.protocol === 'https:' && isPublicRoutableHost(url.hostname))
  );
}

/** All server-side OIDC requests use the same pinned, size-limited transport. */
export function oidcTransport(testOrigin?: string): typeof fetch {
  const publicFetch = egressFetch('deny');
  return async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (!oidcEndpointAllowed(url.href, testOrigin))
      throw new Error('OIDC endpoints require public HTTPS destinations.');
    const localTest = isTestIssuer(url, testOrigin);
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]);
    const response = await (localTest ? fetch : publicFetch)(request, {
      redirect: 'error',
      signal,
    });
    const body = response.body
      ? new Uint8Array(await readBytesBounded(response, { maxBytes: 1024 * 1024, signal }))
      : null;
    return new Response(body, { headers: response.headers, status: response.status });
  };
}

// Keep provider diagnostics and URLs out of setup errors.
export async function fetchDiscovery(fetcher: typeof fetch, url: string) {
  try {
    const response = await fetcher(url);
    if (response.status < 500) return response;
  } catch (error) {
    if (error instanceof ResponseBodyLimitError)
      throw new SsoError('CONFIG', 'The discovery document or key set exceeds 1 MiB.');
    if (error instanceof EgressDestinationError && !error.lookupFailed)
      throw new SsoError('CONFIG', 'The provider’s host has no public address. Check its URL.');
    if ((error as { cause?: Error } | null)?.cause?.message === 'unexpected redirect')
      throw new SsoError('CONFIG', 'The provider’s URL redirects. Give the final address.');
  }
  throw new SsoError(
    'CONNECTOR',
    'OIDC discovery did not succeed. The provider or its signing keys are unavailable.',
  );
}

/** Null accepts the identity; otherwise return the sign-in rejection code. */
export function acceptsOidcIdentity(
  domain: string,
  identity: {
    providerUser: { email: string };
    providerClaims: Record<string, unknown>;
    verifiedIdTokenClaims: Record<string, unknown>;
  },
): 'UNVERIFIED_SSO_EMAIL' | 'SSO_DOMAIN_MISMATCH' | null {
  const email = identity.providerUser.email;
  if (!/^[^@\s]+@[^@\s]+$/u.test(email) || email.split('@')[1]?.toLowerCase() !== domain)
    return 'SSO_DOMAIN_MISMATCH';
  // UserInfo and the signed token may each omit this optional claim.
  for (const claims of [identity.providerClaims, identity.verifiedIdTokenClaims]) {
    const verified = claims.email_verified;
    if (verified !== undefined && verified !== true && verified !== 'true')
      return 'UNVERIFIED_SSO_EMAIL';
  }
  const { iss, hd } = identity.verifiedIdTokenClaims;
  if (iss === 'https://accounts.google.com' || iss === 'accounts.google.com')
    return typeof hd === 'string' && hd.toLowerCase() === domain ? null : 'SSO_DOMAIN_MISMATCH';
  return null;
}
/** Metadata and unsolicited ACS bounces share the same existence rule. */
export async function hasSamlProvider(auth: OcmgrAuth, providerId: string): Promise<boolean> {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(providerId)) return false;
  const [provider] = await auth.db
    .select({ samlConfig: auth.tables.ssoProvider.samlConfig })
    .from(auth.tables.ssoProvider)
    .where(eq(auth.tables.ssoProvider.providerId, providerId))
    .limit(1);
  return !!provider?.samlConfig;
}

const domains = schema.authSsoDomain;
const providers = schema.authSsoProvider;
/** Exact-domain policy; only ownership of this provider's workspace is break-glass.
 * One query for known and unknown addresses; never expose account existence. */
export async function ssoRequirement(
  db: Pick<import('./schema.js').AuthDb, 'select'>,
  email: string,
  userId?: string,
) {
  const [requirement] = await db
    .select({
      providerId: providers.providerId,
      workspaceId: providers.organizationId,
      domain: providers.domain,
      displayName: sql<
        string | null
      >`coalesce(${providers.samlConfig}, ${providers.oidcConfig}, '{}')::jsonb ->> 'displayName'`,
      preset: providers.preset,
    })
    .from(providers)
    .where(
      and(
        eq(providers.domain, ssoPolicyEmailDomain(email)),
        eq(providers.enabled, true),
        eq(providers.domainVerified, true),
        eq(providers.requireSso, true),
        sql`not exists (select 1 from auth_member m join auth_user u on u.id = m.user_id
      where m.organization_id = ${providers.organizationId} and m.role = 'owner'
      and ${userId === undefined ? sql`lower(u.email) = ${email.toLowerCase()}` : sql`u.id = ${userId}`})`,
      ),
    )
    .limit(1);
  return requirement
    ? {
        ...requirement,
        label: requirement.displayName || ssoPresetName(requirement.preset),
      }
    : null;
}

type DomainRow = typeof domains.$inferSelect;
export interface OidcProviderInput {
  protocol?: 'oidc';
  issuer: string;
  clientId: string;
  clientSecret?: string;
  enabled?: boolean;
  requireSso?: boolean;
  preset?: 'okta' | 'auth0' | 'entra' | 'google' | 'oidc';
  displayName?: string | null;
  tokenAuth?: 'basic' | 'post' | null;
  domain?: string;
}
export type SsoProviderInput = OidcProviderInput | SamlProviderInput;
export function ssoTxt(row: DomainRow) {
  return {
    name: `_datum-verify.${row.domain}`,
    value: `datum-verify=${row.domainVerificationToken}`,
  };
}
export async function lookupSso(auth: OcmgrAuth, input: string) {
  let domain: string;
  try {
    domain = ssoDomain(input.includes('@') ? input.slice(input.lastIndexOf('@') + 1) : input);
  } catch {
    return { sso: false as const };
  }
  const [provider] = await enabledSsoDomains(auth, domain);
  return provider
    ? {
        sso: true as const,
        providerId: provider.providerId,
        preset: provider.preset,
        displayName: provider.displayName,
        required: provider.required,
      }
    : { sso: false as const };
}
/** One discovery predicate for local lookup and the central directory. */
async function enabledSsoDomains(auth: OcmgrAuth, domain?: string) {
  const rows = await auth.db
    .select({
      domain: providers.domain,
      providerId: providers.providerId,
      preset: providers.preset,
      required: providers.requireSso,
      // Project only the public name, never transport a provider config or secret.
      displayName: sql<
        string | null
      >`coalesce(${providers.samlConfig}, ${providers.oidcConfig}, '{}')::jsonb ->> 'displayName'`,
    })
    .from(providers)
    .where(
      and(
        eq(providers.domainVerified, true),
        eq(providers.enabled, true),
        domain === undefined ? undefined : eq(providers.domain, domain),
      ),
    )
    .orderBy(providers.domain)
    .limit(domain === undefined ? MAX_SSO_ROUTING_DOMAINS + 1 : 1);
  return rows;
}
// All cell replicas share these short-lived receipts. The fixed identifier
// lets each signed poll prune just its own namespace using the verification index.
export async function reserveSsoDomainRequest(auth: OcmgrAuth, id: string, now: number) {
  const table = schema.authVerification;
  const identifier = 'control:sso-domains';
  return auth.db.transaction(async (tx) => {
    await tx
      .delete(table)
      .where(and(eq(table.identifier, identifier), lt(table.expiresAt, new Date(now))));
    const inserted = await tx
      .insert(table)
      .values({
        id: `control:${id}`,
        identifier,
        value: '',
        expiresAt: new Date(now + 10 * 60_000),
      })
      .onConflictDoNothing()
      .returning({ id: table.id });
    return inserted.length === 1;
  });
}
export async function listEnabledSsoDomains(auth: OcmgrAuth) {
  return (await enabledSsoDomains(auth)).map(
    ({ domain, providerId, preset, displayName, required }) => ({
      domain,
      providerId,
      label: displayName || ssoPresetName(preset),
      required,
    }),
  );
}

/** No API key may administer human sign-in. A local operator already owns the database. */
export function ssoAccess(
  auth: OcmgrAuth,
  input: {
    workspaceId: string;
    userId?: string;
    operator?: boolean;
    resolveTxt?: (name: string) => Promise<string[][]>;
  },
) {
  const { workspaceId } = input;
  const scoped = eq(providers.organizationId, workspaceId);
  async function owner(tx: Pick<typeof auth.db, 'select'> = auth.db) {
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
        'Only a signed-in workspace owner can change sign-in settings. An API key cannot.',
      );
  }
  // Serialize domain/provider changes for this workspace, including removals.
  async function mutate<T>(
    fn: (tx: Parameters<Parameters<typeof auth.db.transaction>[0]>[0]) => Promise<T>,
  ) {
    return auth.db.transaction(async (tx) => {
      await tx.execute(
        sql`select id from auth_organization where id = ${workspaceId}::uuid for update`,
      );
      await owner(tx);
      const [scimBefore] = await tx
        .select()
        .from(schema.authScimManagedConnection)
        .where(
          and(
            eq(schema.authScimManagedConnection.provisioningDomainId, workspaceId),
            eq(schema.authScimManagedConnection.status, 'active'),
          ),
        );
      const result = await fn(tx);
      if (scimBefore) {
        const [after] = await tx
          .select()
          .from(schema.authScimManagedConnection)
          .where(eq(schema.authScimManagedConnection.id, scimBefore.id));
        if (after?.status !== 'active')
          auth.scim.recordAudit({
            workspaceId,
            connectionId: scimBefore.connectionId,
            action: 'scim.connection.removed',
          });
      }
      return result;
    });
  }
  async function provider() {
    await owner();
    const [row] = await auth.db.select().from(providers).where(scoped).limit(1);
    return row;
  }
  function view(row: typeof providers.$inferSelect) {
    const config = JSON.parse(row.samlConfig ?? row.oidcConfig ?? '{}');
    const saml = row.samlConfig
      ? {
          ...samlSp(auth.publicUrl, row.providerId),
          idpEntityId: config.idpMetadata.entityID as string,
          entryPoint: config.entryPoint as string,
          certificates: (config.certificateInfo as import('./saml.js').SamlCertificate[]).map(
            (cert) => ({
              ...cert,
              expiresSoon: Date.parse(cert.expiresAt) - Date.now() < 30 * 86400000,
            }),
          ),
          idpMetadataUrl: (config.metadataUrl ?? null) as string | null,
          lastRefreshedAt: (config.lastRefreshedAt ?? null) as string | null,
          emailAttribute: config.mapping.email as string,
          attributes: [config.mapping.email, 'givenName', 'surname', 'displayName'] as string[],
        }
      : null;
    return {
      providerId: row.providerId,
      protocol: row.samlConfig ? ('saml' as const) : ('oidc' as const),
      saml,
      preset: row.preset,
      displayName: (config.displayName ?? null) as string | null,
      tokenAuth:
        config.tokenEndpointAuthentication === 'client_secret_post'
          ? ('post' as const)
          : ('basic' as const),
      tokenAuthOverride: (config.tokenAuthOverride ?? null) as 'basic' | 'post' | null,
      enabled: row.enabled,
      requireSso: row.requireSso,
      issuer: row.issuer,
      clientId: String(config.clientId ?? ''),
      clientSecretSet: typeof config.clientSecret === 'string',
      domain: row.domain,
      status: row.domainVerified ? ('verified' as const) : ('pending' as const),
      redirectUri:
        saml?.acsUrl ?? `${auth.publicUrl.replace(/\/$/, '')}/auth/sso/callback/${row.providerId}`,
      startUrl: (() => {
        const url = new URL('/auth/sso/start', auth.publicUrl);
        url.searchParams.set('providerId', row.providerId);
        return url.href;
      })(),
    };
  }
  return {
    assertOwner: () => owner(),
    async listDomains() {
      await owner();
      const rows = await auth.db
        .select()
        .from(domains)
        .where(eq(domains.organizationId, workspaceId))
        .orderBy(domains.domain);
      const used = await provider();
      return {
        domains: rows.map((row) => ({
          domain: row.domain,
          status: row.domainVerified ? ('verified' as const) : ('pending' as const),
          txt: ssoTxt(row),
          usedForSso: used?.domain === row.domain,
        })),
      };
    },
    async addDomain(value: string) {
      const domain = ssoDomain(value);
      await mutate(async (tx) => {
        const [claimed] = await tx
          .select()
          .from(domains)
          .where(
            and(
              eq(domains.domain, domain),
              eq(domains.domainVerified, true),
              ne(domains.organizationId, workspaceId),
            ),
          );
        if (claimed)
          throw new SsoError('CONFLICT', 'This domain is verified by another workspace.');
        await tx
          .insert(domains)
          .values({
            id: randomBytes(12).toString('hex'),
            organizationId: workspaceId,
            domain,
            domainVerificationToken: randomBytes(16).toString('hex'),
          })
          .onConflictDoNothing();
      });
      return this.listDomains();
    },
    async verifyDomain(value: string) {
      await owner();
      const domain = ssoDomain(value);
      const where = and(eq(domains.organizationId, workspaceId), eq(domains.domain, domain));
      const [row] = await auth.db.select().from(domains).where(where);
      if (!row) throw new SsoError('NOT_FOUND', 'Add the domain before verifying it.');
      const txt = ssoTxt(row);
      let records: string[][];
      try {
        records = await (
          input.resolveTxt ?? ((name) => new Resolver({ timeout: 2500, tries: 2 }).resolveTxt(name))
        )(txt.name);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (code !== 'ENOTFOUND' && code !== 'ENODATA')
          throw new SsoError('CONNECTOR', 'DNS TXT lookup failed.');
        records = [];
      }
      if (!records.some((parts) => parts.join('').trim() === txt.value))
        throw new SsoError('CONFIG', 'The expected DNS TXT record was not found.');
      try {
        await mutate(async (tx) => {
          const result = await tx
            .update(domains)
            .set({ domainVerified: true })
            .where(and(where, eq(domains.id, row.id)))
            .returning();
          if (!result.length)
            throw new SsoError('CONFLICT', 'Domain changed during verification. Try again.');
        });
      } catch (error) {
        if ((error as { cause?: { code?: string } }).cause?.code === '23505')
          throw new SsoError('CONFLICT', 'This domain is verified by another workspace.');
        throw error;
      }
      return this.listDomains();
    },
    async removeDomain(value: string) {
      const domain = ssoDomain(value);
      await mutate(async (tx) => {
        const [used] = await tx
          .select()
          .from(providers)
          .where(and(scoped, eq(providers.domain, domain)));
        if (used)
          throw new SsoError('CONFLICT', 'Remove the SSO provider before removing its domain.');
        await tx
          .delete(domains)
          .where(and(eq(domains.organizationId, workspaceId), eq(domains.domain, domain)));
      });
      return { removed: true };
    },
    async getProvider() {
      const row = await provider();
      return { provider: row ? view(row) : null };
    },
    async setProvider(config: SsoProviderInput) {
      await owner();
      // Read configuration without holding a transaction during provider I/O.
      const [snapshot] = await auth.db.select().from(providers).where(scoped);
      const assertUnchanged = (current: typeof snapshot) => {
        if (JSON.stringify(current ?? null) !== JSON.stringify(snapshot ?? null))
          throw new SsoError('CONFLICT', 'SSO configuration changed. Retry the update.');
      };
      let preparedDomain: string | undefined;
      async function verifiedDomain(db: Pick<typeof auth.db, 'select'>, old: typeof snapshot) {
        const verified = await db
          .select()
          .from(domains)
          .where(and(eq(domains.organizationId, workspaceId), eq(domains.domainVerified, true)));
        const domain = config.domain
          ? ssoDomain(config.domain)
          : (old?.domain ?? (verified.length === 1 ? verified[0]?.domain : undefined));
        if (!domain || !verified.some((row) => row.domain === domain))
          throw new SsoError(
            config.requireSso ? 'CONFLICT' : 'CONFIG',
            'Select a verified domain before configuring SSO.',
            'Verify the domain, then enable the provider before requiring SSO.',
          );
        if (old && old.domain !== domain)
          throw new SsoError('CONFLICT', 'Remove the current provider before changing domain.');
        if (preparedDomain !== undefined && preparedDomain !== domain)
          throw new SsoError('CONFLICT', 'The verified SSO domain changed. Retry the update.');
        return domain;
      }
      let sessionsEnded = 0;
      let agentConnectionsEnded = 0;
      // Called inside the same restricted transaction as the provider update.
      async function requirement(
        tx: Parameters<Parameters<typeof auth.db.transaction>[0]>[0],
        old: typeof providers.$inferSelect | undefined,
        enabled: boolean,
        domain: string,
      ) {
        if (config.requireSso === true && !enabled)
          throw new SsoError(
            'CONFLICT',
            'SSO can only be required for an enabled, verified provider.',
            'Enable the provider and verify its domain first.',
          );
        const requireSso = enabled && (config.requireSso ?? old?.requireSso ?? false);
        const activating = requireSso && !old?.requireSso;
        const sweepSessions = config.requireSso === true;
        // Revalidate before saving so a concurrent domain revocation cannot
        // be overwritten. Activation also orders the sweep with session creation.
        const [verified] = await tx
          .select({ id: domains.id })
          .from(domains)
          .where(
            and(
              eq(domains.organizationId, workspaceId),
              eq(domains.domain, domain),
              eq(domains.domainVerified, true),
            ),
          )
          .for(sweepSessions ? 'update' : 'share');
        if (!verified) throw new SsoError('CONFLICT', 'The SSO domain is no longer verified.');
        if (sweepSessions) {
          const storedDomain = sql<string>`split_part(u.email, '@', 2)`;
          async function revokeMatching(where: SQL) {
            const affected = sql`(select u.id from auth_user u where ${where}
              and not exists (select 1 from auth_member m where m.user_id = u.id
                and m.organization_id = ${workspaceId} and m.role = 'owner'))`;
            const ended = await tx.delete(schema.authSession).where(sql`
              user_id in ${affected}
              and (auth_method is distinct from 'sso' or sso_workspace_id is distinct from ${workspaceId})
            `);
            sessionsEnded += ended.rowCount ?? 0;
            // Only activation invalidates every old consent. An existing
            // requirement can have valid grants issued after SSO sign-in.
            if (activating) {
              agentConnectionsEnded += (await revokeUserGrants(tx, auth.tables, affected))
                .connections;
            }
          }
          await revokeMatching(sql`lower(${storedDomain}) in (${domain}, ${`${domain}.`})`);
          // PostgreSQL cannot perform IDNA conversion. Walk non-ASCII accounts
          // by primary key, keeping only one page of domains and IDs in memory.
          let after: string | undefined;
          const limit = 256;
          for (;;) {
            const { rows }: { rows: { id: string; domain: string }[] } = await tx.execute(sql`
              select u.id, ${storedDomain} as domain from auth_user u
              where octet_length(${storedDomain}) <> length(${storedDomain})
                ${after === undefined ? sql`` : sql`and u.id > ${after}`}
              order by u.id limit ${limit}`);
            const ids = rows
              .filter((row) => policyDomain(row.domain) === domain)
              .map((row) => row.id);
            if (ids.length) await revokeMatching(sql`u.id = any(${sql.param(ids)}::text[])`);
            if (rows.length < limit) break;
            after = rows[rows.length - 1]?.id;
          }
        }
        return requireSso;
      }
      if (config.protocol === 'saml') {
        if (
          config.displayName != null &&
          (!config.displayName.trim() || config.displayName.trim().length > 40)
        )
          throw new SsoError('USAGE', 'Display name must be between 1 and 40 characters.');
        if (
          config.emailAttribute !== undefined &&
          (!config.emailAttribute.trim() || config.emailAttribute.length > 256)
        )
          throw new SsoError('USAGE', 'Email attribute must be between 1 and 256 characters.');
        const sources = [
          config.metadataUrl,
          config.metadataXml,
          config.manual,
          config.refreshMetadata || undefined,
        ].filter((v) => v !== undefined);
        if (sources.length > 1)
          throw new SsoError('USAGE', 'Choose one metadata source or refreshMetadata.');
        const policyOnly =
          snapshot &&
          (config.enabled === false ||
            (config.enabled === undefined && config.requireSso !== undefined)) &&
          !sources.length &&
          config.displayName === undefined &&
          config.emailAttribute === undefined;
        // Refuse a protocol change before any provider I/O; the transaction
        // re-checks against the locked row.
        if (snapshot && !snapshot.samlConfig)
          throw new SsoError('CONFLICT', 'Remove the current provider before changing protocol.');
        const prepared = policyOnly
          ? null
          : await (async () => {
              if (config.metadataUrl || config.refreshMetadata)
                preparedDomain = await verifiedDomain(auth.db, snapshot);
              const snapshotStored = JSON.parse(snapshot?.samlConfig ?? '{}');
              const metadataUrl =
                config.metadataUrl ??
                (config.metadataXml || config.manual ? null : (snapshotStored.metadataUrl ?? null));
              if (config.refreshMetadata && !metadataUrl)
                throw new SsoError(
                  'USAGE',
                  'This provider has no metadata URL. Supply replacement XML or manual settings.',
                );
              const xml =
                config.metadataUrl || config.refreshMetadata
                  ? await auth.fetchSamlMetadata(metadataUrl)
                  : (config.metadataXml ??
                    (config.manual
                      ? manualSamlMetadata(config.manual)
                      : (snapshotStored.metadataXml ?? snapshotStored.idpMetadata?.metadata)));
              if (!xml)
                throw new SsoError('USAGE', 'Supply a metadata URL, XML or manual IdP settings.');
              const metadata = parseSamlMetadata(xml, auth.ssoTestTrustedOrigin);
              return { metadataUrl, xml, metadata };
            })();
        await mutate(async (tx) => {
          const [old] = await tx.select().from(providers).where(scoped);
          assertUnchanged(old);
          if (old && !old.samlConfig)
            throw new SsoError('CONFLICT', 'Remove the current provider before changing protocol.');
          const stored = JSON.parse(old?.samlConfig ?? '{}');
          const domain = await verifiedDomain(tx, old);
          // Policy-only updates and hiding a provider do not replace its signing keys.
          if (old && policyOnly) {
            const enabled = config.enabled ?? old.enabled;
            const requireSso = await requirement(tx, old, enabled, domain);
            await tx.update(providers).set({ enabled, requireSso }).where(scoped);
            return;
          }
          if (!prepared)
            throw new SsoError('CONFLICT', 'SSO configuration changed. Retry the update.');
          const { metadataUrl, xml, metadata } = prepared;
          if (old && stored.idpMetadata.entityID !== metadata.idpEntityId)
            throw new SsoError(
              'CONFLICT',
              'Remove the current provider before changing IdP entity ID.',
            );
          const providerId = old?.providerId ?? randomUUID();
          const sp = samlSp(auth.publicUrl, providerId);
          const samlConfig = JSON.stringify({
            issuer: sp.entityId,
            audience: sp.entityId,
            callbackUrl: auth.publicUrl,
            entryPoint: metadata.entryPoint,
            idpMetadata: {
              entityID: metadata.idpEntityId,
              metadata: normalizedSamlMetadata(metadata),
            },
            metadataXml: xml,
            identifierFormat: sp.nameIdFormat,
            authnRequestsSigned: false,
            wantAssertionsSigned: false,
            mapping: { email: config.emailAttribute?.trim() ?? stored.mapping?.email ?? 'email' },
            displayName:
              config.displayName === undefined
                ? (stored.displayName ?? 'SSO')
                : (config.displayName?.trim() ?? 'SSO'),
            metadataUrl,
            certificateInfo: metadata.certificateInfo,
            lastRefreshedAt: sources.length ? new Date().toISOString() : stored.lastRefreshedAt,
          });
          const values = {
            issuer: metadata.idpEntityId,
            samlConfig,
            oidcConfig: null,
            domain,
            domainVerified: true,
            preset: 'saml',
            enabled: old ? (config.enabled ?? old.enabled) : false,
            requireSso: await requirement(
              tx,
              old,
              old ? (config.enabled ?? old.enabled) : false,
              domain,
            ),
          };
          if (old) await tx.update(providers).set(values).where(scoped);
          else
            await tx.insert(providers).values({
              ...values,
              id: randomUUID(),
              providerId,
              organizationId: workspaceId,
              userId: input.userId ?? null,
            });
        });
        return { ...(await this.getProvider()), sessionsEnded, agentConnectionsEnded };
      }
      const issuer = new URL(config.issuer);
      if (
        issuer.protocol !== 'https:' &&
        !(process.env.NODE_ENV === 'test' && issuer.hostname === '127.0.0.1')
      )
        throw new SsoError('USAGE', 'The OIDC issuer must use HTTPS.');
      if (issuer.username || issuer.password || issuer.search || issuer.hash)
        throw new SsoError(
          'USAGE',
          'The issuer must not contain credentials, a query or a fragment.',
        );
      if (
        issuer.hostname === 'login.microsoftonline.com' &&
        /^\/(common|organizations|consumers)(?:\/|$)/i.test(decodeURIComponent(issuer.pathname))
      )
        throw new SsoError(
          'USAGE',
          'Use a tenant-specific Microsoft Entra issuer, such as https://login.microsoftonline.com/<tenant-id>/v2.0; common, organizations and consumers issuers are not supported.',
        );
      if (
        config.displayName != null &&
        (!config.displayName.trim() || config.displayName.trim().length > 40)
      )
        throw new SsoError('USAGE', 'Display name must be between 1 and 40 characters.');
      if (!config.clientId.trim()) throw new SsoError('USAGE', 'Client ID is required.');
      const discoveryEndpoint = `${config.issuer.replace(/\/$/, '')}/.well-known/openid-configuration`;
      // Refuse protocol, issuer and client changes before any provider I/O;
      // the transaction re-checks these and the domain against the locked row.
      if (
        snapshot &&
        (!!snapshot.samlConfig ||
          snapshot.issuer !== config.issuer ||
          JSON.parse(snapshot.oidcConfig ?? '{}').clientId !== config.clientId)
      )
        throw new SsoError(
          'CONFLICT',
          'Remove the current provider before changing its issuer, client ID or domain.',
        );
      const discovery =
        !snapshot || config.clientSecret !== undefined || config.tokenAuth !== undefined
          ? await (async () => {
              preparedDomain = await verifiedDomain(auth.db, snapshot);
              if (!snapshot && config.clientSecret === undefined)
                throw new SsoError('USAGE', 'Client secret is required when creating a provider.');
              if (!oidcEndpointAllowed(discoveryEndpoint, auth.ssoTestTrustedOrigin))
                throw new SsoError('CONFIG', 'The OIDC issuer must use a public HTTPS endpoint.');
              const response = await fetchDiscovery(auth.fetchOidc, discoveryEndpoint);
              let doc: OIDCDiscoveryDocument;
              try {
                if (!response.ok) throw new Error();
                doc = (await response.json()) as OIDCDiscoveryDocument;
                if (
                  !doc ||
                  typeof doc !== 'object' ||
                  Array.isArray(doc) ||
                  (doc.token_endpoint_auth_methods_supported !== undefined &&
                    (!Array.isArray(doc.token_endpoint_auth_methods_supported) ||
                      !doc.token_endpoint_auth_methods_supported.every(
                        (method) => typeof method === 'string',
                      )))
                )
                  throw new Error();
              } catch {
                throw new SsoError(
                  'CONFIG',
                  'OIDC discovery did not succeed. Check the issuer URL.',
                );
              }
              if (doc.issuer !== config.issuer)
                throw new SsoError(
                  'CONFIG',
                  'The discovery issuer does not match the issuer URL exactly. Check the trailing slash.',
                );
              return doc;
            })()
          : null;
      await mutate(async (tx) => {
        const [old] = await tx.select().from(providers).where(scoped);
        assertUnchanged(old);
        const domain = await verifiedDomain(tx, old);
        // Preserve the provider id for secret rotation; issuer/client changes
        // must explicitly remove first so existing account keys cannot drift.
        if (
          old &&
          (!!old.samlConfig ||
            old.issuer !== config.issuer ||
            JSON.parse(old.oidcConfig ?? '{}').clientId !== config.clientId ||
            old.domain !== domain)
        )
          throw new SsoError(
            'CONFLICT',
            'Remove the current provider before changing its issuer, client ID or domain.',
          );
        const stored = JSON.parse(old?.oidcConfig ?? '{}');
        const tokenAuthOverride =
          config.tokenAuth === undefined ? (stored.tokenAuthOverride ?? null) : config.tokenAuth;
        let tokenEndpointAuthentication = stored.tokenEndpointAuthentication;
        if (!old || config.clientSecret !== undefined || config.tokenAuth !== undefined) {
          if (!discovery)
            throw new SsoError('CONFLICT', 'SSO configuration changed. Retry the update.');
          const doc = discovery;
          tokenEndpointAuthentication = selectTokenEndpointAuthMethod(
            doc,
            tokenAuthOverride === 'basic'
              ? 'client_secret_basic'
              : tokenAuthOverride === 'post'
                ? 'client_secret_post'
                : undefined,
          );
          if (tokenEndpointAuthentication === 'private_key_jwt')
            throw new SsoError(
              'CONFIG',
              'This provider requires private_key_jwt. Configure client_secret_basic or client_secret_post instead.',
            );
        }
        // Metadata edits retain the encrypted secret byte-for-byte. Seal only a
        // newly supplied secret, never encrypt an already sealed value again.
        const secret =
          config.clientSecret === undefined
            ? stored.clientSecret
            : JSON.parse(
                await auth.sealSsoConfig(JSON.stringify({ clientSecret: config.clientSecret })),
              ).clientSecret;
        const oidcConfig = JSON.stringify({
          ...stored,
          issuer: config.issuer,
          discoveryEndpoint,
          clientId: config.clientId,
          clientSecret: secret,
          pkce: true,
          scopes: ['openid', 'email', 'profile'],
          tokenEndpointAuthentication,
          tokenAuthOverride,
          displayName:
            config.displayName === undefined
              ? (stored.displayName ?? null)
              : (config.displayName?.trim() ?? null),
        });
        const values = {
          issuer: config.issuer,
          oidcConfig,
          domain,
          domainVerified: true,
          preset: config.preset ?? old?.preset ?? 'oidc',
          enabled: config.enabled ?? old?.enabled ?? false,
          requireSso: await requirement(tx, old, config.enabled ?? old?.enabled ?? false, domain),
        };
        if (old) await tx.update(providers).set(values).where(scoped);
        else
          await tx.insert(providers).values({
            ...values,
            id: randomUUID(),
            providerId: randomUUID(),
            organizationId: workspaceId,
            userId: input.userId ?? null,
          });
      });
      return { ...(await this.getProvider()), sessionsEnded, agentConnectionsEnded };
    },
    async removeProvider() {
      await mutate(async (tx) => {
        await tx.delete(providers).where(scoped);
      });
      return { removed: true };
    },
    async testProvider() {
      const row = await provider();
      if (!row) throw new SsoError('NOT_FOUND', 'Configure an SSO provider first.');
      if (row.samlConfig) {
        const config = JSON.parse(row.samlConfig);
        const xml = config.metadataUrl
          ? await auth.fetchSamlMetadata(config.metadataUrl)
          : config.idpMetadata.metadata;
        const metadata = parseSamlMetadata(xml, auth.ssoTestTrustedOrigin);
        if (metadata.idpEntityId !== config.idpMetadata.entityID)
          throw new SsoError(
            'CONFLICT',
            'Metadata entity ID changed. Remove the provider before changing its identity.',
          );
        // Check the saved trust too: diagnostics never silently install a new certificate.
        parseSamlMetadata(config.idpMetadata.metadata, auth.ssoTestTrustedOrigin);
        return {
          protocol: 'saml' as const,
          issuerMatch: true,
          authorizationEndpoint: metadata.entryPoint,
          tokenEndpoint: null,
          jwksUri: null,
          certificates: metadata.certificateInfo,
          signInUrl: `${auth.publicUrl.replace(/\/$/, '')}/auth/sso/start?providerId=${encodeURIComponent(row.providerId)}`,
        };
      }
      const response = await fetchDiscovery(
        auth.fetchOidc,
        `${row.issuer.replace(/\/$/, '')}/.well-known/openid-configuration`,
      );
      let doc: Record<string, unknown>;
      try {
        if (!response.ok) throw new Error();
        doc = (await response.json()) as Record<string, unknown>;
        if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error();
      } catch {
        throw new SsoError('CONFIG', 'OIDC discovery did not succeed.');
      }
      return {
        protocol: 'oidc' as const,
        issuerMatch: doc.issuer === row.issuer,
        authorizationEndpoint:
          typeof doc.authorization_endpoint === 'string' ? doc.authorization_endpoint : null,
        tokenEndpoint: typeof doc.token_endpoint === 'string' ? doc.token_endpoint : null,
        jwksUri: typeof doc.jwks_uri === 'string' ? doc.jwks_uri : null,
        signInUrl: `${auth.publicUrl.replace(/\/$/, '')}/auth/sso/start?providerId=${encodeURIComponent(row.providerId)}`,
      };
    },
  };
}
export type SsoAccess = ReturnType<typeof ssoAccess>;
