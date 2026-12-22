import { auth, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import {
  OAuthClientInformationSchema,
  type OAuthClientMetadata,
  OAuthTokensSchema,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import {
  callbackUrl,
  consumeOAuthState,
  createOAuthState,
  hashState,
} from '@ocmgr/connector-oauth';
import { lockWorkspace, schema, type TenantDb } from '@ocmgr/db';
import { egressFetch, policyFetch, ResponseBodyLimitError, readBytesBounded } from '@ocmgr/egress';
import { createVault, lockWorkspace as lockVault } from '@ocmgr/vault';
import { and, eq } from 'drizzle-orm';
import { connectionActivated, statusAfterAuthorization } from '../connection-activation.js';
import { readCredentials, readCredentialsForUpdate, setCredentials } from '../credentials.js';
import type { ConnectedBy } from '../enrichment-mcp-auth.js';
import { MigrationSourceError, RequestRefusedError } from '../errors.js';
import { COMMONROOM_MCP, commonRoomMcpSource } from './mcp.js';
import { commonRoomRestSource } from './rest.js';
import type { MigrationSource } from './types.js';

const ALLOWED_ORIGINS = new Set(['https://mcp.commonroom.io', 'https://login.commonroom.io']);
export const COMMONROOM_RESOURCE_METADATA =
  'https://mcp.commonroom.io/.well-known/oauth-protected-resource/mcp';
/** Provider metadata and redirects cannot turn OAuth discovery into an arbitrary fetch. */
export function commonRoomFetch(request?: typeof fetch): typeof fetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (!ALLOWED_ORIGINS.has(url.origin) || url.username || url.password)
      throw new MigrationSourceError('contract');
    const signal = init?.signal
      ? AbortSignal.any([init.signal, AbortSignal.timeout(30000)])
      : AbortSignal.timeout(30000);
    const response = await (request ? egressFetch(undefined, request) : policyFetch)(input, {
      ...init,
      redirect: 'error',
      signal,
    });
    if (response.status === 429) {
      const retry = response.headers.get('retry-after') ?? '60';
      const seconds = /^\d+$/.test(retry)
        ? Number(retry)
        : Math.ceil((Date.parse(retry) - Date.now()) / 1000);
      void response.body?.cancel().catch(() => undefined);
      throw new MigrationSourceError(
        'rate_limit',
        Number.isFinite(seconds) ? Math.max(1, Math.min(86400, seconds)) : 60,
      );
    }
    if (!response.body) return response;
    const contentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
    if (contentType !== 'text/event-stream') {
      // Metadata, token and MCP JSON responses are finite. The SDK reads them
      // with Response.json(), whose reader retains every fragment it is handed;
      // give it one bounded buffer instead of the provider's chunks.
      let bytes: Buffer;
      try {
        bytes = await readBytesBounded(response, { maxBytes: 16 * 1024 * 1024, signal });
      } catch (error) {
        throw new MigrationSourceError(
          error instanceof ResponseBodyLimitError ? 'contract' : 'network',
        );
      }
      return new Response(new Uint8Array(bytes), {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    }
    // SSE stays streaming, capped: buffering to EOF would stall an open stream.
    let size = 0;
    const body = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          size += chunk.byteLength;
          if (size > 16 * 1024 * 1024) {
            controller.error(new MigrationSourceError('contract'));
            return;
          }
          controller.enqueue(chunk);
        },
      }),
    );
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}
export function commonRoomClientMetadata(publicUrl: string): OAuthClientMetadata {
  return {
    client_name: 'Datum Common Room migration',
    redirect_uris: [callbackUrl(publicUrl, 'commonroom')],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    scope: 'openid profile email offline_access',
  };
}
function metadataUrl(publicUrl: string) {
  const url = new URL('/connect/commonroom/client-metadata.json', publicUrl);
  return url.protocol === 'https:' ? url.toString() : undefined;
}
function binding(config: Record<string, unknown>, client: string | undefined, publicUrl: string) {
  return hashState(
    JSON.stringify({
      sourceWorkspace: config.sourceWorkspace,
      connector: config.connector,
      client,
      redirect: callbackUrl(publicUrl, 'commonroom'),
    }),
  );
}
const readJson = (value: string | undefined): unknown => {
  if (!value) return undefined;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new MigrationSourceError('auth');
  }
};
async function connection(db: TenantDb, ws: string, id: string) {
  return db.tenant(ws, async (tx) => {
    const [row] = await tx.select().from(schema.connections).where(eq(schema.connections.id, id));
    if (row?.config.connector !== 'commonroom') throw new MigrationSourceError('workspace');
    return { row, credentials: await readCredentials(tx, id) };
  });
}
export async function commonRoomOAuthProvider(
  db: TenantDb,
  ws: string,
  id: string,
  publicUrl: string,
  options: {
    authorization?: boolean;
    state?: string;
    verifier?: string;
    expectedBinding?: string;
    redirect?: (url: URL) => void;
  } = {},
): Promise<OAuthClientProvider> {
  const initial = await connection(db, ws, id);
  const sourceWorkspace = initial.row.config.sourceWorkspace;
  let tokenVersion = initial.credentials.mcp_tokens;
  let clientVersion = initial.credentials.mcp_client;
  async function write(
    change: (credentials: Record<string, string>) => void,
    preserveConnectionVerification = false,
  ) {
    await db.tenant(ws, async (tx) => {
      const credentials = await readCredentialsForUpdate(tx, id, { graph: true });
      const [row] = await tx.select().from(schema.connections).where(eq(schema.connections.id, id));
      if (
        row?.config.connector !== 'commonroom' ||
        row.config.sourceWorkspace !== sourceWorkspace ||
        (options.expectedBinding &&
          binding(row.config, credentials.mcp_client, publicUrl) !== options.expectedBinding)
      )
        throw new MigrationSourceError('workspace');
      change(credentials);
      await setCredentials(
        tx,
        id,
        credentials,
        preserveConnectionVerification ? { preserveConnectionVerification: true } : {},
      );
    });
  }
  const url = metadataUrl(publicUrl);
  return {
    redirectUrl: callbackUrl(publicUrl, 'commonroom'),
    clientMetadata: commonRoomClientMetadata(publicUrl),
    ...(url ? { clientMetadataUrl: url } : {}),
    ...(options.state ? { state: () => options.state as string } : {}),
    async clientInformation() {
      const { credentials } = await connection(db, ws, id);
      const raw = readJson(credentials.mcp_client);
      return raw === undefined ? undefined : OAuthClientInformationSchema.parse(raw);
    },
    async saveClientInformation(info) {
      await write((c) => {
        if (c.mcp_client !== clientVersion) throw new MigrationSourceError('auth');
        c.mcp_client = JSON.stringify(info);
        clientVersion = c.mcp_client;
      });
    },
    async tokens() {
      if (options.authorization) return undefined;
      const { credentials } = await connection(db, ws, id);
      tokenVersion = credentials.mcp_tokens;
      const raw = readJson(credentials.mcp_tokens);
      return raw === undefined ? undefined : OAuthTokensSchema.parse(raw);
    },
    async saveTokens(tokens) {
      await write((c) => {
        if (c.mcp_tokens !== tokenVersion) throw new MigrationSourceError('auth');
        const previous = options.authorization
          ? undefined
          : OAuthTokensSchema.safeParse(readJson(c.mcp_tokens));
        const refresh =
          tokens.refresh_token ?? (previous?.success ? previous.data.refresh_token : undefined);
        c.mcp_tokens = JSON.stringify({
          ...tokens,
          ...(refresh ? { refresh_token: refresh } : {}),
        });
        tokenVersion = c.mcp_tokens;
        c.mcp_expires_at = String(Date.now() + (tokens.expires_in ?? 3600) * 1000);
        // Outside an authorization this is a refresh of the same grant, which
        // must not clear the connection's verification: cutover requires
        // the source to remain verified after a refresh.
      }, !options.authorization);
    },
    async redirectToAuthorization(url) {
      if (url.origin !== 'https://login.commonroom.io') throw new MigrationSourceError('contract');
      if (!options.redirect) throw new MigrationSourceError('auth');
      options.redirect(url);
    },
    async saveCodeVerifier(verifier) {
      if (!options.state) throw new MigrationSourceError('auth');
      await db.tenant(ws, async (tx) => {
        // Vault fence exclusive: also serialises verifier validation against OAuth consumption (ADR 0053).
        await lockVault(tx, 'exclusive', 'migration.oauth.credentials');
        await lockWorkspace(tx, 'exclusive', 'migration.oauth.save');
        const [attempt] = await tx
          .select()
          .from(schema.oauthStates)
          .where(
            and(
              eq(schema.oauthStates.stateHash, hashState(options.state as string)),
              eq(schema.oauthStates.connectionId, id),
            ),
          );
        const [row] = await tx
          .select()
          .from(schema.connections)
          .where(eq(schema.connections.id, id));
        if (
          !attempt ||
          attempt.consumedAt ||
          attempt.expiresAt.getTime() <= Date.now() ||
          attempt.kind !== 'commonroom' ||
          !row ||
          row.config.connector !== 'commonroom' ||
          row.config.sourceWorkspace !== sourceWorkspace
        )
          throw new MigrationSourceError('auth');
        const credentials = await readCredentials(tx, id);
        // Vault fence shared (or held exclusive): only excludes erasure and rotation (ADR 0053).
        const vault = await createVault().forWorkspace(tx);
        await tx
          .update(schema.oauthStates)
          .set({
            verifierEnc: vault.encrypt(
              'oauth_states',
              'verifier_enc',
              attempt.id,
              Buffer.from(
                JSON.stringify({
                  binding: binding(row.config, credentials.mcp_client, publicUrl),
                  verifier,
                }),
              ),
            ),
          })
          .where(eq(schema.oauthStates.id, attempt.id));
      });
    },
    async codeVerifier() {
      if (!options.verifier) throw new MigrationSourceError('auth');
      return options.verifier;
    },
    async validateResourceURL(serverUrl, resource) {
      if (String(serverUrl) !== COMMONROOM_MCP || (resource && resource !== COMMONROOM_MCP))
        throw new MigrationSourceError('contract');
      return new URL(COMMONROOM_MCP);
    },
    async invalidateCredentials(scope) {
      await write((c) => {
        if (c.mcp_tokens !== tokenVersion || c.mcp_client !== clientVersion)
          throw new MigrationSourceError('auth');
        if (scope === 'all' || scope === 'tokens') {
          delete c.mcp_tokens;
          delete c.mcp_expires_at;
        }
        if (scope === 'all' || scope === 'client') delete c.mcp_client;
      });
    },
  };
}
export async function startCommonRoomOAuth(
  db: TenantDb,
  ws: string,
  id: string,
  sessionId: string,
  publicUrl: string,
  request?: typeof fetch,
) {
  const loaded = await connection(db, ws, id);
  const attempt = await db.tenant(ws, (tx) =>
    createOAuthState(tx, {
      connectionId: id,
      kind: 'commonroom',
      sessionId,
      pkce: false,
      binding: binding(loaded.row.config, loaded.credentials.mcp_client, publicUrl),
    }),
  );
  let redirect: string | undefined;
  const provider = await commonRoomOAuthProvider(db, ws, id, publicUrl, {
    authorization: true,
    state: attempt.state,
    redirect: (url) => {
      redirect = url.toString();
    },
  });
  try {
    const result = await auth(provider, {
      serverUrl: COMMONROOM_MCP,
      resourceMetadataUrl: new URL(COMMONROOM_RESOURCE_METADATA),
      fetchFn: commonRoomFetch(request),
    });
    if (result !== 'REDIRECT' || !redirect) throw new MigrationSourceError('auth');
    return redirect;
  } catch (e) {
    if (e instanceof MigrationSourceError) throw e;
    throw new MigrationSourceError('auth');
  }
}
export async function finishCommonRoomOAuth(
  db: TenantDb,
  ws: string,
  sessionId: string,
  publicUrl: string,
  input: { state: string; code?: string; denied?: boolean; connectedBy?: ConnectedBy },
  request?: typeof fetch,
) {
  // Consume before network I/O: errors cannot make a callback reusable.
  const attempt = await db.tenant(ws, (tx) =>
    consumeOAuthState(tx, { state: input.state, kind: 'commonroom', sessionId }),
  );
  if (input.denied) return { connectionId: attempt.connectionId, denied: true };
  if (!input.code || input.code.length > 8192) throw new MigrationSourceError('auth');
  const loaded = await connection(db, ws, attempt.connectionId);
  if (binding(loaded.row.config, loaded.credentials.mcp_client, publicUrl) !== attempt.binding)
    throw new MigrationSourceError('workspace');
  const provider = await commonRoomOAuthProvider(db, ws, attempt.connectionId, publicUrl, {
    authorization: true,
    expectedBinding: attempt.binding,
    ...(attempt.verifier ? { verifier: attempt.verifier } : {}),
  });
  try {
    const result = await auth(provider, {
      serverUrl: COMMONROOM_MCP,
      resourceMetadataUrl: new URL(COMMONROOM_RESOURCE_METADATA),
      authorizationCode: input.code,
      fetchFn: commonRoomFetch(request),
    });
    if (result !== 'AUTHORIZED') throw new MigrationSourceError('auth');
  } catch (e) {
    if (e instanceof MigrationSourceError) throw e;
    throw new MigrationSourceError('auth');
  }
  await db.tenant(ws, async (tx) => {
    await lockWorkspace(tx, 'exclusive', 'migration.oauth.finish');
    await tx
      .update(schema.connections)
      .set({ status: statusAfterAuthorization, updatedAt: new Date() })
      .where(eq(schema.connections.id, attempt.connectionId));
    await connectionActivated(tx, attempt.connectionId);
    await tx.insert(schema.auditEvents).values({
      actorType: 'user',
      // Who, and from where, as the generic callback records it.
      ...(input.connectedBy?.userId ? { actorId: input.connectedBy.userId } : {}),
      action: 'connection.connected',
      subjects: {
        connectionId: attempt.connectionId,
        kind: 'commonroom',
        ...(input.connectedBy?.clientIp ? { clientIp: input.connectedBy.clientIp } : {}),
      },
    });
  });
  return { connectionId: attempt.connectionId, denied: false };
}
export async function commonRoomSourceForConnection(
  db: TenantDb,
  ws: string,
  id: string,
  transport: 'rest' | 'mcp',
  publicUrl: string,
): Promise<MigrationSource> {
  const loaded = await connection(db, ws, id);
  if (transport === 'rest') {
    if (!loaded.credentials.apiToken)
      throw new RequestRefusedError(
        'USAGE',
        'No Common Room API token is stored on this connection.',
        'Add it with update_connection credentials.apiToken, or authorize with connect_connection and inspect_migration transport: mcp.',
      );
    return commonRoomRestSource({ token: loaded.credentials.apiToken });
  }
  const provider = await commonRoomOAuthProvider(db, ws, id, publicUrl);
  if (Number(loaded.credentials.mcp_expires_at ?? 0) < Date.now() + 60000) {
    try {
      await auth(provider, {
        serverUrl: COMMONROOM_MCP,
        resourceMetadataUrl: new URL(COMMONROOM_RESOURCE_METADATA),
        fetchFn: commonRoomFetch(),
      });
    } catch {
      throw new MigrationSourceError('auth');
    }
  }
  return commonRoomMcpSource({
    sourceWorkspace: String(loaded.row.config.sourceWorkspace),
    authProvider: provider,
    fetch: commonRoomFetch(),
  });
}
