import {
  authorizationUrl,
  calendlyAccountGrant,
  callbackUrl,
  consumeOAuthState,
  createOAuthState,
  exchangeCode,
  isOAuthInstanceKind,
  OAUTH_APP_CREDENTIAL_NAMES,
  OAUTH_INSTANCE_TENANT_KEY,
  OAuthClientError,
  oauthInstanceApp,
  oauthInstanceGrant,
  oauthReturnUrl,
  posthogCimdClient,
  relayState,
  stripRelayState,
  usesOAuthInstanceApp,
} from '@ocmgr/connector-oauth';
import { connectorForConnection } from '@ocmgr/connectors';
import { ConnectionAuthScopes } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { appBrokerConfigured, confirmAppInstallation, policyFetch } from '@ocmgr/egress';
import {
  ConnectionNotFoundError,
  claimInstanceAppTenant,
  connectionActivated,
  finishCommonRoomOAuth,
  finishEnrichmentMcpOAuth,
  finishGatewayMcpOAuth,
  instanceAppConflict,
  readCredentials,
  readCredentialsForUpdate,
  setCredentials,
  startCommonRoomOAuth,
  startEnrichmentMcpOAuth,
  startGatewayMcpOAuth,
  statusAfterAuthorization,
  storedConnectorSettings,
} from '@ocmgr/engine';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { connectBinding } from './connect-binding.js';
import { assertConnectStart, requireConnectGet } from './connect-security.js';
import { ApiError, notFound, unauthenticated } from './errors.js';
import { posthogGrantedProject } from './posthog-project.js';
import { type ApiEnv, requireScope } from './principal.js';
import { clientIp } from './trusted-proxy.js';
import type { ServerDeps } from './types.js';

function binding(
  auth: unknown,
  config: unknown,
  credentials: Record<string, string>,
  cimd?: string,
): string {
  return connectBinding({
    auth,
    config,
    clientId: credentials.clientId,
    clientSecret: credentials.clientSecret,
    apiKey: credentials.apiKey,
    cimd,
  });
}

// Check both legs before provider I/O. A relayed attempt must never become
// a local installation if the cell configuration changes during consent.
function requireHubSpotRelay(deps: ServerDeps, redirectUri?: string) {
  if (
    (deps.hosted && (!deps.oauthRelay || !appBrokerConfigured())) ||
    (redirectUri && !deps.oauthRelay)
  )
    throw new ApiError(
      'CONFIG',
      'The shared HubSpot app is not set up on this instance. Its operator needs to configure the sign-in relay.',
    );
}

function hubspotPortalId(payload: unknown, config: Record<string, unknown>): string {
  const hubId =
    payload && typeof payload === 'object' && 'hub_id' in payload ? payload.hub_id : undefined;
  if (
    !(
      (typeof hubId === 'number' && Number.isSafeInteger(hubId) && hubId > 0) ||
      (typeof hubId === 'string' && /^[0-9]+$/.test(hubId))
    )
  )
    throw new ApiError(
      'CONFIG',
      'HubSpot did not identify the authorized portal. Reconnect to bind the account.',
    );
  if (config.hubspotPortalId !== undefined && config.hubspotPortalId !== String(hubId))
    throw new ApiError(
      'CONFIG',
      'Create a new connection to authorize a different HubSpot portal.',
    );
  return String(hubId);
}

/*
 * The instance's own OAuth app (ADR 0026's amendment): a connection
 * with no app of its own is authorised against the instance's, whose client
 * credentials come from the environment. The state's binding carries this
 * prefix, so the callback exchanges the code with the same app it started with.
 */
