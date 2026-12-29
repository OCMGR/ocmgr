import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import {
  DiscordInstanceAppError,
  discordGuildAvailable,
  usesDiscordInstanceApp,
} from '@ocmgr/connector-discord';
import {
  calendlyAccountGrant,
  callbackUrl,
  createTokenClient,
  isOAuthInstanceKind,
  OAUTH_INSTANCE_TENANT_KEY,
  OAuthClientError,
  OAuthInstanceAppError,
  oauthAppCredentials,
  oauthInstanceApp,
  posthogCimdClient,
  usableAccessToken,
  usesOAuthInstanceApp,
  withoutOAuthAppCredentials,
} from '@ocmgr/connector-oauth';
import { slackInstanceApp } from '@ocmgr/connector-slack';
import type { ConnectionAuthScopes, Connector, OAuth2Auth } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { McpConfig, mcpCacheNamespace } from '@ocmgr/enrichment-mcp';
import { lockWorkspace } from '@ocmgr/vault';
import { and, eq } from 'drizzle-orm';
import { connectionActivated, connectionNeedsReauth } from './connection-activation.js';
import { storedConnectorSettings } from './connector-config.js';
import {
  grantStillStored,
  loadCredentialRow,
  readCredentials,
  readCredentialsForUpdate,
  sameGrant,
  saveMintedAfterFailure,
  saveMintedCredentials,
  tryTakeRefreshMutex,
} from './credentials.js';
import { enrichmentMcpToken } from './enrichment-mcp-auth.js';
import {
  ConnectionConfigChangedError,
  ConnectionNotFoundError,
  MissingConnectionInputsError,
  RequestRefusedError,
} from './errors.js';
import { inboundHealth } from './inbound.js';
import { releaseInstanceAppTenants } from './instance-apps.js';
import {
  type ConnectionHealthDescriptor,
  type ConnectionReadOptions,
  listConnections,
} from './unmerge.js';
import { urlSecretWarnings } from './url-secret.js';

/**
 * How long one caller waits for a slot and for another caller's refresh of the
 * same grant, in total. Long enough for one holder to run out its fifteen seconds
 * and a retry to get somewhere. The caller then sees `busy`: no request was sent and
 * nothing is known about the source. It waits with no connection held.
 */
const REFRESH_WAIT_MS = 30_000;
const REFRESH_POLL_FIRST_MS = 100;
const REFRESH_POLL_MAX_MS = 1_000;
/** `POOL_MAX`, the default for a process that is not told its pool size. */
const DEFAULT_POOL = 4;

/** Ends early when `signal` fires; the caller's next look decides what that means. */
const pause = (ms: number, signal?: AbortSignal) =>
  sleep(ms, undefined, signal ? { signal } : {}).catch(() => undefined);

/**
 * A refresh pins a pooled connection for as long as its provider takes, one per
 * refreshing grant, because the mutex is a transaction's. This caps them at half the
 * pool, or two while OCMGR_DB_POOL_SIZE is unset. Nothing waits on what they hold, so the rest of
 * the pool keeps serving everything else, whatever the provider does. Past the cap
 * a caller queues in order, here, before it asks for a connection. So grants wait for
 * each other only when the process has no capacity for another, never on a lock, and
 * the wait is bounded by {@link REFRESH_WAIT_MS}.
 */
const refreshSlots = { busy: 0, queue: [] as (() => void)[] };
function refreshCapacity(): number {
  const size = Number(process.env.OCMGR_DB_POOL_SIZE);
  return Math.max(
    1,
    Math.floor((Number.isSafeInteger(size) && size > 0 ? size : DEFAULT_POOL) / 2),
  );
}
async function takeRefreshSlot(waitMs: number, signal?: AbortSignal): Promise<void> {
  if (refreshSlots.busy < refreshCapacity()) {
    refreshSlots.busy += 1;
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const settle = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', leave);
    };
    const turn = () => {
      settle();
      resolve();
    };
    const leave = () => {
      settle();
      refreshSlots.queue.splice(refreshSlots.queue.indexOf(turn), 1);
      reject(new OAuthClientError('busy'));
    };
    const timer = setTimeout(leave, waitMs);
    signal?.addEventListener('abort', leave, { once: true });
    refreshSlots.queue.push(turn);
  });
}
function giveRefreshSlot(): void {
  const next = refreshSlots.queue.shift();
  if (next) next();
  else refreshSlots.busy -= 1;
}

