import {
  getOAuthProviderApi,
  type OAuthExtensionGrantHandler,
  type OAuthProviderExtension,
  type OAuthTokenResponse,
} from '@better-auth/oauth-provider';
import { schema } from '@ocmgr/db';
import { APIError } from 'better-auth/api';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { ENTERPRISE_CLIENT_DISCOVERY } from './enterprise-clients.js';
import { commitEnterpriseGrant } from './enterprise-grants.js';
import { createIdpAssertionValidator, IdpAssertionRefusal } from './idp-assertion.js';
import { idpAssertionRepository } from './idp-assertion-repository.js';
import { mcpResource, REGISTRATION_DEFAULT_SCOPES } from './mcp.js';
import type { AuthDb } from './schema.js';
import { discoverPublicJwks } from './trusted-issuers.js';

export const JWT_BEARER_GRANT = 'urn:ietf:params:oauth:grant-type:jwt-bearer';
export const TOKEN_EXCHANGE_GRANT = 'urn:ietf:params:oauth:grant-type:token-exchange';
export const ID_JAG_PROFILE = 'urn:ietf:params:oauth:grant-profile:id-jag';
export const ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token';
const ID_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:id_token';
const RequestBody = z
  .object({
    assertion: z.string().min(1).optional(),
    subject_token: z.string().min(1).optional(),
    subject_token_type: z.enum([ACCESS_TOKEN_TYPE, ID_TOKEN_TYPE]).optional(),
    actor_token: z.string().min(1).optional(),
    actor_token_type: z.enum([ACCESS_TOKEN_TYPE, ID_TOKEN_TYPE]).optional(),
    resource: z.string().optional(),
    scope: z.string().optional(),
    requested_token_type: z.literal(ACCESS_TOKEN_TYPE).optional(),
  })
  .passthrough();
function protocol(error: string, description: string): never {
  throw new APIError('BAD_REQUEST', { error, error_description: description });
}

export type AssertionRefusalLogger = (
  message: 'enterprise assertion refused',
  fields: Pick<IdpAssertionRefusal, 'step' | 'reason'>,
) => void;

/** Public provider extension: no route replacement, private imports or custom
 * signing/client-auth implementation. Library upgrades exercise this seam in
 * the same endpoint tests as the consented flow. */
