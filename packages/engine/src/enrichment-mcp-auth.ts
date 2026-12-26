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
  mcpOAuthFetch,
  mcpOAuthProvider,
  OAuthClientError,
} from '@ocmgr/connector-oauth';
import { schema, type TenantDb, type TenantTx } from '@ocmgr/db';
import { McpConfig, mcpCacheNamespace } from '@ocmgr/enrichment-mcp';
import { createVault, lockWorkspace } from '@ocmgr/vault';
import { and, eq } from 'drizzle-orm';
import {
  connectionActivated,
  connectionNeedsReauth,
  statusAfterAuthorization,
} from './connection-activation.js';
import { storedConnectorSettings } from './connector-config.js';
import { loadCredentialRow, readCredentialsForUpdate, setCredentials } from './credentials.js';
import {
  ConnectionConfigChangedError,
  ConnectionNotFoundError,
  MissingConnectionInputsError,
} from './errors.js';

export { mcpClientMetadata as enrichmentMcpClientMetadata } from '@ocmgr/connector-oauth';

async function loadTx(tx: TenantTx, id: string) {
  // Config and credentials must be one snapshot: one statement, so no lock.
  let row: Awaited<ReturnType<typeof loadCredentialRow>>;
  try {
    row = await loadCredentialRow(tx, id);
  } catch (error) {
    if (error instanceof ConnectionNotFoundError) throw new OAuthClientError('config');
    throw error;
  }
  if (
    row.kind !== 'enrichment' ||
    row.config.connector !== 'enrichment' ||
    row.config.provider !== 'mcp'
  )
    throw new OAuthClientError('config');
  const { provider: _p, ...config } = storedConnectorSettings(row.config);
  return { config: McpConfig.parse(config), credentials: row.open() };
}
async function load(db: Pick<TenantDb, 'tenant'>, ws: string, id: string) {
  return db.tenant(ws, (tx) => loadTx(tx, id));
}
/**
 * The person who completed an OAuth connection and where from, for the
 * `connection.connected` audit row, as in the generic callback.
 */