/** A caller's adapter/config and the key handed to it must name the same endpoint. */
function bindingHolds(
  connection: { kind: string; config: Record<string, unknown> },
  expectedConfig?: Record<string, unknown>,
  expectedKind?: string,
): boolean {
  // Reauth bookkeeping is not an endpoint change. Keep the implementation
  // selector and every provider setting in this optimistic binding check.
  const currentConfig = { ...connection.config };
  const expectedSettings = { ...expectedConfig };
  delete currentConfig._reauthPriorStatus;
  delete expectedSettings._reauthPriorStatus;
  return !(
    (expectedKind !== undefined && connection.kind !== expectedKind) ||
    (expectedConfig !== undefined && !isDeepStrictEqual(currentConfig, expectedSettings))
  );
}
async function connectionForCredentials(
  tx: TenantTx,
  id: string,
  expectedConfig?: Record<string, unknown>,
  expectedKind?: string,
) {
  // Config and credentials come from one statement, so they are one snapshot.
  const connection = await loadCredentialRow(tx, id);
  if (!bindingHolds(connection, expectedConfig, expectedKind))
    throw new ConnectionConfigChangedError();
  return connection;
}
interface CredentialOptions {
  deferEnrichmentActivation?: boolean;
  dryRun?: boolean;
  expectedKind?: string;
  onSnapshot?: (stored: Record<string, string>, ciphertext?: Buffer | null) => void;
  rejectedCredentials?: Record<string, string>;
  /** See {@link REFRESH_WAIT_MS}. */
  refreshWaitMs?: number;
  /**
   * The job's. Once it fires no refresh starts and no wait goes on, and the caller
   * gets `busy`, so a stopping worker never leaves a new refresh running past its
   * grace with the mutex and a pooled connection. A token already usable is still
   * returned. One already at its provider is not interrupted: that could spend a
   * rotating grant and lose its replacement, and it ends within fifteen seconds,
   * inside the worker's stop grace (`WORKER_STOP_GRACE_MS`).
   */
  signal?: AbortSignal;
}
type Credentialed = Record<string, string> | null;
type Decision = { ready: Credentialed } | { refresh: Record<string, string> };
/** What one read of a record means. Asked of a plain read, and again under the mutex. */
function decide(
  connection: { status: string; ciphertext: Buffer | null },
  stored: Record<string, string>,
  connector: Connector,
  options: CredentialOptions,
): Decision {
  const rejected = options.rejectedCredentials;
  if (rejected) {
    // Only a definitive Salesforce authentication refusal enables this path.
    // A rotating refresh may have won the lock; reuse it, but never send a
    // replacement app/account credential with the stale caller's request.
    const binding = (credentials: Record<string, string>) => {
      const {
        access_token: _access,
        accessToken: _alias,
        refresh_token: _refresh,
        expires_at: _expires,
        ...rest
      } = credentials;
      return rest;
    };
    if (
      connector.name !== 'piece:salesforce' ||
      !isDeepStrictEqual(binding(stored), binding(rejected))
    )
      throw new ConnectionConfigChangedError();
  }
  options.onSnapshot?.(stored, connection.ciphertext);
  if (connector.setup.auth?.kind !== 'oauth2') return { ready: stored };
  // A pasted personal key replaces OAuth even if an old grant is still stored.
  if (['piece:posthog', 'piece:calendly'].includes(connector.name) && stored.apiKey)
    return { ready: stored };
  if (connection.status === 'needs_reauth') {
    if (options.dryRun) throw new OAuthClientError('refresh_required');
    return { ready: null };
  }
  if (!stored.access_token && !stored.refresh_token) return { ready: stored };
  if (options.dryRun) {
    if (rejected) throw new OAuthClientError('refresh_required');
    const expires = stored.expires_at === undefined ? Infinity : Date.parse(stored.expires_at);
    if (stored.access_token && expires > Date.now() + 60_000)
      return { ready: { ...stored, accessToken: stored.access_token } };
    throw new OAuthClientError('refresh_required');
  }
  const usable = usableAccessToken(
    stored,
    rejected?.access_token ? { rejectedAccessToken: rejected.access_token } : {},
  );
  return usable ? { ready: { ...stored, accessToken: usable } } : { refresh: stored };
}
const BUSY = Symbol('another refresh holds this connection');
const READ_AGAIN = Symbol('what was refreshed is not what the caller may have');
const SAVE_ATTEMPTS = 3;
const SAVE_RETRY_MS = 500;
/**
 * Undo a needs_reauth that only said a second refresher sent a token this refresh had
 * already spent. Its own transaction, in the fence order a resume uses, which restores
 * a paused source and pairs the audit rows. If it fails the connection stays stopped
 * and a person reconnects it, which is safe.
 */