const INSTANCE_BINDING = 'instance:';
export function connectRouter(deps: ServerDeps): Hono<ApiEnv> {
  const app = new Hono<ApiEnv>();
  const publicUrl = deps.publicUrl ?? deps.auth?.publicUrl ?? 'http://localhost';
  app.use('/connect/:kind/*', async (c, next) => {
    const p = c.get('principal');
    if (p?.kind !== 'session' || !p.sessionId)
      throw unauthenticated('Connecting a source needs a signed-in browser session.');
    c.header('cache-control', 'no-store');
    c.header('referrer-policy', 'no-referrer');
    await next();
  });
  app.get('/connect/:kind/start', requireScope('admin'), requireConnectGet, async (c) => {
    assertConnectStart(c, publicUrl);
    const principal = c.get('principal');
    if (principal.kind !== 'session' || !principal.sessionId)
      throw unauthenticated('Sign in to connect a source.');
    const kind = c.req.param('kind');
    const id = c.req.query(kind === 'gateway' ? 'server' : 'connection');
    if (!id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))
      throw notFound('No such connection.');
    const scopes = ConnectionAuthScopes.parse(c.req.query('scopes') ?? 'source');
    if (kind === 'commonroom' || kind === 'enrichment' || kind === 'gateway')
      return c.redirect(
        await (kind === 'gateway'
          ? startGatewayMcpOAuth
          : kind === 'enrichment'
            ? startEnrichmentMcpOAuth
            : startCommonRoomOAuth)(
          deps.db,
          principal.workspaceId,
          id,
          principal.sessionId,
          publicUrl,
        ),
        302,
      );
    const url = await deps.db.tenant(principal.workspaceId, async (tx) => {
      const credentials = await readCredentials(tx, id);
      const [row] = await tx
        .select()
        .from(schema.connections)
        .where(eq(schema.connections.id, id))
        .limit(1);
      if (!row) throw new ConnectionNotFoundError(id);
      const connector = connectorForConnection(row);
      if (connector?.name !== kind || connector.setup.auth?.kind !== 'oauth2')
        throw notFound('This source does not support this OAuth connection flow.');
      const instance = usesOAuthInstanceApp(kind, row.config, credentials)
        ? oauthInstanceApp(kind)
        : undefined;
      if (instance?.kind === 'piece:hubspot') requireHubSpotRelay(deps);
      // A switch can leave the previous customer client in the vault until
      // consent succeeds. Never use it if the requested instance app is absent.
      if (kind === 'piece:google-sheets' && row.config.app === 'instance' && !instance)
        throw new ApiError('CONFIG', 'The Google Sheets instance app is not configured.');
      if (kind === 'piece:calendly' && !instance)
        throw new ApiError(
          'CONFIG',
          'Calendly OAuth requires the instance app and no stored personal access token.',
        );
      const cimd = posthogCimdClient(kind, publicUrl, credentials);
      if (kind === 'piece:posthog' && !cimd)
        throw new ApiError(
          'CONFIG',
          'PostHog OAuth requires an https OCMGR_PUBLIC_URL and no stored personal API key.',
        );
      if (!instance && !cimd && (!credentials.clientId || !credentials.clientSecret))
        throw new OAuthClientError('config');
      const redirectUri = oauthReturnUrl(publicUrl, kind, !!instance, deps.oauthRelay?.origin);
      const attempt = await createOAuthState(tx, {
        ...(instance && deps.oauthRelay ? { redirectUri } : {}),
        connectionId: id,
        kind,
        sessionId: principal.sessionId as string,
        pkce: connector.setup.auth.pkce === 'S256',
        binding: `${instance || cimd ? INSTANCE_BINDING : ''}${binding(connector.setup.auth, row.config, credentials, cimd)}`,
        ...(deps.now ? { now: deps.now() } : {}),
      });
      let auth = connector.setup.auth;
      if (kind === 'piece:hubspot' && scopes !== 'sinks') {
        const [sink] = await tx
          .select({ id: schema.sinks.id })
          .from(schema.sinks)
          .where(eq(schema.sinks.connectionId, id))
          .limit(1);
        if (!sink) {
          const { optional_scope: _writes, ...extraAuthorizeParams } =
            auth.extraAuthorizeParams ?? {};
          auth = { ...auth, extraAuthorizeParams };
        }
      }
      return authorizationUrl(auth, {
        clientId: cimd ?? instance?.clientId ?? credentials.clientId ?? '',
        redirectUri,
        config: row.config,
        ...attempt,
        state: relayState(instance ? deps.oauthRelay?.slug : undefined, attempt.state),
      });
    });
    return c.redirect(url, 302);
  });
  app.get('/connect/:kind/callback', requireScope('admin'), requireConnectGet, async (c) => {
    const principal = c.get('principal');
    if (principal.kind !== 'session' || !principal.sessionId)
      throw unauthenticated('Sign in to finish connecting this source.');
    const kind = c.req.param('kind');
    if (kind === 'commonroom' || kind === 'enrichment' || kind === 'gateway') {
      const code = c.req.query('code');
      const result = await (kind === 'gateway'
        ? finishGatewayMcpOAuth
        : kind === 'enrichment'
          ? finishEnrichmentMcpOAuth
          : finishCommonRoomOAuth)(deps.db, principal.workspaceId, principal.sessionId, publicUrl, {
        state: c.req.query('state') ?? '',
        ...(code ? { code } : {}),
        denied: c.req.query('error') !== undefined,
        // Who connected it and from where, as the generic path records.
        connectedBy: { userId: principal.userId, clientIp: clientIp(c) },
      });
      // Gateway IDs are not source IDs: /sources would try to verify and open a
      // nonexistent connection. Land on the gateway's own sheet instead, with
      // only our id and the outcome: nothing from the provider is reflected.
      if (kind === 'gateway') {
        const landing = new URL('/settings', publicUrl);
        landing.searchParams.set('section', 'agents');
        landing.searchParams.set('gateway', result.connectionId);
        landing.searchParams.set('gateway_result', result.denied ? 'denied' : 'connected');
        return c.redirect(landing.toString(), 302);
      }
      const landing = new URL('/sources', publicUrl);
      landing.searchParams.set(
        result.denied ? 'error' : 'connected',
        result.denied ? 'access_denied' : result.connectionId,
      );
      return c.redirect(landing.toString(), 302);
    }
    // Commit state consumption before provider I/O, even when the provider later fails.
    const attempt = await deps.db.tenant(principal.workspaceId, (tx) =>
      consumeOAuthState(tx, {
        state: stripRelayState(c.req.query('state') ?? '', deps.oauthRelay?.slug),
        kind,
        sessionId: principal.sessionId as string,
        ...(deps.now ? { now: deps.now() } : {}),
      }),
    );
    const landing = new URL('/sources', publicUrl);
    if (c.req.query('error') !== undefined) {
      landing.searchParams.set(
        'error',
        c.req.query('error') === 'access_denied' ? 'access_denied' : 'provider_error',
      );
      return c.redirect(landing.toString(), 302);
    }
    const code = c.req.query('code');
    if (!code || code.length > 8192)
      throw new ApiError(
        'USAGE',
        'The provider did not return an authorization code. Start again from Sources.',
      );
    const loaded = await deps.db.tenant(principal.workspaceId, async (tx) => {
      const credentials = await readCredentials(tx, attempt.connectionId);
      const [row] = await tx
        .select()
        .from(schema.connections)
        .where(eq(schema.connections.id, attempt.connectionId))
        .limit(1);
      if (!row) throw new ConnectionNotFoundError(attempt.connectionId);
      return { row, credentials };
    });
    const connector = connectorForConnection(loaded.row);
    if (connector?.name !== kind || connector.setup.auth?.kind !== 'oauth2')
      throw notFound('This source no longer supports this OAuth flow.');
    const instanceFlow = attempt.binding.startsWith(INSTANCE_BINDING);
    const expectedBinding = instanceFlow
      ? attempt.binding.slice(INSTANCE_BINDING.length)
      : attempt.binding;
    const instance = instanceFlow ? oauthInstanceApp(kind) : undefined;
    if (instance?.kind === 'piece:hubspot') requireHubSpotRelay(deps, attempt.redirectUri);
    const cimd = instanceFlow ? posthogCimdClient(kind, publicUrl, loaded.credentials) : undefined;
    if (instanceFlow && !cimd && (!instance || !isOAuthInstanceKind(kind)))
      throw new ApiError('CONFIG', "This instance's app for this source is no longer configured.");
    if (
      binding(connector.setup.auth, loaded.row.config, loaded.credentials, cimd) !== expectedBinding
    )
      throw new ApiError(
        'CONFLICT',
        'The app configuration changed during authorization. Start again.',
      );
    let tokenPayload: unknown;
    const tokens = await exchangeCode(
      connector.setup.auth,
      cimd
        ? { clientId: cimd }
        : instance
          ? {
              ...loaded.credentials,
              clientId: instance.clientId,
              clientSecret: instance.clientSecret,
            }
          : loaded.credentials,
      {
        code,
        redirectUri: attempt.redirectUri ?? callbackUrl(publicUrl, kind),
        ...(attempt.verifier ? { verifier: attempt.verifier } : {}),
      },
      {
        config: loaded.row.config,
        onPayload: (raw) => {
          tokenPayload = raw;
        },
      },
    );
    // A Sheets sink needs offline access for later deliveries. A new
    // authorization may be for a different account, so never splice the
    // previous refresh token into an incomplete consent response.
    if (
      kind === 'piece:google-sheets' &&
      (!tokens.refresh_token ||
        !tokens.scope?.split(/\s+/).includes('https://www.googleapis.com/auth/drive.file'))
    )
      throw new ApiError(
        'CONNECTOR',
        'Google Sheets needs offline access and the drive.file permission. Reconnect from Destinations and approve the requested access.',
      );
    const posthogProject = cimd
      ? await posthogGrantedProject(
          connector.setup.auth,
          loaded.row.config,
          tokenPayload,
          tokens.access_token ?? '',
        )
      : undefined;
    if (kind === 'piece:hubspot' && instance && deps.oauthRelay) {
      const portalId = hubspotPortalId(tokenPayload, loaded.row.config);
      const result = await confirmAppInstallation(
        {
          op: 'hubspot.connect',
          appId: instance.appId,
          portalId,
          token: tokens.access_token ?? '',
        },
        policyFetch,
      );
      if (result === 'claimed') throw instanceAppConflict(kind);
      if (result !== 'ok')
        throw new ApiError(
          'CONNECTOR',
          'Datum could not confirm the HubSpot installation. Start Connect again.',
        );
    }
    await deps.db.tenant(principal.workspaceId, async (tx) => {
      // Vault, graph, row: the fences `connectionActivated` below expects in that order.
      const current = await readCredentialsForUpdate(tx, attempt.connectionId, { graph: true });
      const [row] = await tx
        .select({ config: schema.connections.config })
        .from(schema.connections)
        .where(eq(schema.connections.id, attempt.connectionId))
        .limit(1);
      if (!row || binding(connector.setup.auth, row.config, current, cimd) !== expectedBinding)
        throw new ApiError(
          'CONFLICT',
          'The app configuration changed during authorization. Start again.',
        );
      // Check the authenticated population before replacing any vault credentials.
      let config = row.config;
      if (cimd && posthogProject) {
        config = { ...config, projectId: posthogProject };
        delete current.clientSecret;
        delete current.instance_grant;
        current.clientId = cimd;
        // CIMD has no environment-backed app credentials to inject or strip.
        current.app_owner = 'cimd';
      }
      if (kind === 'piece:calendly') {
        const payload = tokenPayload as Record<string, unknown> | null;
        const granted = { user: payload?.owner, organization: payload?.organization };
        if (
          typeof granted.user !== 'string' ||
          typeof granted.organization !== 'string' ||
          !connector.configSchema.safeParse({ ...storedConnectorSettings(config), ...granted })
            .success
        )
          throw new ApiError(
            'CONFIG',
            'Calendly did not identify a valid authorized user and organization.',
          );
        for (const key of ['user', 'organization'] as const)
          if (config[key] !== undefined && config[key] !== granted[key])
            throw new ApiError(
              'CONFIG',
              `Create a new connection to authorize a different Calendly ${key}.`,
            );
        config = { ...config, ...granted };
      }
      if (kind === 'piece:hubspot') {
        const portalId = hubspotPortalId(tokenPayload, config);
        config = { ...config, hubspotPortalId: portalId };
        if (instance) {
          // One HubSpot account feeds one connection at a time (ADR 0026 amendment).
          await claimInstanceAppTenant(tx, {
            kind: 'piece:hubspot',
            tenantId: portalId,
            connectionId: attempt.connectionId,
            ...(deps.now ? { now: deps.now() } : {}),
          });
        }
      }
      if (instance) {
        const tenantKey = OAUTH_INSTANCE_TENANT_KEY[instance.kind];
        for (const name of OAUTH_APP_CREDENTIAL_NAMES) delete current[name];
        current.app_owner = 'instance';
        if (instance.kind === 'piece:calendly') {
          const grant = calendlyAccountGrant(instance, attempt.connectionId, config);
          if (!grant)
            throw new ApiError('CONFIG', 'Calendly did not identify the authorized account.');
          current.instance_grant = grant;
        } else {
          current.instance_grant = oauthInstanceGrant(
            instance,
            attempt.connectionId,
            tenantKey === null ? undefined : String(config[tenantKey]),
          );
        }
        config = { ...config, app: 'instance' };
      } else if (isOAuthInstanceKind(kind)) {
        // A customer consent replaces any old instance grant on this connection.
        // Otherwise refresh would inject the instance client into customer tokens.
        delete current.app_owner;
        delete current.instance_grant;
      }
      if (
        kind === 'piece:salesforce' &&
        current.instance_url &&
        current.instance_url !== tokens.instance_url
      )
        throw new ApiError(
          'CONFIG',
          'Create a new connection to authorize a different Salesforce instance_url.',
        );
      for (const key of [
        'accessToken',
        'token',
        'access_token',
        'refresh_token',
        'expires_at',
        'scope',
        'token_type',
      ])
        delete current[key];
      await setCredentials(
        tx,
        attempt.connectionId,
        { ...current, ...tokens },
        { freshConsent: true },
      );
      await tx
        .update(schema.connections)
        .set({ config, status: statusAfterAuthorization, updatedAt: deps.now?.() ?? new Date() })
        .where(eq(schema.connections.id, attempt.connectionId));
      await connectionActivated(
        tx,
        attempt.connectionId,
        kind === 'teams' ? { grantedScopes: tokens.scope?.split(/\s+/) ?? [] } : {},
      );
      await tx.insert(schema.auditEvents).values({
        actorType: 'user',
        actorId: principal.userId,
        action: 'connection.connected',
        subjects: {
          connectionId: attempt.connectionId,
          kind,
          ...(instance || cimd ? { app: 'instance' } : {}),
          clientIp: clientIp(c),
        },
      });
    });
    landing.searchParams.set('connected', attempt.connectionId);
    return c.redirect(landing.toString(), 302);
  });
  return app;
}