export interface ConnectedBy {
  userId?: string;
  clientIp?: string | null;
}
const binding = (config: McpConfig, credentials: Record<string, string>) =>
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
    /** Who completed it, for the `connection.connected` row. */
    connectedBy?: ConnectedBy;
    refresh?: 'verify' | 'lookup';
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
        const credentials = await readCredentialsForUpdate(tx, id, { graph: true });
        const [row] = await tx
          .select()
          .from(schema.connections)
          .where(eq(schema.connections.id, id));
        const { provider: _p, ...config } = storedConnectorSettings(row?.config ?? {});
        if (
          row?.config.provider !== 'mcp' ||
          binding(McpConfig.parse(config), credentials) !== expected
        )
          throw new ConnectionConfigChangedError();
        change(credentials);
        // A refresh stays on the same grant: it must not read as a connection
        // that was never verified.
        await setCredentials(
          tx,
          id,
          credentials,
          options.refresh ? { preserveConnectionVerification: true } : {},
        );
        // Commit callback activation and its audit with the token save. A
        // later replacement must keep its own status, and starting an OAuth
        // redirect (which can also write CIMD credentials) activates nothing.
        if (options.completeAuthorization) {
          await tx
            .update(schema.connections)
            .set({ status: statusAfterAuthorization, updatedAt: new Date() })
            .where(eq(schema.connections.id, id));
          await connectionActivated(tx, id);
          await tx.insert(schema.auditEvents).values({
            actorType: 'user',
            ...(options.connectedBy?.userId ? { actorId: options.connectedBy.userId } : {}),
            action: 'connection.connected',
            subjects: {
              connectionId: id,
              kind: 'enrichment',
              ...(options.connectedBy?.clientIp ? { clientIp: options.connectedBy.clientIp } : {}),
            },
          });
        } else if (options.refresh === 'lookup') {
          // Verification must finish its provider check before releasing held work.
          // Refresh only heals authentication; it must preserve a paused source.
          const healed = await tx
            .update(schema.connections)
            .set({ status: 'active', updatedAt: new Date() })
            .where(
              and(eq(schema.connections.id, id), eq(schema.connections.status, 'needs_reauth')),
            )
            .returning({ id: schema.connections.id });
          if (healed.length > 0) await connectionActivated(tx, id);
        }
      });
    },
    async saveVerifier(verifier) {
      if (!options.state) throw new OAuthClientError('config');
      await db.tenant(ws, async (tx) => {
        // Vault fence exclusive: also serialises verifier validation against OAuth consumption (ADR 0053).
        await lockWorkspace(tx, 'exclusive', 'enrichment.auth');
        const [attempt] = await tx
          .select()
          .from(schema.oauthStates)
          .where(
            and(
              eq(schema.oauthStates.stateHash, hashState(options.state as string)),
              eq(schema.oauthStates.connectionId, id),
            ),
          );
        if (
          !attempt ||
          attempt.consumedAt ||
          attempt.expiresAt.getTime() <= Date.now() ||
          attempt.kind !== 'enrichment'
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
export async function startEnrichmentMcpOAuth(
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
      kind: 'enrichment',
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
export async function finishEnrichmentMcpOAuth(
  db: Pick<TenantDb, 'tenant'>,
  ws: string,
  sessionId: string,
  publicUrl: string,
  input: { state: string; code?: string; denied?: boolean; connectedBy?: ConnectedBy },
  request?: typeof fetch,
) {
  const attempt = await db.tenant(ws, (tx) =>
    consumeOAuthState(tx, { state: input.state, kind: 'enrichment', sessionId }),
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
/** Ask for a new sign-in, unless the grant that failed has since been replaced. */
async function markNeedsReauth(
  db: Pick<TenantDb, 'tenant'>,
  ws: string,
  id: string,
  expected: string,
  tokens: string,
) {
  await db
    .tenant(ws, async (tx) => {
      // Compared and marked under the row, so a replacement waits or goes first.
      const [row] = await tx
        .select({ status: schema.connections.status })
        .from(schema.connections)
        .where(eq(schema.connections.id, id))
        .for('no key update');
      if (row?.status === 'disconnected') return;
      const current = await loadTx(tx, id);
      // A stale refresh must not change the replacement connection's status.
      if (
        binding(current.config, current.credentials) !== expected ||
        current.credentials.mcp_tokens !== tokens
      )
        return;
      await connectionNeedsReauth(tx, id);
    })
    .catch(() => {});
}
/** OAuth refresh uses short vault transactions; no tenant transaction spans discovery or token I/O. */
export async function enrichmentMcpToken(
  db: Pick<TenantDb, 'tenant'>,
  ws: string,
  id: string,
  request?: typeof fetch,
  dryRun = false,
  expectedNamespace?: string,
  onSnapshot?: (stored: Record<string, string>) => void,
  deferActivation = false,
): Promise<string> {
  const initial = await load(db, ws, id);
  if (expectedNamespace !== undefined && mcpCacheNamespace(initial.config) !== expectedNamespace)
    throw new ConnectionConfigChangedError();
  onSnapshot?.(initial.credentials);
  const expected = binding(initial.config, initial.credentials);
  if (initial.config.auth === 'none') return '';
  if (initial.config.auth === 'secret') {
    if (!initial.credentials.apiKey) throw new MissingConnectionInputsError(['apiKey']);
    return initial.credentials.apiKey;
  }
  if (!initial.credentials.mcp_tokens) throw new OAuthClientError('invalid_grant');
  // Somebody changed the server address after signing in: the old server's
  // token stays here until they connect to the new one.
  const grantedTo = initial.credentials.mcp_server_url;
  if (grantedTo !== undefined && grantedTo !== initial.config.url) {
    if (!dryRun) await markNeedsReauth(db, ws, id, expected, initial.credentials.mcp_tokens);
    throw new OAuthClientError('invalid_grant');
  }
  // This is also the public URL used during authorization; it is not a server key.
  const publicUrl = initial.credentials.mcp_public_url;
  if (!publicUrl) throw new OAuthClientError('config');
  if (Number(initial.credentials.mcp_expires_at ?? 0) <= Date.now() + 60000) {
    if (dryRun) throw new OAuthClientError('refresh_required');
    const client = await provider(db, ws, id, publicUrl, {
      expectedBinding: expected,
      refresh: deferActivation ? 'verify' : 'lookup',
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
      await markNeedsReauth(db, ws, id, expected, initial.credentials.mcp_tokens);
      throw new OAuthClientError('invalid_grant');
    }
  }
  const current = await load(db, ws, id);
  const currentServer = current.credentials.mcp_server_url;
  if (
    binding(current.config, current.credentials) !== expected ||
    (currentServer !== undefined && currentServer !== current.config.url)
  )
    throw new ConnectionConfigChangedError();
  try {
    const token = OAuthTokensSchema.parse(
      JSON.parse(current.credentials.mcp_tokens ?? ''),
    ).access_token;
    onSnapshot?.(current.credentials);
    return token;
  } catch {
    throw new OAuthClientError('config');
  }
}