async function liftRefusal(tx: TenantTx, id: string, record: Record<string, string>) {
  if (!sameGrant(await readCredentialsForUpdate(tx, id, { graph: true }), record)) return;
  const lifted = await tx
    .update(schema.connections)
    .set({ status: 'active', updatedAt: new Date() })
    .where(and(eq(schema.connections.id, id), eq(schema.connections.status, 'needs_reauth')))
    .returning({ id: schema.connections.id });
  if (lifted.length > 0) await connectionActivated(tx, id);
}
/**
 * One attempt at a refresh, in its own transaction: the one place a transaction
 * may wait on HTTP, for at most fifteen seconds (`TOKEN_REQUEST_TIMEOUT_MS`).
 *
 * It holds only {@link tryTakeRefreshMutex} across that, never a row and never the
 * vault lock, so no other work waits for a provider. No statement runs during the
 * HTTP, so a statement timeout cannot reach it, and the idle-in-transaction limit is
 * five minutes. Once the provider has answered, {@link saveMintedCredentials} waits
 * for the row as long as it takes, and is a compare-and-swap because writers were
 * free to go first. Should the transaction die anyway, the token is still in hand
 * and goes through {@link saveMintedAfterFailure}. Only the database staying out of
 * reach through those attempts can lose it.
 */
async function refreshOnce(
  run: <T>(fn: (tx: TenantTx) => Promise<T>) => Promise<T>,
  id: string,
  connector: Connector,
  auth: OAuth2Auth,
  config: Record<string, unknown> | undefined,
  options: CredentialOptions,
  waitMs: number,
): Promise<{ ready: Credentialed } | typeof BUSY | typeof READ_AGAIN> {
  await takeRefreshSlot(waitMs, options.signal);
  let releaseCheckout: (() => void) | null | undefined;
  let minted: { record: Record<string, string>; previous: Record<string, string> } | undefined;
  try {
    return await run(async (tx) => {
      if (!(await tryTakeRefreshMutex(tx, id))) return BUSY;
      // Read now that no other refresh can have spent what this one is about to.
      const connection = await connectionForCredentials(tx, id, config, options.expectedKind);
      const current = connection.open();
      const decision = decide(connection, current, connector, options);
      if ('ready' in decision) return decision;
      if (options.signal?.aborted) throw new OAuthClientError('busy');
      releaseCheckout = tx.tryReserveCredentialRefresh?.();
      if (releaseCheckout === null) return BUSY;
      let superseded = false;
      // An instance app's client credentials (ADR 0026 amendment) come from the
      // environment for the token request only, while this connection's grant
      // holds, and are stripped before anything is saved.
      let requestWith: Readonly<Record<string, string>>;
      try {
        requestWith = oauthAppCredentials(connector.name, current, id, connection.config);
      } catch (error) {
        if (error instanceof OAuthInstanceAppError)
          throw new RequestRefusedError('CONFIG', error.message);
        throw error;
      }
      let renewedAccountGrant: string | undefined;
      const token = await createTokenClient<TenantTx>({
        lock: async () => {}, // The mutex, held since before the read above.
        read: async () => requestWith,
        async write(_tx, _id, minting) {
          const record = withoutOAuthAppCredentials(minting);
          if (renewedAccountGrant) record.instance_grant = renewedAccountGrant;
          minted = { record, previous: current };
          superseded = (await saveMintedCredentials(tx, id, record, current)) === 'superseded';
        },
        async needsReauth() {
          // A refused grant on an instance connection is how an uninstall shows:
          // release the provider tenant so another workspace can connect it.
          if (
            current.app_owner === 'instance' &&
            isOAuthInstanceKind(connector.name) &&
            OAUTH_INSTANCE_TENANT_KEY[connector.name] !== null &&
            (await grantStillStored(tx, id, current))
          )
            await releaseInstanceAppTenants(tx, { connectionId: id });
          if (await grantStillStored(tx, id, current)) await connectionNeedsReauth(tx, id);
          else superseded = true;
        },
      }).tokenFor(tx, id, auth, {
        config: connection.config,
        ...(connector.name === 'piece:calendly' && current.app_owner === 'instance'
          ? {
              onPayload: (raw: unknown) => {
                const reply = raw as { owner?: unknown; organization?: unknown } | null;
                if (
                  reply?.owner !== connection.config.user ||
                  reply?.organization !== connection.config.organization
                )
                  return;
                const app = oauthInstanceApp('piece:calendly');
                if (app) renewedAccountGrant = calendlyAccountGrant(app, id, connection.config);
              },
            }
          : {}),
        ...(options.rejectedCredentials?.access_token
          ? { rejectedAccessToken: options.rejectedCredentials.access_token }
          : {}),
      });
      if (superseded) return READ_AGAIN;
      if (token === null) return { ready: null };
      // The config and status were free to move during the HTTP. The save stands
      // whatever they did, since the old token is gone either way, but the token
      // goes to the caller only if the binding it asked for still holds.
      const saved = await loadCredentialRow(tx, id);
      if (saved.status === 'needs_reauth' || !bindingHolds(saved, config, options.expectedKind))
        return READ_AGAIN;
      const snapshot = saved.open();
      options.onSnapshot?.(snapshot, saved.ciphertext);
      return { ready: { ...snapshot, accessToken: token } };
    });
  } catch (error) {
    if (!minted) throw error;
    const { record, previous } = minted;
    for (let attempt = 1; attempt <= SAVE_ATTEMPTS; attempt += 1) {
      try {
        const refused = await run((tx) => saveMintedAfterFailure(tx, id, record, previous));
        if (refused) await run((tx) => liftRefusal(tx, id, record)).catch(() => undefined);
        return READ_AGAIN;
      } catch {
        if (attempt < SAVE_ATTEMPTS) await pause(SAVE_RETRY_MS * attempt);
      }
    }
    // The provider has spent the old token and the database cannot be reached. The
    // next refresh gets invalid_grant, which asks a person to reconnect.
    throw error;
  } finally {
    releaseCheckout?.();
    giveRefreshSlot();
  }
}
/**
 * Null commits needs_reauth; report failure AFTER `run` returns.
 *
 * A record that is still good costs one statement and no lock of any kind. One that
 * needs a refresh gets a transaction of its own. Each `run` must be a transaction
 * of its own too, with nothing else in it, and never one nested in the caller's: a
 * refresh commits what it saves whatever the caller does next, and waiting here for
 * another refresh gives the connection back.
 */