export function enterpriseOAuth(options: {
  db: AuthDb;
  publicUrl: string;
  ensureResource: (resource: string) => Promise<void>;
  fetch?: typeof fetch;
  log?: AssertionRefusalLogger | undefined;
}): OAuthProviderExtension {
  const validate = createIdpAssertionValidator({
    publicUrl: options.publicUrl,
    repository: idpAssertionRepository(options.db),
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  const handler: OAuthExtensionGrantHandler = async ({ ctx, opts, grantType, provider }) => {
    const parsed = RequestBody.safeParse(ctx.body);
    if (!parsed.success) protocol('invalid_request', 'Invalid enterprise grant parameters.');
    const body = parsed.data;
    const exchange = grantType === TOKEN_EXCHANGE_GRANT;
    if (exchange ? !body.subject_token || !body.subject_token_type : !body.assertion)
      protocol('invalid_request', 'The grant requires an assertion or typed subject token.');
    if (!exchange && (body.actor_token !== undefined || body.actor_token_type !== undefined)) {
      options.log?.('enterprise assertion refused', {
        step: 'grant_request',
        reason: 'actor_not_allowed',
      });
      protocol('invalid_grant', 'The identity assertion could not be accepted.');
    }
    if (exchange && Boolean(body.actor_token) !== Boolean(body.actor_token_type))
      protocol('invalid_request', 'An actor token and its type must be supplied together.');
    const requestedScopes =
      body.scope === undefined
        ? exchange
          ? [...REGISTRATION_DEFAULT_SCOPES]
          : undefined
        : body.scope.split(/\s+/).filter(Boolean);
    const authenticated = await provider.authenticateClient({
      requireCredentials: exchange,
    });
    const { client, clientId } = authenticated;
    // Public CIMD ID-JAG remains supported. Every registered client must prove
    // its configured confidential method, for both enterprise grants.
    if (
      client.clientDiscoveryId !== 'cimd' &&
      !['client_secret_basic', 'client_secret_post', 'private_key_jwt'].includes(
        authenticated.method ?? '',
      )
    )
      protocol(
        'unauthorized_client',
        'This client is not authorized for enterprise grants; register it or use CIMD.',
      );
    if (
      exchange &&
      client.clientDiscoveryId === 'cimd' &&
      authenticated.method !== 'private_key_jwt'
    )
      protocol(
        'unauthorized_client',
        'This client authentication method cannot use token exchange.',
      );
    let resource = body.resource;
    if (!exchange && resource === undefined && clientId.startsWith('dcl_')) {
      const registrations = await options.db
        .select({ workspaceId: schema.authEnterpriseClient.organizationId })
        .from(schema.authEnterpriseClient)
        .innerJoin(
          schema.oauthClient,
          eq(schema.oauthClient.id, schema.authEnterpriseClient.oauthClientId),
        )
        .where(
          and(
            eq(schema.oauthClient.clientId, clientId),
            eq(schema.authEnterpriseClient.enabled, true),
          ),
        )
        .limit(2);
      const registration = registrations[0];
      if (registrations.length !== 1 || !registration)
        protocol('invalid_grant', 'The client must have one enabled workspace registration.');
      resource = mcpResource(options.publicUrl, registration.workspaceId);
    }
    let response: OAuthTokenResponse | undefined;
    let issuanceError: unknown;
    const result = await validate(
      {
        token: (exchange ? body.subject_token : body.assertion) as string,
        grant: exchange ? 'token_exchange' : 'jwt_bearer',
        clientId,
        ...(client.name ? { clientName: client.name } : {}),
        ...(requestedScopes === undefined ? {} : { requestedScopes }),
        ...(resource === undefined ? {} : { resource }),
        ...(body.actor_token === undefined ? {} : { actorToken: body.actor_token }),
      },
      async (identity, receipts) => {
        try {
          // Validate the effective Datum scopes, after the signed IdP ceiling and
          // live role cap. Re-authenticating would consume a client assertion twice.
          if (client.scopes && identity.scopes.some((scope) => !client.scopes?.includes(scope)))
            protocol('invalid_scope', 'The client is not permitted to request these scopes.');
          const resource = mcpResource(options.publicUrl, identity.workspaceId);
          await options.ensureResource(resource);
          response = await commitEnterpriseGrant(
            options.db,
            clientId,
            identity,
            receipts,
            async (grant) => {
              const [user] = await options.db
                .select()
                .from(schema.authUser)
                .where(eq(schema.authUser.id, identity.userId))
                .limit(1);
              if (!user) throw new IdpAssertionRefusal('not_member');
              // A request-local copy: do not change options used by ordinary grants.
              const issuer = getOAuthProviderApi(
                ctx,
                {
                  ...opts,
                  accessTokenExpiresIn: Math.min(opts.accessTokenExpiresIn ?? 3600, 3600),
                  customAccessTokenClaims: async () => ({
                    ocmgr_grant: grant.id,
                    ocmgr_enterprise: true,
                    ocmgr_grant_generation: grant.generation,
                    ...(identity.claims.act ? { act: identity.claims.act } : {}),
                  }),
                },
                grantType,
              );
              return issuer.issueTokens({
                client,
                user,
                referenceId: grant.id,
                scopes: identity.scopes,
                resources: [resource],
                ...(exchange ? { tokenResponse: { issued_token_type: ACCESS_TOKEN_TYPE } } : {}),
              });
            },
            {
              ...(authenticated.method ? { method: authenticated.method } : {}),
              clientSecret: client.clientSecret ?? null,
              jwksUri: client.jwksUri ?? null,
            },
          );
          return true;
        } catch (error) {
          issuanceError = error;
          throw error;
        }
      },
    );
    if (issuanceError instanceof APIError) throw issuanceError;
    if (result instanceof IdpAssertionRefusal) {
      options.log?.('enterprise assertion refused', { step: result.step, reason: result.reason });
      throw new APIError('BAD_REQUEST', result.toOAuthError());
    }
    if (!response) protocol('invalid_grant', 'The identity assertion could not be accepted.');
    return response;
  };
  return {
    // Stored provenance selects this resolver, never DCR metadata. The provider's
    // generic managed JWKS fetch is not DNS-pinned. Resolve public keys here and
    // hand an ephemeral inline set to its ordinary private_key_jwt verifier.
    // Never persist key material or add customer endpoints to browser origin trust.
    clientDiscovery: {
      id: ENTERPRISE_CLIENT_DISCOVERY,
      matches: (clientId) => clientId.startsWith('dcl_'),
      async resolve(_ctx, _clientId, existing) {
        if (!existing || existing.clientDiscoveryId !== ENTERPRISE_CLIENT_DISCOVERY) return null;
        if (existing.tokenEndpointAuthMethod !== 'private_key_jwt') return existing;
        if (!existing.jwksUri) return null;
        try {
          const jwks = await discoverPublicJwks(existing.jwksUri, options.fetch);
          return { ...existing, jwks: JSON.stringify(jwks) };
        } catch {
          return null;
        }
      },
    },
    grants: { [JWT_BEARER_GRANT]: handler, [TOKEN_EXCHANGE_GRANT]: handler },
    metadata: () => ({
      authorization_grant_profiles_supported: [ID_JAG_PROFILE],
    }),
  };
}
