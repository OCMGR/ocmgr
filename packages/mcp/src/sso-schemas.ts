import { z } from 'zod';
export const SsoDomainInput = z.strictObject({ domain: z.string().min(1).max(253) });
export const SsoDomainsOutput = z.object({
  domains: z.array(
    z.object({
      domain: z.string(),
      status: z.enum(['verified', 'pending']),
      txt: z.object({ name: z.string(), value: z.string() }),
      usedForSso: z.boolean(),
    }),
  ),
});
const OidcProviderInput = z.strictObject({
  protocol: z.literal('oidc').default('oidc'),
  issuer: z.url(),
  clientId: z.string().min(1).max(2048),
  clientSecret: z.string().min(1).max(16384).optional(),
  enabled: z.boolean().optional(),
  requireSso: z.boolean().optional(),
  preset: z.enum(['okta', 'auth0', 'entra', 'google', 'oidc']).optional(),
  domain: z.string().max(253).optional(),
  displayName: z.string().trim().min(1).max(40).nullable().optional(),
  tokenAuth: z.enum(['basic', 'post']).nullable().optional(),
});
const SamlProviderInput = z
  .strictObject({
    protocol: z.literal('saml'),
    metadataUrl: z.url().max(8192).optional(),
    metadataXml: z.string().min(1).max(102400).optional(),
    manual: z
      .strictObject({
        entryPoint: z.url(),
        idpEntityId: z.string().trim().min(1).max(2048),
        certificate: z.string().min(1).max(32768),
      })
      .optional(),
    refreshMetadata: z.boolean().optional(),
    enabled: z.boolean().optional(),
    requireSso: z.boolean().optional(),
    domain: z.string().max(253).optional(),
    displayName: z.string().trim().min(1).max(40).nullable().optional(),
    emailAttribute: z.string().trim().min(1).max(256).optional(),
  })
  .refine(
    (value) =>
      [
        value.metadataUrl,
        value.metadataXml,
        value.manual,
        value.refreshMetadata || undefined,
      ].filter((v) => v !== undefined).length <= 1,
    'Choose one metadata source or refreshMetadata.',
  );
export const SsoProviderInput = z.discriminatedUnion('protocol', [
  OidcProviderInput,
  SamlProviderInput,
]);
const SamlCertificate = z.object({
  fingerprint: z.string(),
  expiresAt: z.string(),
  expiresSoon: z.boolean(),
});
export const SamlDetails = z.object({
  acsUrl: z.string(),
  entityId: z.string(),
  metadataUrl: z.string(),
  nameIdFormat: z.string(),
  idpEntityId: z.string(),
  entryPoint: z.string(),
  certificates: z.array(SamlCertificate),
  idpMetadataUrl: z.string().nullable(),
  lastRefreshedAt: z.string().nullable(),
  emailAttribute: z.string(),
  attributes: z.array(z.string()),
});
export const SsoProviderOutput = z.object({
  provider: z
    .object({
      providerId: z.string(),
      protocol: z.enum(['oidc', 'saml']),
      saml: SamlDetails.nullable(),
      preset: z.string(),
      displayName: z.string().nullable(),
      tokenAuth: z.enum(['basic', 'post']),
      tokenAuthOverride: z.enum(['basic', 'post']).nullable(),
      issuer: z.string(),
      clientId: z.string(),
      clientSecretSet: z.boolean(),
      enabled: z.boolean(),
      requireSso: z.boolean(),
      domain: z.string(),
      status: z.enum(['verified', 'pending']),
      redirectUri: z.string(),
      /** Paste as the IdP's initiate-login / application login URI (app tiles). */
      startUrl: z.string(),
    })
    .nullable(),
});
export const SsoProviderSetOutput = SsoProviderOutput.extend({
  sessionsEnded: z.number().int().nonnegative(),
  agentConnectionsEnded: z.number().int().nonnegative(),
});
export const SsoTestOutput = z.object({
  protocol: z.enum(['oidc', 'saml']),
  certificates: z.array(SamlCertificate).optional(),
  issuerMatch: z.boolean(),
  authorizationEndpoint: z.string().nullable(),
  tokenEndpoint: z.string().nullable(),
  jwksUri: z.string().nullable(),
  signInUrl: z.string(),
});
export interface SsoAccess {
  assertOwner(): Promise<void>;
  listDomains(): Promise<z.infer<typeof SsoDomainsOutput>>;
  addDomain(domain: string): Promise<z.infer<typeof SsoDomainsOutput>>;
  verifyDomain(domain: string): Promise<z.infer<typeof SsoDomainsOutput>>;
  removeDomain(domain: string): Promise<{ removed: boolean }>;
  getProvider(): Promise<z.infer<typeof SsoProviderOutput>>;
  setProvider(
    input: z.infer<typeof SsoProviderInput>,
  ): Promise<z.infer<typeof SsoProviderSetOutput>>;
  removeProvider(): Promise<{ removed: boolean }>;
  testProvider(): Promise<z.infer<typeof SsoTestOutput>>;
}