export async function credentialsForConnector(
  run: <T>(fn: (tx: TenantTx) => Promise<T>) => Promise<T>,
  id: string,
  connector: Connector,
  config?: Record<string, unknown>,
  options: CredentialOptions = {},
): Promise<Credentialed> {
  const waitMs = options.refreshWaitMs ?? REFRESH_WAIT_MS;
  const deadline = Date.now() + waitMs;
  for (let delay = REFRESH_POLL_FIRST_MS; ; delay = Math.min(delay * 2, REFRESH_POLL_MAX_MS)) {
    const decision = await run(async (tx) => {
      const connection = await connectionForCredentials(tx, id, config, options.expectedKind);
      return {
        ...decide(connection, connection.open(), connector, options),
        checkedConfig: connection.config,
        status: connection.status,
        ciphertext: connection.ciphertext,
      };
    });
    if ('ready' in decision) {
      const stored = decision.ready;
      if (
        connector.name === 'discord' &&
        decision.checkedConfig.app === 'instance' &&
        stored?.app_owner !== 'instance'
      )
        throw new MissingConnectionInputsError(['authorization']);
      if (connector.name === 'discord' && stored?.app_owner === 'instance') {
        const { checkedConfig, status } = decision;
        const hint = 'Add the Datum bot again using Connect in Settings → Sources.';
        if (status === 'needs_reauth' || status === 'disconnected')
          throw new RequestRefusedError('CONFIG', hint);
        let available: boolean;
        try {
          available = await discordGuildAvailable(
            stored,
            id,
            typeof checkedConfig.guildId === 'string' ? checkedConfig.guildId : undefined,
            options.signal,
          );
        } catch (error) {
          if (error instanceof DiscordInstanceAppError)
            throw new RequestRefusedError('CONFIG', error.message);
          throw error;
        }
        if (!available) {
          if (!options.dryRun)
            await run(async (tx) => {
              await readCredentialsForUpdate(tx, id, { graph: true });
              const current = await connectionForCredentials(
                tx,
                id,
                checkedConfig,
                options.expectedKind,
              );
              // Reinstalling the same bot produces the same grant, but the callback
              // always writes fresh vault ciphertext, even within the same second.
              if (!isDeepStrictEqual(current.ciphertext, decision.ciphertext))
                throw new ConnectionConfigChangedError();
              await connectionNeedsReauth(tx, id);
              await releaseInstanceAppTenants(tx, { connectionId: id });
            });
          throw new RequestRefusedError('CONFIG', hint);
        }
      }
      return stored;
    }
    if (options.signal?.aborted) throw new OAuthClientError('busy');
    const auth = connector.setup.auth as OAuth2Auth;
    const outcome = await refreshOnce(
      run,
      id,
      connector,
      auth,
      config,
      options,
      Math.max(1, deadline - Date.now()),
    );
    if (outcome === READ_AGAIN) continue;
    if (outcome !== BUSY) return outcome.ready;
    const left = deadline - Date.now();
    if (left <= 0) throw new OAuthClientError('busy');
    await pause(Math.min(delay, left), options.signal);
  }
}
/** Resolve in its own committed transaction before any operation that may fail/roll back. */
export async function resolveConnectionCredentials(
  run: <T>(fn: (tx: TenantTx) => Promise<T>) => Promise<T>,
  row: { id: string; kind: string; config: Record<string, unknown> },
  connectorFor: (row: { kind: string; config: Record<string, unknown> }) => Connector | undefined,
  options: Omit<CredentialOptions, 'expectedKind'> = {},
): Promise<Record<string, string>> {
  if (row.config.connector === 'enrichment' && row.config.provider === 'mcp') {
    const ws = await run(async (tx) => tx.workspaceId);
    const { provider: _provider, ...config } = storedConnectorSettings(row.config);
    const expectedNamespace = mcpCacheNamespace(McpConfig.parse(config));
    const apiKey = await enrichmentMcpToken(
      { tenant: (_ws, fn) => run(fn) },
      ws,
      row.id,
      undefined,
      options.dryRun,
      expectedNamespace,
      options.onSnapshot,
      options.deferEnrichmentActivation,
    );
    return { apiKey };
  }
  const connector = connectorFor(row);
  const stored = connector
    ? await credentialsForConnector(run, row.id, connector, row.config, {
        ...options,
        expectedKind: row.kind,
      })
    : await run(async (tx) => {
        const connection = await connectionForCredentials(tx, row.id, row.config, row.kind);
        const snapshot = connection.open();
        options.onSnapshot?.(snapshot, connection.ciphertext);
        return snapshot;
      });
  if (stored === null) throw new OAuthClientError('invalid_grant');
  return stored;
}
/**
 * Setup probes report missing authorization; operational callers still throw.
 *
 * The reason travels with the `null`, because only one of the four is
 * "reconnect": `config` is a connection whose client credentials or public URL
 * were never finished, `provider` is a token endpoint that failed this minute,
 * and `refresh_required` is a dry run declining to refresh a token that is
 * otherwise fine. Telling an operator to redo an OAuth flow for any of those
 * sends them somewhere that cannot fix it — and `verify` writes what it says
 * into `last_verify_detail`, where Settings shows it until the next attempt.
 */
