import { auth } from '@modelcontextprotocol/sdk/client/auth.js';
import {
  InvalidClientError,
  InvalidGrantError,
  UnauthorizedClientError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { OAuthTokensSchema } from '@modelcontextprotocol/sdk/shared/auth.js';
import {
  consumeOAuthState,
  createOAuthState,
  hashState,
  mcpClientMetadata,
  mcpOAuthFetch,
  mcpOAuthProvider,
  OAuthClientError,
} from '@ocmgr/connector-oauth';
import { schema, type TenantDb, type TenantTx } from '@ocmgr/db';
import { createVault, lockWorkspace } from '@ocmgr/vault';
import { and, eq } from 'drizzle-orm';
import { ConnectionConfigChangedError } from './errors.js';
import { gatewayServerRow, readGatewayCredentials, saveGatewayCredentials } from './gateway.js';
import { expireGatewayReferences } from './gateway-ephemeral.js';
export const gatewayMcpClientMetadata = (publicUrl: string) =>
  mcpClientMetadata(publicUrl, 'gateway');

async function loadTx(tx: TenantTx, id: string) {
  let row = await gatewayServerRow(tx, id);
  // Ciphertext and DEK are separate reads; only credential reads need the vault fence.
  if (row.credentialsEnc) {
    // Vault fence shared: only excludes erasure and rotation (ADR 0053).
    await lockWorkspace(tx, 'shared');
    row = await gatewayServerRow(tx, id);
  }
  return {
    config: { url: row.url, auth: row.authMode, version: row.tokenVersion },
    credentials: await readGatewayCredentials(tx, row),
  };
}
async function load(db: Pick<TenantDb, 'tenant'>, ws: string, id: string) {
  return db.tenant(ws, (tx) => loadTx(tx, id));
}
/** The person and origin recorded when the gateway authorization commits. */
interface ConnectedBy {
  userId?: string;
  clientIp?: string | null;
}
const binding = (
  config: { url: string; auth: string; version: number },
  credentials: Record<string, string>,
) =>
  hashState(
    JSON.stringify({
      config,
      clientId: credentials.clientId,
      clientSecret: credentials.clientSecret,
    }),
  );
async function provider(
  db: Pick<TenantDb, 'tenant'>,
  ws: string,
  id: string,
  publicUrl: string,
  options: {
    state?: string;
    verifier?: string;
    expectedBinding?: string;
    authorization?: boolean;
    completeAuthorization?: boolean;
    /** Who completed it, for the `gateway_server.connected` row. */
    connectedBy?: ConnectedBy;
    refresh?: boolean;
    redirect?(url: URL): void;
  } = {},
) {
  const initial = await load(db, ws, id);
  if (initial.config.auth !== 'oauth2' && initial.config.auth !== 'cimd')
    throw new OAuthClientError('config');
  const expected = options.expectedBinding ?? binding(initial.config, initial.credentials);
  if (expected !== binding(initial.config, initial.credentials))
    throw new ConnectionConfigChangedError();
  return mcpOAuthProvider({
    ...options,
    purpose: 'gateway',
    tokenVersion: initial.credentials.mcp_tokens,
    url: initial.config.url,
    mode: initial.config.auth,
    publicUrl,
    async read() {
      const current = await load(db, ws, id);
      if (binding(current.config, current.credentials) !== expected)
        throw new ConnectionConfigChangedError();
      return current.credentials;
    },
    async write(change) {
      await db.tenant(ws, async (tx) => {
        // Vault fence exclusive: also serialises OAuth binding checks and token/verifier updates (ADR 0053).
        await lockWorkspace(tx, 'exclusive', 'gateway.auth.save');
        // An address-only edit takes no vault fence, so its row lock is what keeps
        // the old server's tokens from landing on the new address.
        await gatewayServerRow(tx, id, 'update');
        const current = await loadTx(tx, id);
        if (binding(current.config, current.credentials) !== expected)
          throw new ConnectionConfigChangedError();
        change(current.credentials);
        await saveGatewayCredentials(tx, id, current.credentials);
        if (options.completeAuthorization || options.refresh) {
          await tx
            .update(schema.gatewayServers)
            .set({
              status: 'connected',
              updatedAt: new Date(),
              ...(options.completeAuthorization
                ? { tokenVersion: current.config.version + 1 }
                : {}),
            })
            .where(eq(schema.gatewayServers.id, id));
          if (options.completeAuthorization) {
            await expireGatewayReferences(tx, id);
            await tx.insert(schema.auditEvents).values({
              actorType: 'user',
              actorId: options.connectedBy?.userId ?? null,
              action: 'gateway_server.connected',
              subjects: {
                serverId: id,
                ...(options.connectedBy?.clientIp
                  ? { clientIp: options.connectedBy.clientIp }
                  : {}),
              },
            });
          }
        }
      });
    },
    async saveVerifier(verifier) {
      if (!options.state) throw new OAuthClientError('config');
      await db.tenant(ws, async (tx) => {
        // Vault fence exclusive: also serialises OAuth binding checks and token/verifier updates (ADR 0053).
        await lockWorkspace(tx, 'exclusive', 'gateway.auth.verifier');
        const [attempt] = await tx
          .select()
          .from(schema.oauthStates)
          .where(
            and(
              eq(schema.oauthStates.stateHash, hashState(options.state as string)),
              eq(schema.oauthStates.gatewayServerId, id),
            ),
          );
        if (
          !attempt ||
          attempt.consumedAt ||
          attempt.expiresAt.getTime() <= Date.now() ||
          attempt.kind !== 'gateway'
        )
          throw new OAuthClientError('config');
        // Vault fence shared (or held exclusive): only excludes erasure and rotation (ADR 0053).
        const vault = await createVault().forWorkspace(tx);
        await tx
          .update(schema.oauthStates)
          .set({
            verifierEnc: vault.encrypt(
              'oauth_states',
              'verifier_enc',
              attempt.id,
              Buffer.from(JSON.stringify({ binding: expected, verifier })),
            ),
          })
          .where(eq(schema.oauthStates.id, attempt.id));
      });
    },
  });
}
export async function startGatewayMcpOAuth(
  db: Pick<TenantDb, 'tenant'>,
  ws: string,
  id: string,
  sessionId: string,
  publicUrl: string,
  request?: typeof fetch,
) {
  const initial = await load(db, ws, id);
  if (initial.config.auth === 'cimd' && new URL(publicUrl).protocol !== 'https:')
    throw new OAuthClientError('config');
  const attempt = await db.tenant(ws, (tx) =>
    createOAuthState(tx, {
      connectionId: id,
      kind: 'gateway',
      sessionId,
      pkce: false,
      binding: binding(initial.config, initial.credentials),
    }),
  );
  let redirect: string | undefined;
  const client = await provider(db, ws, id, publicUrl, {
    authorization: true,
    expectedBinding: binding(initial.config, initial.credentials),
    state: attempt.state,
    redirect: (url) => {
      redirect = url.toString();
    },
  });
  try {
    if (
      (await auth(client, { serverUrl: initial.config.url, fetchFn: mcpOAuthFetch(request) })) !==
        'REDIRECT' ||
      !redirect
    )
      throw new OAuthClientError('provider');
    return redirect;
  } catch (error) {
    if (error instanceof ConnectionConfigChangedError) throw error;
    throw new OAuthClientError('provider');
  }
}
export async function finishGatewayMcpOAuth(
  db: Pick<TenantDb, 'tenant'>,
  ws: string,
  sessionId: string,
  publicUrl: string,
  input: { state: string; code?: string; denied?: boolean; connectedBy?: ConnectedBy },
  request?: typeof fetch,
) {
  const attempt = await db.tenant(ws, (tx) =>
    consumeOAuthState(tx, { state: input.state, kind: 'gateway', sessionId }),
  );
  if (input.denied) return { connectionId: attempt.connectionId, denied: true };
  if (!input.code || input.code.length > 8192) throw new OAuthClientError('config');
  const initial = await load(db, ws, attempt.connectionId);
  if (binding(initial.config, initial.credentials) !== attempt.binding)
    throw new ConnectionConfigChangedError();
  const client = await provider(db, ws, attempt.connectionId, publicUrl, {
    authorization: true,
    completeAuthorization: true,
    ...(input.connectedBy ? { connectedBy: input.connectedBy } : {}),
    ...(attempt.verifier ? { verifier: attempt.verifier } : {}),
    expectedBinding: attempt.binding,
  });
  try {
    if (
      (await auth(client, {
        serverUrl: initial.config.url,
        authorizationCode: input.code,
        fetchFn: mcpOAuthFetch(request),
      })) !== 'AUTHORIZED'
    )
      throw new OAuthClientError('provider');
  } catch (error) {
    if (error instanceof ConnectionConfigChangedError) throw error;
    throw new OAuthClientError('provider');
  }
  return { connectionId: attempt.connectionId, denied: false };
}
/** OAuth refresh uses short vault transactions; no tenant transaction spans discovery or token I/O. */
export async function gatewayUpstreamToken(
  db: Pick<TenantDb, 'tenant'>,
  ws: string,
  id: string,
  request?: typeof fetch,
  expectedServer?: Pick<
    typeof schema.gatewayServers.$inferSelect,
    'url' | 'authMode' | 'tokenVersion'
  >,
): Promise<string> {
  const initial = await load(db, ws, id);
  if (
    expectedServer &&
    (initial.config.url !== expectedServer.url ||
      initial.config.auth !== expectedServer.authMode ||
      initial.config.version !== expectedServer.tokenVersion)
  )
    throw new ConnectionConfigChangedError();
  const expected = binding(initial.config, initial.credentials);
  if (initial.config.auth === 'none') return '';
  if (!initial.credentials.mcp_tokens) {
    await markNeedsAuth(db, ws, id, expected, initial.credentials.mcp_tokens);
    throw new OAuthClientError('invalid_grant');
  }
  // This is also the public URL used during authorization; it is not a server key.
  const publicUrl = initial.credentials.mcp_public_url;
  if (!publicUrl) throw new OAuthClientError('config');
  if (Number(initial.credentials.mcp_expires_at ?? 0) <= Date.now() + 60000) {
    const client = await provider(db, ws, id, publicUrl, {
      expectedBinding: expected,
      refresh: true,
    });
    const fetchOAuth = mcpOAuthFetch(request);
    let transientFailure = false;
    // The SDK falls back to interactive authorization after a network/5xx
    // refresh failure. Remember that failure before the unattended provider
    // refuses the fallback, otherwise a healthy grant looks revoked.
    const fetchRefresh: typeof fetch = async (input, init) => {
      try {
        const response = await fetchOAuth(input, init);
        if (response.status === 429 || response.status >= 500) transientFailure = true;
        return response;
      } catch {
        transientFailure = true;
        throw new OAuthClientError('provider');
      }
    };
    try {
      let tokens: ReturnType<typeof OAuthTokensSchema.parse>;
      try {
        tokens = OAuthTokensSchema.parse(JSON.parse(initial.credentials.mcp_tokens));
      } catch {
        throw new OAuthClientError('config');
      }
      if (!tokens.refresh_token) throw new OAuthClientError('invalid_grant');
      if (
        (await auth(client, { serverUrl: initial.config.url, fetchFn: fetchRefresh })) !==
        'AUTHORIZED'
      )
        throw new OAuthClientError('invalid_grant');
    } catch (error) {
      if (error instanceof ConnectionConfigChangedError) throw error;
      if (transientFailure) throw new OAuthClientError('provider');
      if (
        !(error instanceof InvalidGrantError) &&
        !(error instanceof OAuthClientError && error.reason === 'invalid_grant')
      ) {
        throw new OAuthClientError(
          error instanceof InvalidClientError ||
            error instanceof UnauthorizedClientError ||
            (error instanceof OAuthClientError && error.reason === 'config')
            ? 'config'
            : 'provider',
        );
      }
      await markNeedsAuth(db, ws, id, expected, initial.credentials.mcp_tokens);
      throw new OAuthClientError('invalid_grant');
    }
  }
  const current = await load(db, ws, id);
  if (binding(current.config, current.credentials) !== expected)
    throw new ConnectionConfigChangedError();
  try {
    const token = OAuthTokensSchema.parse(
      JSON.parse(current.credentials.mcp_tokens ?? ''),
    ).access_token;
    return token;
  } catch {
    throw new OAuthClientError('config');
  }
}

async function markNeedsAuth(
  db: Pick<TenantDb, 'tenant'>,
  ws: string,
  id: string,
  expected: string,
  tokens: string | undefined,
) {
  await db.tenant(ws, async (tx) => {
    // Vault fence exclusive: also serialises OAuth binding checks and token/verifier updates (ADR 0053).
    await lockWorkspace(tx, 'exclusive', 'gateway.auth.required');
    await gatewayServerRow(tx, id, 'update');
    const current = await loadTx(tx, id);
    if (
      binding(current.config, current.credentials) !== expected ||
      current.credentials.mcp_tokens !== tokens
    )
      return;
    await tx
      .update(schema.gatewayServers)
      .set({ status: 'needs_auth', updatedAt: new Date() })
      .where(eq(schema.gatewayServers.id, id));
  });
}