export interface SetupCredentials {
  credentials: Record<string, string> | null;
  /** Raw vault record selected with the usable credentials, never a later read. */
  snapshot: Record<string, string> | undefined;
  /** Why authorization is unavailable, when the probe knows. */
  message?: string;
  /** Nothing was asked of the provider, so this says nothing about the source. */
  busy?: boolean;
  missing?: string[];
}
export async function resolveConnectionSetupCredentials(
  ...args: Parameters<typeof resolveConnectionCredentials>
): Promise<SetupCredentials> {
  let snapshot: Record<string, string> | undefined;
  const [run, row, connectorFor, options] = args;
  try {
    const credentials = await resolveConnectionCredentials(run, row, connectorFor, {
      ...options,
      onSnapshot: (stored, ciphertext) => {
        snapshot = stored;
        options?.onSnapshot?.(stored, ciphertext);
      },
    });
    return { credentials, snapshot };
  } catch (error) {
    if (error instanceof MissingConnectionInputsError)
      return { credentials: null, snapshot, message: error.message, missing: error.missing };
    if (error instanceof RequestRefusedError && error.code === 'CONFIG')
      return { credentials: null, snapshot, message: error.message };
    if (error instanceof OAuthClientError)
      return {
        credentials: null,
        snapshot,
        message: error.message,
        ...(error.reason === 'busy' ? { busy: true } : {}),
      };
    throw error;
  }
}

/**
 * The instance offers its own Slack app (ADR 0026 amendment) and connecting this
 * connection uses it: the same rule as `/connect/slack/start`.
 */
export function slackInstanceOffered(
  config: Record<string, unknown>,
  credentials: Record<string, string>,
): boolean {
  return (
    slackInstanceApp() !== undefined &&
    (config.app === 'instance' ||
      (config.app !== 'customer' &&
        (credentials.app_owner === 'instance' ||
          (!credentials.configToken && !credentials.clientId && !credentials.token))))
  );
}
export function connectionHumanStep(
  id: string,
  connector: Connector,
  publicUrl: string,
  config: Record<string, unknown> = {},
  scopes?: ConnectionAuthScopes,
  credentials: Record<string, string> = {},
): { human_url: string; what_to_say: string } {
  if (
    !(
      connector.name === 'enrichment' &&
      config.provider === 'mcp' &&
      (config.auth === 'oauth2' || config.auth === 'cimd')
    ) &&
    connector.name !== 'commonroom' &&
    connector.name !== 'github' &&
    connector.name !== 'discord' &&
    connector.setup.auth?.kind !== 'oauth2'
  )
    throw new RequestRefusedError(
      'USAGE',
      'This connector does not declare OAuth2 authentication.',
      '`describe_connector` names how this kind is authenticated.',
    );
  if (connector.name === 'discord' && !usesDiscordInstanceApp(config, credentials))
    throw new RequestRefusedError(
      'CONFIG',
      'Use your own bot token and server ID with verify_connection, or ask the operator to configure the Discord instance app.',
    );
  if (
    connector.name === 'piece:calendly' &&
    !usesOAuthInstanceApp(connector.name, config, credentials)
  )
    throw new RequestRefusedError(
      'CONFIG',
      'Calendly OAuth requires the instance app and no stored personal access token. Use the personal token with verify_connection, or remove it before connecting through OAuth.',
    );
  const cimd = posthogCimdClient(connector.name, publicUrl, credentials);
  if (connector.name === 'piece:posthog' && !cimd)
    throw new RequestRefusedError(
      'CONFIG',
      'PostHog OAuth requires an https OCMGR_PUBLIC_URL and no stored personal API key. Use the personal key with verify_connection, or remove it before connecting through OAuth.',
    );
  if (
    connector.setup.auth?.kind === 'oauth2' &&
    connector.name !== 'commonroom' &&
    connector.name !== 'enrichment'
  ) {
    const missing = ['clientId', 'clientSecret'].filter((name) => !credentials[name]);
    if (
      missing.length &&
      !(
        connector.name === 'slack' &&
        (credentials.configToken || slackInstanceOffered(config, credentials))
      ) &&
      !usesOAuthInstanceApp(connector.name, config, credentials) &&
      !cimd
    )
      throw new RequestRefusedError(
        'USAGE',
        connector.name === 'slack'
          ? 'Store configToken to create a Slack app from its manifest, or clientId and clientSecret for your own app.'
          : `Missing OAuth app inputs: ${missing.join(', ')}.`,
        'Store them with update_connection credentials, then call connect_connection. Slack can instead use credentials.configToken.',
      );
  }
  const callback = callbackUrl(publicUrl, connector.name);
  const url = new URL(`/connect/${encodeURIComponent(connector.name)}/start`, publicUrl);
  url.searchParams.set('connection', id);
  if (scopes) url.searchParams.set('scopes', scopes);
  if (connector.name === 'commonroom')
    return {
      human_url: url.toString(),
      what_to_say:
        'Open this link in your signed-in owner browser to authorize read access to Common Room, then call inspect_migration with transport: mcp. The room ID must match this connection.',
    };
  if (connector.name === 'discord')
    return {
      human_url: url.toString(),
      what_to_say: `Open this link signed in to Discord as someone who can manage the server, choose the server and approve, then call verify_connection with id ${id}.`,
    };
  if (connector.name === 'github')
    return {
      human_url: url.toString(),
      what_to_say: `Open this link in your signed-in owner browser, install the GitHub App on the organisation (creating your own first, unless this instance offers its app), then call verify_connection with id ${id}.`,
    };
  if (cimd)
    return {
      human_url: url.toString(),
      what_to_say: `Open this link while signed in as a workspace owner and approve Datum in PostHog, choosing the project you want to share, then call verify_connection with id ${id}.`,
    };
  if (usesOAuthInstanceApp(connector.name, config, credentials))
    return {
      human_url: url.toString(),
      what_to_say:
        connector.name === 'piece:typeform'
          ? `Open this link while signed in as a workspace owner and approve Datum in Typeform, then choose the form and its email question and call verify_connection with id ${id}.`
          : connector.name === 'piece:calendly'
            ? `Open this link while signed in as a workspace owner and approve Datum in Calendly, then call verify_connection with id ${id}.`
            : connector.name === 'piece:google-sheets'
              ? `Open this link while signed in as a workspace owner and approve Datum in Google, then call verify_connection with id ${id}. Create a Google Sheets sink if needed and call verify_sink with the sink ID. With no spreadsheet ID set, that step creates "Datum community" in the Google account's Drive.`
              : `Open this link while signed in as a workspace owner and approve the Datum app for your ${connector.name === 'piece:hubspot' ? 'HubSpot account' : 'account'}, then call verify_connection with id ${id}.`,
    };
  if (connector.name === 'slack' && slackInstanceOffered(config, credentials))
    return {
      human_url: url.toString(),
      what_to_say: `Open this link while signed in as a workspace owner and approve the Datum app for your Slack workspace, then call verify_connection with id ${id}.`,
    };
  if (connector.name === 'slack' && credentials.configToken)
    return {
      human_url: url.toString(),
      what_to_say:
        'Open this link while signed in as a workspace owner. Create the Slack app from its manifest using the stored configToken, then install it in your Slack workspace.',
    };
  return {
    human_url: url.toString(),
    what_to_say:
      'Open this link while signed in as a workspace owner. Approve your own ' +
      connector.name +
      ' app, registered with redirect URI ' +
      callback +
      ', then call verify_connection with id ' +
      id +
      '.',
  };
}
export async function connectionSummary(
  tx: TenantTx,
  id: string,
  connectorFor: (row: { kind: string; config: Record<string, unknown> }) => Connector | undefined,
  options: ConnectionReadOptions & { descriptor?: ConnectionHealthDescriptor } = {},
) {
  // Vault fence shared: only excludes erasure and rotation (ADR 0053).
  await lockWorkspace(tx, 'shared');
  const [row] = await tx
    .select({
      id: schema.connections.id,
      kind: schema.connections.kind,
      name: schema.connections.name,
      config: schema.connections.config,
      status: schema.connections.status,
    })
    .from(schema.connections)
    .where(eq(schema.connections.id, id))
    .limit(1)
    .for('share');
  if (!row) throw new ConnectionNotFoundError(id);
  const credentials = await readCredentials(tx, id);
  const connector = connectorFor(row);
  const mcpOAuth =
    row.config.provider === 'mcp' && (row.config.auth === 'oauth2' || row.config.auth === 'cimd');
  const mcpExpires = Number(credentials.mcp_expires_at);
  const [view] = await listConnections(tx, options.descriptor, { ...options, id, counts: false });
  if (!view) throw new ConnectionNotFoundError(id);
  return {
    ...row,
    kind: view.kind,
    source: row.kind,
    health: view.health,
    createdAt: view.createdAt,
    lastVerify: view.lastVerify ?? null,
    inbound: await inboundHealth(tx, id),
    credentials: Object.keys(credentials).sort(),
    warnings: urlSecretWarnings(connector, row.config, credentials),
    auth:
      connector?.setup.auth?.kind === 'oauth2' || mcpOAuth
        ? {
            kind: 'oauth2' as const,
            scope: credentials.scope ?? '',
            expiresAt: mcpOAuth
              ? Number.isFinite(mcpExpires) && mcpExpires > 0
                ? new Date(mcpExpires).toISOString()
                : null
              : (credentials.expires_at ?? null),
            status: row.status,
          }
        : { kind: 'secret' as const },
  };
}
