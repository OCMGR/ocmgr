import { randomUUID } from 'node:crypto';
import {
  discordInstanceApp,
  discordInstanceGrant,
  exchangeDiscordCode,
  usesDiscordInstanceApp,
} from '@ocmgr/connector-discord';
import {
  brokerGitHub,
  convertGitHubManifest,
  exchangeGitHubUserCode,
  GITHUB_APP_CREDENTIAL_NAMES,
  GitHubAppError,
  githubInstanceApp,
  githubInstanceGrant,
  renderGitHubManifest,
  userHasGitHubInstallation,
  validateGitHubInstallation,
} from '@ocmgr/connector-github';
import {
  authorizationUrl,
  callbackUrl,
  consumeOAuthState,
  createOAuthState,
  exchangeCode,
  oauthRelayCookieDomain,
  oauthReturnUrl,
  relayState,
  stripRelayState,
} from '@ocmgr/connector-oauth';
import {
  createSlackManifestApp,
  SLACK_APP_CREDENTIAL_NAMES,
  SLACK_BOT_SCOPES,
  SlackManifestError,
  slackApiConnector,
  slackInstanceApp,
  slackInstanceGrant,
  updateSlackManifestApp,
} from '@ocmgr/connector-slack';
import { connectorForConnection } from '@ocmgr/connectors';
import { schema, type TenantTx } from '@ocmgr/db';
import { confirmAppInstallation, policyFetch } from '@ocmgr/egress';
import {
  ConnectionNotFoundError,
  claimInstanceAppTenant,
  connectionActivated,
  instanceAppConflict,
  readCredentials,
  readCredentialsForUpdate,
  setCredentials,
  statusAfterAuthorization,
  updateConnection,
} from '@ocmgr/engine';
import { eq } from 'drizzle-orm';
import { type Context, Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { z } from 'zod';
import { readBody } from './body.js';
import { connectBinding } from './connect-binding.js';
import { assertConnectStart, requireConnectGet } from './connect-security.js';
import { ApiError, notFound, unauthenticated } from './errors.js';
import { type ApiEnv, requireScope } from './principal.js';
import { clientIp } from './trusted-proxy.js';
import type { ServerDeps } from './types.js';

const uuid = z.uuid();
const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c,
  );
const bind = (config: unknown, credentials: Record<string, string>) =>
  connectBinding({ config, credentials });
function session(c: Context<ApiEnv>) {
  const p = c.get('principal');
  if (p?.kind !== 'session' || !p.sessionId)
    throw unauthenticated('Connect this source from a signed-in browser session.');
  return { ...p, sessionId: p.sessionId };
}
async function load(tx: TenantTx, id: string, kind: string) {
  if (!uuid.safeParse(id).success) throw notFound('No such connection.');
  const credentials = await readCredentials(tx, id);
  const [row] = await tx
    .select()
    .from(schema.connections)
    .where(eq(schema.connections.id, id))
    .limit(1);
  if (!row || connectorForConnection(row)?.name !== kind) throw new ConnectionNotFoundError(id);
  return { row, credentials };
}
/**
 * For the read-modify-writes. Vault, graph, row, in the order a connection update
 * and activation take them, with the record stable until this transaction ends.
 */
async function loadForUpdate(tx: TenantTx, id: string, kind: string) {
  if (!uuid.safeParse(id).success) throw notFound('No such connection.');
  await readCredentialsForUpdate(tx, id, { graph: true });
  return load(tx, id, kind);
}
export function manifestConnectRouter(
  deps: ServerDeps & { manifestFetch?: typeof fetch },
): Hono<ApiEnv> {
  const app = new Hono<ApiEnv>();
  const publicUrl = deps.publicUrl ?? deps.auth?.publicUrl ?? 'http://localhost';
  const returnUrl = (kind: string) =>
    oauthReturnUrl(publicUrl, kind, true, deps.oauthRelay?.origin);
  const fetcher = deps.manifestFetch ?? fetch;
  const now = () => deps.now?.() ?? new Date();
  const providerError = (error: unknown): never => {
    if (error instanceof GitHubAppError || error instanceof SlackManifestError)
      throw new ApiError('CONNECTOR', error.message);
    throw error;
  };
  const flowState = (
    tx: TenantTx,
    id: string,
    kind: string,
    sessionId: string,
    binding: string,
    redirectUri?: string,
  ) =>
    createOAuthState(tx, {
      connectionId: id,
      kind,
      sessionId,
      pkce: false,
      binding,
      ...(deps.oauthRelay && redirectUri ? { redirectUri } : {}),
      now: now(),
    });
  for (const kind of ['github', 'slack', 'discord'])
    app.use(`/connect/${kind}/*`, async (c, next) => {
      session(c);
      c.header('cache-control', 'no-store');
      /*
       * `same-origin`, not `no-referrer`: these pages render a form the browser
       * posts back here, and under `no-referrer` that POST carries
       * `Origin: null` rather than this origin. The referrer is still stripped
       * for every other origin, to keep referrers private.
       */
      c.header('referrer-policy', 'same-origin');
      c.header(
        'content-security-policy',
        "default-src 'none'; form-action 'self' https://github.com; base-uri 'none'; frame-ancestors 'none'",
      );
      await next();
    });
  const assertNoCreation = (credentials: Record<string, string>) => {
    if (Number(credentials.app_setup_expires ?? 0) > now().getTime())
      throw new ApiError(
        'CONFLICT',
        'App creation is already in progress. Wait for that attempt to finish.',
      );
  };
  const claimCreation = async (workspaceId: string, id: string, kind: string, binding: string) => {
    const claim = randomUUID();
    const loaded = await deps.db.tenant(workspaceId, async (tx) => {
      const current = await loadForUpdate(tx, id, kind);
      if (bind(current.row.config, current.credentials) !== binding)
        throw new ApiError('CONFLICT', 'The connection changed. Start again.');
      assertNoCreation(current.credentials);
      const credentials: Record<string, string> = {
        ...current.credentials,
        app_setup_attempt: claim,
        app_setup_expires: String(now().getTime() + 600_000),
      };
      await setCredentials(tx, id, credentials);
      return { ...current, credentials };
    });
    return { claim, loaded, binding: bind(loaded.row.config, loaded.credentials) };
  };
  const releaseCreation = async (workspaceId: string, id: string, claim: string) => {
    await deps.db.tenant(workspaceId, async (tx) => {
      const credentials = await readCredentialsForUpdate(tx, id);
      if (credentials.app_setup_attempt !== claim) return;
      delete credentials.app_setup_attempt;
      delete credentials.app_setup_expires;
      await setCredentials(tx, id, credentials);
    });
  };
  /**
   * The provider said no, or said nothing useful.
   *
   * Called *after* the state has been consumed, so a denial spends the attempt
   * exactly as an approval does. The target is `/sources` and nothing else —
   * never a query parameter — and the provider's own words are reduced to one
   * of two values, because they are attacker-influenced text on a page a
   * workspace owner is looking at.
   */
  const denied = (c: Context<ApiEnv>): Response | undefined => {
    const error = c.req.query('error');
    if (error === undefined) return undefined;
    const landing = new URL('/sources', publicUrl);
    landing.searchParams.set(
      'error',
      error === 'access_denied' ? 'access_denied' : 'provider_error',
    );
    return c.redirect(landing.toString(), 302);
  };
  const sameSite = (c: Context<ApiEnv>) => assertConnectStart(c, publicUrl);

  app.get('/connect/discord/start', requireScope('admin'), requireConnectGet, async (c) => {
    sameSite(c);
    const p = session(c);
    const id = c.req.query('connection') ?? '';
    const instance = discordInstanceApp();
    const result = await deps.db.tenant(p.workspaceId, async (tx) => {
      const { row, credentials } = await load(tx, id, 'discord');
      if (!instance || !usesDiscordInstanceApp(row.config, credentials))
        throw new ApiError(
          'CONFIG',
          'Use your own bot token and server ID with verify_connection, or configure the Discord instance app.',
        );
      const state = await flowState(
        tx,
        id,
        'discord',
        p.sessionId,
        `instance:${instance.appId}:${bind(row.config, credentials)}`,
        returnUrl('discord'),
      );
      return { state: state.state, guildId: row.config.guildId };
    });
    if (!instance) throw new ApiError('CONFIG', 'The Discord instance app is not configured.');
    const url = new URL('https://discord.com/oauth2/authorize');
    for (const [name, value] of Object.entries({
      client_id: instance.appId,
      scope: 'bot',
      permissions: '66560',
      response_type: 'code',
      redirect_uri: returnUrl('discord'),
      state: relayState(deps.oauthRelay?.slug, result.state),
    }))
      url.searchParams.set(name, value);
    if (typeof result.guildId === 'string') {
      url.searchParams.set('guild_id', result.guildId);
      url.searchParams.set('disable_guild_select', 'true');
    }
    return c.redirect(url.toString(), 302);
  });
  app.get('/connect/discord/callback', requireScope('admin'), requireConnectGet, async (c) => {
    const p = session(c);
    const attempt = await deps.db.tenant(p.workspaceId, (tx) =>
      consumeOAuthState(tx, {
        state: stripRelayState(c.req.query('state') ?? '', deps.oauthRelay?.slug),
        kind: 'discord',
        sessionId: p.sessionId,
        now: now(),
      }),
    );
    const cancelled = denied(c);
    if (cancelled) return cancelled;
    const instance = discordInstanceApp();
    const prefix = `instance:${instance?.appId}:`;
    if (!instance || !attempt.binding.startsWith(prefix))
      throw new ApiError('CONFIG', 'The Discord instance app changed. Start Connect again.');
    const binding = attempt.binding.slice(prefix.length);
    const loaded = await deps.db.tenant(p.workspaceId, (tx) =>
      load(tx, attempt.connectionId, 'discord'),
    );
    if (bind(loaded.row.config, loaded.credentials) !== binding)
      throw new ApiError('CONFLICT', 'The connection changed. Start again.');
    const code = c.req.query('code');
    if (!code || code.length > 8192)
      throw new ApiError('CONFIG', 'Discord did not return an authorization code.');
    const guildId = await exchangeDiscordCode(
      instance,
      code,
      attempt.redirectUri ?? callbackUrl(publicUrl, 'discord'),
      deps.manifestFetch,
    ).catch(() => {
      throw new ApiError(
        'CONFIG',
        'Discord did not confirm a server installation. Start Connect again.',
      );
    });
    if (
      (c.req.query('guild_id') !== undefined && c.req.query('guild_id') !== guildId) ||
      (loaded.row.config.guildId !== undefined && loaded.row.config.guildId !== guildId)
    )
      throw new ApiError(
        'CONFIG',
        'The authorized Discord server does not match this installation. Create a new connection for a different server.',
      );
    await deps.db.tenant(p.workspaceId, async (tx) => {
      const current = await loadForUpdate(tx, attempt.connectionId, 'discord');
      if (bind(current.row.config, current.credentials) !== binding)
        throw new ApiError('CONFLICT', 'The connection changed. Start again.');
      await claimInstanceAppTenant(tx, {
        kind: 'discord',
        tenantId: guildId,
        connectionId: attempt.connectionId,
        now: now(),
      });
      const credentials = { ...current.credentials };
      for (const name of [
        'token',
        'access_token',
        'refresh_token',
        'accessToken',
        'clientId',
        'clientSecret',
      ])
        delete credentials[name];
      credentials.app_owner = 'instance';
      credentials.instance_grant = discordInstanceGrant(instance, attempt.connectionId, guildId);
      await setCredentials(tx, attempt.connectionId, credentials);
      await updateConnection(tx, {
        connectionId: attempt.connectionId,
        config: { guildId, app: 'instance' },
        connectorFor: connectorForConnection,
        actor: { type: 'user', id: p.userId },
      });
      await tx
        .update(schema.connections)
        .set({ status: statusAfterAuthorization, updatedAt: now() })
        .where(eq(schema.connections.id, attempt.connectionId));
      await connectionActivated(tx, attempt.connectionId);
      await tx.insert(schema.auditEvents).values({
        actorType: 'user',
        actorId: p.userId,
        action: 'connection.connected',
        subjects: {
          connectionId: attempt.connectionId,
          kind: 'discord',
          app: 'instance',
          clientIp: clientIp(c),
        },
      });
    });
    const landing = new URL('/sources', publicUrl);
    landing.searchParams.set('connected', attempt.connectionId);
    return c.redirect(landing.toString(), 302);
  });

  /*
   * The instance's own GitHub App (ADR 0026 amendment), in three legs:
   * start sends the owner to install the public app on their organisation; GitHub
   * returns them to `setup` with an installation ID anybody could have typed, so
   * `setup` asks GitHub who they are; `callback` then checks that this GitHub
   * user can see that installation, and that it is in the organisation this
   * connection names, before anything is stored. Each leg spends a single-use
   * state bound to this browser session and to the connection as it stood.
   */
  const instanceApp = deps.githubInstanceApp ?? githubInstanceApp();
  const INSTALL_COOKIE = 'ocmgr_github_install';
  const installCookieOptions = {
    httpOnly: true,
    secure: new URL(publicUrl).protocol === 'https:',
    sameSite: 'Lax' as const,
    path: '/connect/github',
  };
  const pendingPrefix = 'datum_oauth_pending_';
  const domain = oauthRelayCookieDomain(publicUrl, deps.oauthRelay);
  const relayCookie =
    domain && deps.oauthRelay
      ? {
          slug: deps.oauthRelay.slug,
          pending: pendingPrefix + deps.oauthRelay.slug,
          options: {
            domain,
            path: '/connect/github/setup',
            httpOnly: true,
            secure: true,
            sameSite: 'Lax' as const,
          },
        }
      : undefined;
  const usesInstanceApp = (config: Record<string, unknown>, credentials: Record<string, string>) =>
    instanceApp !== undefined &&
    (config.app === 'instance' ||
      (config.app !== 'customer' && (credentials.app_owner === 'instance' || !credentials.app_id)));
  app.get('/connect/github/start', requireScope('admin'), requireConnectGet, async (c) => {
    sameSite(c);
    const p = session(c);
    const id = c.req.query('connection') ?? '';
    const install = await deps.db.tenant(p.workspaceId, async (tx) => {
      const { row, credentials } = await load(tx, id, 'github');
      if (!instanceApp || !usesInstanceApp(row.config, credentials)) return undefined;
      const attempt = await flowState(
        tx,
        id,
        'github-install',
        p.sessionId,
        bind(row.config, credentials),
      );
      return attempt.state;
    });
    if (install && instanceApp) {
      // GitHub may or may not hand `state` back to the setup URL; the cookie
      // carries it either way. It is the state, not a credential: spending it
      // still needs this session.
      setCookie(c, INSTALL_COOKIE, install, { ...installCookieOptions, maxAge: 600 });
      const target = new URL(
        `https://github.com/apps/${encodeURIComponent(instanceApp.slug)}/installations/new`,
      );
      target.searchParams.set('state', relayState(deps.oauthRelay?.slug, install));
      if (relayCookie) {
        const options = { ...relayCookie.options, maxAge: 600 };
        setCookie(c, 'datum_oauth_cell', relayCookie.slug, options);
        setCookie(c, relayCookie.pending, '1', options);
      }
      return c.redirect(target.href, 302);
    }
    const form = await deps.db.tenant(p.workspaceId, async (tx) => {
      const { row, credentials } = await load(tx, id, 'github');
      assertNoCreation(credentials);
      const org = String(row.config.org ?? '');
      const manifest = renderGitHubManifest(publicUrl, id, org);
      const attempt = await flowState(
        tx,
        id,
        'github-manifest',
        p.sessionId,
        bind(row.config, credentials),
      );
      const action = new URL(
        `https://github.com/organizations/${encodeURIComponent(org)}/settings/apps/new`,
      );
      action.searchParams.set('state', attempt.state);
      return { action: action.href, manifest };
    });
    return c.html(
      `<!doctype html><html><head><meta charset="utf-8"><title>Create GitHub App</title></head><body><h1>Create your GitHub App</h1><p>GitHub will ask you to create and install an organisation-owned app.</p><form method="post" action="${escapeHtml(form.action)}"><input type="hidden" name="manifest" value="${escapeHtml(JSON.stringify(form.manifest))}"><button type="submit">Continue to GitHub</button></form></body></html>`,
    );
  });
  app.get('/connect/github/manifest', requireScope('admin'), requireConnectGet, async (c) => {
    const p = session(c);
    const attempt = await deps.db.tenant(p.workspaceId, (tx) =>
      consumeOAuthState(tx, {
        state: c.req.query('state') ?? '',
        kind: 'github-manifest',
        sessionId: p.sessionId,
        now: now(),
      }),
    );
    const cancelled = denied(c);
    if (cancelled) return cancelled;
    const code = c.req.query('code');
    if (!code || code.length > 8192)
      throw new ApiError('USAGE', 'GitHub did not return an app code. Start again.');
    const claimed = await claimCreation(
      p.workspaceId,
      attempt.connectionId,
      'github',
      attempt.binding,
    );
    attempt.binding = claimed.binding;
    try {
      const result = await convertGitHubManifest(code, fetcher).catch(providerError);
      await deps.db.tenant(p.workspaceId, async (tx) => {
        const current = await loadForUpdate(tx, attempt.connectionId, 'github');
        if (bind(current.row.config, current.credentials) !== attempt.binding)
          throw new ApiError('CONFLICT', 'The connection changed. Start again.');
        await setCredentials(tx, attempt.connectionId, result.credentials);
        await updateConnection(tx, {
          connectionId: attempt.connectionId,
          config: { ...result.config, installation_id: null },
          connectorFor: connectorForConnection,
          actor: { type: 'user', id: p.userId },
        });
        await tx.insert(schema.auditEvents).values({
          actorType: 'user',
          actorId: p.userId,
          action: 'connection.app_created',
          subjects: { connectionId: attempt.connectionId, kind: 'github', clientIp: clientIp(c) },
        });
      });
      return c.redirect(result.human_url, 302);
    } finally {
      await releaseCreation(p.workspaceId, attempt.connectionId, claimed.claim);
    }
  });
  app.get('/connect/github/setup', requireScope('admin'), requireConnectGet, async (c) => {
    const p = session(c);
    if (!instanceApp) throw notFound('This instance has no GitHub App of its own.');
    const returnedState = c.req.query('state');
    if (returnedState === undefined && relayCookie) {
      // The directory hint is shared. Only finish a stateless return when this
      // browser has no pending installation for a different cell.
      const otherPending = Object.entries(getCookie(c)).some(
        ([name, value]) =>
          name.startsWith(pendingPrefix) && name !== relayCookie.pending && value === '1',
      );
      if (otherPending)
        throw new ApiError(
          'CONFLICT',
          'GitHub did not return a state and another cell has a pending installation. Wait ten minutes, then start one installation from Settings → Sources.',
        );
    }
    const state = stripRelayState(
      returnedState ?? getCookie(c, INSTALL_COOKIE) ?? '',
      deps.oauthRelay?.slug,
    );
    deleteCookie(c, INSTALL_COOKIE, installCookieOptions);
    const attempt = await deps.db.tenant(p.workspaceId, (tx) =>
      consumeOAuthState(tx, { state, kind: 'github-install', sessionId: p.sessionId, now: now() }),
    );
    if (relayCookie) deleteCookie(c, relayCookie.pending, relayCookie.options);
    const cancelled = denied(c);
    if (cancelled) return cancelled;
    const raw = c.req.query('installation_id') ?? '';
    const installationId = /^[1-9][0-9]{0,15}$/.test(raw) ? Number(raw) : Number.NaN;
    if (!Number.isSafeInteger(installationId))
      throw new ApiError('USAGE', 'GitHub did not say which installation to connect. Start again.');
    const next = await deps.db.tenant(p.workspaceId, async (tx) => {
      const { row, credentials } = await load(tx, attempt.connectionId, 'github');
      if (bind(row.config, credentials) !== attempt.binding)
        throw new ApiError('CONFLICT', 'The connection changed. Start again.');
      return flowState(
        tx,
        attempt.connectionId,
        'github-user',
        p.sessionId,
        `${attempt.binding}.${installationId}`,
        returnUrl('github'),
      );
    });
    const authorize = new URL('https://github.com/login/oauth/authorize');
    authorize.searchParams.set('client_id', instanceApp.clientId);
    authorize.searchParams.set('redirect_uri', returnUrl('github'));
    authorize.searchParams.set('state', relayState(deps.oauthRelay?.slug, next.state));
    return c.redirect(authorize.href, 302);
  });
  app.get('/connect/github/callback', requireScope('admin'), requireConnectGet, async (c) => {
    const p = session(c);
    if (!instanceApp) throw notFound('This instance has no GitHub App of its own.');
    const attempt = await deps.db.tenant(p.workspaceId, (tx) =>
      consumeOAuthState(tx, {
        state: stripRelayState(c.req.query('state') ?? '', deps.oauthRelay?.slug),
        kind: 'github-user',
        sessionId: p.sessionId,
        now: now(),
      }),
    );
    const cancelled = denied(c);
    if (cancelled) return cancelled;
    const code = c.req.query('code');
    if (!code || code.length > 8192)
      throw new ApiError('USAGE', 'GitHub did not return an authorization code. Start again.');
    const dot = attempt.binding.lastIndexOf('.');
    const binding = attempt.binding.slice(0, dot);
    const installationId = Number(attempt.binding.slice(dot + 1));
    const org = await deps.db.tenant(p.workspaceId, async (tx) => {
      const { row, credentials } = await load(tx, attempt.connectionId, 'github');
      if (bind(row.config, credentials) !== binding)
        throw new ApiError('CONFLICT', 'The connection changed. Start again.');
      return String(row.config.org ?? '');
    });
    const grantCheckStartedAt = now();
    if (!instanceApp.pem) {
      await brokerGitHub(
        { op: 'github.connect', appId: instanceApp.appId, installationId, org, code },
        deps.manifestFetch,
      ).catch(providerError);
    } else {
      const userToken = await exchangeGitHubUserCode(
        instanceApp,
        code,
        attempt.redirectUri ?? callbackUrl(publicUrl, 'github'),
        fetcher,
      ).catch(providerError);
      const visible = await userHasGitHubInstallation(userToken, installationId, fetcher).catch(
        providerError,
      );
      if (!visible || visible.login.toLowerCase() !== org.toLowerCase())
        throw new ApiError(
          'FORBIDDEN',
          `Install the Datum GitHub App on ${org} as someone who can manage it, then connect again.`,
        );
      await validateGitHubInstallation(
        { app_id: instanceApp.appId, pem: instanceApp.pem },
        org,
        installationId,
        fetcher,
      ).catch(providerError);
    }
    await deps.db.tenant(p.workspaceId, async (tx) => {
      const current = await loadForUpdate(tx, attempt.connectionId, 'github');
      if (bind(current.row.config, current.credentials) !== binding)
        throw new ApiError('CONFLICT', 'The connection changed. Start again.');
      await claimInstanceAppTenant(tx, {
        kind: 'github',
        tenantId: String(installationId),
        connectionId: attempt.connectionId,
        now: now(),
        grantCheckStartedAt,
      });
      const credentials: Record<string, string> = { ...current.credentials };
      for (const name of GITHUB_APP_CREDENTIAL_NAMES) delete credentials[name];
      delete credentials.app_setup_attempt;
      delete credentials.app_setup_expires;
      credentials.app_owner = 'instance';
      credentials.instance_grant = githubInstanceGrant(
        instanceApp,
        attempt.connectionId,
        installationId,
      );
      await setCredentials(tx, attempt.connectionId, credentials);
      await updateConnection(tx, {
        connectionId: attempt.connectionId,
        config: { app: 'instance', slug: instanceApp.slug, installation_id: installationId },
        connectorFor: connectorForConnection,
        actor: { type: 'user', id: p.userId },
      });
      await tx
        .update(schema.connections)
        .set({ status: statusAfterAuthorization, updatedAt: now() })
        .where(eq(schema.connections.id, attempt.connectionId));
      await connectionActivated(tx, attempt.connectionId);
      await tx.insert(schema.auditEvents).values({
        actorType: 'user',
        actorId: p.userId,
        action: 'connection.connected',
        subjects: {
          connectionId: attempt.connectionId,
          kind: 'github',
          app: 'instance',
          clientIp: clientIp(c),
        },
      });
    });
    const landing = new URL('/sources', publicUrl);
    landing.searchParams.set('connected', attempt.connectionId);
    return c.redirect(landing.toString(), 302);
  });
  /*
   * The instance's own Slack app (ADR 0026 amendment). A connection
   * that has no app of its own, or that says `app: instance`, goes straight to
   * Slack's consent screen for it; the callback binds the returned team to this
   * connection and stores the bot token with a grant, never the app's secrets.
   */
  const slackApp = deps.slackInstanceApp ?? slackInstanceApp();
  const INSTANCE_BINDING = 'instance:';
  const usesSlackInstanceApp = (
    config: Record<string, unknown>,
    credentials: Record<string, string>,
  ) =>
    slackApp !== undefined &&
    (config.app === 'instance' ||
      (config.app !== 'customer' &&
        (credentials.app_owner === 'instance' ||
          (!credentials.configToken && !credentials.clientId && !credentials.token))));
  app.get('/connect/slack/start', requireScope('admin'), requireConnectGet, async (c) => {
    sameSite(c);
    const p = session(c);
    const id = c.req.query('connection') ?? '';
    const result = await deps.db.tenant(p.workspaceId, async (tx) => {
      const { row, credentials } = await load(tx, id, 'slack');
      if (slackApp && usesSlackInstanceApp(row.config, credentials)) {
        // The instance's own app: straight to Slack's consent screen. The prefix
        // tells the callback which app's credentials exchange the code.
        const attempt = await flowState(
          tx,
          id,
          'slack',
          p.sessionId,
          `${INSTANCE_BINDING}${bind(row.config, credentials)}`,
          returnUrl('slack'),
        );
        const url = new URL('https://slack.com/oauth/v2/authorize');
        url.searchParams.set('client_id', slackApp.clientId);
        url.searchParams.set('redirect_uri', returnUrl('slack'));
        url.searchParams.set('state', relayState(deps.oauthRelay?.slug, attempt.state));
        url.searchParams.set('scope', SLACK_BOT_SCOPES.join(','));
        return { url: url.href };
      }
      assertNoCreation(credentials);
      if (credentials.configToken) {
        const attempt = await flowState(
          tx,
          id,
          'slack-manifest',
          p.sessionId,
          bind(row.config, credentials),
        );
        return { state: attempt.state };
      }
      const auth = slackApiConnector.setup.auth;
      if (auth?.kind !== 'oauth2' || !credentials.clientId || !credentials.clientSecret)
        throw new ApiError(
          'CONFIG',
          'Generate an app configuration token at api.slack.com/apps, store configToken on this connection, then connect again.',
        );
      const attempt = await flowState(tx, id, 'slack', p.sessionId, bind(row.config, credentials));
      const url = new URL(
        authorizationUrl(auth, {
          clientId: credentials.clientId,
          redirectUri: callbackUrl(publicUrl, 'slack'),
          state: attempt.state,
        }),
      );
      url.searchParams.set('scope', SLACK_BOT_SCOPES.join(','));
      return { url: url.href };
    });
    if (result.url) return c.redirect(result.url, 302);
    return c.html(
      `<!doctype html><html><head><meta charset="utf-8"><title>Create Slack App</title></head><body><h1>Create or update your Slack app</h1><p>Datum will configure your own Slack app and then ask you to install it.</p><form method="post" action="/connect/slack/manifest"><input type="hidden" name="state" value="${escapeHtml(result.state ?? '')}"><button type="submit">Create or update app</button></form></body></html>`,
    );
  });
  app.post('/connect/slack/manifest', requireScope('admin'), async (c) => {
    sameSite(c);
    const p = session(c);
    const form = new URLSearchParams(await readBody(c, 16_384));
    const attempt = await deps.db.tenant(p.workspaceId, (tx) =>
      consumeOAuthState(tx, {
        state: form.get('state') ?? '',
        kind: 'slack-manifest',
        sessionId: p.sessionId,
        now: now(),
      }),
    );
    const claimed = await claimCreation(
      p.workspaceId,
      attempt.connectionId,
      'slack',
      attempt.binding,
    );
    attempt.binding = claimed.binding;
    const original = claimed.loaded;
    try {
      if (!original.credentials.configToken)
        throw new ApiError('CONFIG', 'Supply a Slack app configuration token.');
      const input = {
        configToken: original.credentials.configToken,
        publicUrl,
        connectionId: attempt.connectionId,
        fetch: fetcher,
      };
      let expectedBinding = attempt.binding;
      // Commit credentials before enabling subscriptions: Slack can call us during update.
      const result =
        typeof original.row.config.app_id === 'string'
          ? await updateSlackManifestApp({ ...input, appId: original.row.config.app_id }).catch(
              providerError,
            )
          : await createSlackManifestApp({
              ...input,
              persist: async (registration) => {
                await deps.db.tenant(p.workspaceId, async (tx) => {
                  const current = await loadForUpdate(tx, attempt.connectionId, 'slack');
                  if (bind(current.row.config, current.credentials) !== attempt.binding)
                    throw new ApiError('CONFLICT', 'The connection changed. Start again.');
                  const credentials = { ...current.credentials, ...registration.credentials };
                  delete credentials.configToken;
                  await setCredentials(tx, attempt.connectionId, credentials);
                  const updated = await updateConnection(tx, {
                    connectionId: attempt.connectionId,
                    config: registration.config,
                    connectorFor: connectorForConnection,
                    actor: { type: 'user', id: p.userId },
                  });
                  expectedBinding = bind(updated.config, credentials);
                });
              },
            }).catch(providerError);
      await deps.db.tenant(p.workspaceId, async (tx) => {
        const current = await loadForUpdate(tx, attempt.connectionId, 'slack');
        if (bind(current.row.config, current.credentials) !== expectedBinding)
          throw new ApiError(
            'CONFLICT',
            'The connection changed while configuring the Slack app. Start again.',
          );
        delete current.credentials.configToken;
        await setCredentials(tx, attempt.connectionId, current.credentials);
        await updateConnection(tx, {
          connectionId: attempt.connectionId,
          config: { manifestHash: result.manifestHash },
          connectorFor: connectorForConnection,
          actor: { type: 'user', id: p.userId },
        });
        await tx.insert(schema.auditEvents).values({
          actorType: 'user',
          actorId: p.userId,
          action: 'connection.app_configured',
          subjects: { connectionId: attempt.connectionId, kind: 'slack', clientIp: clientIp(c) },
        });
      });
      return c.redirect(
        `/connect/slack/start?connection=${encodeURIComponent(attempt.connectionId)}`,
        303,
      );
    } finally {
      await releaseCreation(p.workspaceId, attempt.connectionId, claimed.claim);
    }
  });
  app.get('/connect/slack/callback', requireScope('admin'), requireConnectGet, async (c) => {
    const p = session(c);
    const attempt = await deps.db.tenant(p.workspaceId, (tx) =>
      consumeOAuthState(tx, {
        state: stripRelayState(c.req.query('state') ?? '', deps.oauthRelay?.slug),
        kind: 'slack',
        sessionId: p.sessionId,
        now: now(),
      }),
    );
    const cancelled = denied(c);
    if (cancelled) return cancelled;
    const code = c.req.query('code');
    if (!code || code.length > 8192)
      throw new ApiError('USAGE', 'Slack authorization was not completed. Start again.');
    const instance = attempt.binding.startsWith(INSTANCE_BINDING);
    const binding = instance ? attempt.binding.slice(INSTANCE_BINDING.length) : attempt.binding;
    if (instance && !slackApp)
      throw new ApiError('CONFIG', "This instance's Slack app is no longer configured.");
    const original = await deps.db.tenant(p.workspaceId, (tx) =>
      load(tx, attempt.connectionId, 'slack'),
    );
    if (bind(original.row.config, original.credentials) !== binding)
      throw new ApiError('CONFLICT', 'The connection changed. Start again.');
    const auth = slackApiConnector.setup.auth;
    if (auth?.kind !== 'oauth2') throw new ApiError('CONFIG', 'Slack OAuth is unavailable.');
    let metadata: { teamId: string; botUserId: string } | undefined;
    let grantedScopes: string[] | undefined;
    let installedApp: string | undefined;
    const grantCheckStartedAt = now();
    const tokens = await exchangeCode(
      auth,
      instance && slackApp
        ? { clientId: slackApp.clientId, clientSecret: slackApp.clientSecret }
        : original.credentials,
      { code, redirectUri: attempt.redirectUri ?? callbackUrl(publicUrl, 'slack') },
      {
        fetch: fetcher,
        // The token response is read once, bounded, by exchangeCode itself; a
        // `response.clone().json()` here would read a second copy with no limit.
        onPayload: (raw) => {
          const parsed = z
            .object({
              ok: z.literal(true),
              access_token: z.string().regex(/^(?:xoxe\.)?xoxb-/),
              team: z.object({ id: z.string().min(1) }),
              bot_user_id: z.string().min(1),
              scope: z.string().optional(),
              app_id: z.string().optional(),
            })
            .safeParse(raw);
          if (parsed.success) {
            metadata = { teamId: parsed.data.team.id, botUserId: parsed.data.bot_user_id };
            installedApp = parsed.data.app_id;
            // Only Slack's returned scopes prove restoration. The OAuth client
            // may otherwise fall back to requested scopes for storage.
            grantedScopes = parsed.data.scope?.split(/[ ,]+/).filter(Boolean);
          }
        },
      },
    );
    if (!metadata) throw new ApiError('CONNECTOR', 'Slack did not return a workspace bot token.');
    if (instance && slackApp && installedApp !== undefined && installedApp !== slackApp.appId)
      throw new ApiError('CONNECTOR', 'Slack returned a token for a different app.');
    // A rotating token needs the app's client secret to refresh, which only the
    // environment holds; the refresh path reads the vault. Fail now, not in 12 hours.
    if (instance && tokens.refresh_token)
      throw new ApiError(
        'CONFIG',
        "This instance's Slack app has token rotation on, which Datum does not support for it. Its operator needs an app without token rotation.",
      );
    if (original.row.config.teamId && original.row.config.teamId !== metadata.teamId)
      throw new ApiError(
        'CONFLICT',
        'Slack installation belongs to a different workspace than this connection.',
      );
    const teamId = metadata.teamId;
    if (instance && slackApp && deps.oauthRelay) {
      const result = await confirmAppInstallation(
        { op: 'slack.connect', appId: slackApp.appId, teamId, token: tokens.access_token ?? '' },
        deps.manifestFetch ?? policyFetch,
      );
      if (result === 'claimed') throw instanceAppConflict('slack');
      if (result !== 'ok')
        throw new ApiError(
          'CONNECTOR',
          'Datum could not confirm the Slack installation. Start Connect again.',
        );
    }
    await deps.db.tenant(p.workspaceId, async (tx) => {
      const current = await loadForUpdate(tx, attempt.connectionId, 'slack');
      if (bind(current.row.config, current.credentials) !== binding)
        throw new ApiError('CONFLICT', 'The connection changed. Start again.');
      if (instance && slackApp) {
        await claimInstanceAppTenant(tx, {
          kind: 'slack',
          tenantId: teamId,
          connectionId: attempt.connectionId,
          now: now(),
          grantCheckStartedAt,
        });
        for (const name of SLACK_APP_CREDENTIAL_NAMES) delete current.credentials[name];
        current.credentials.app_owner = 'instance';
        current.credentials.instance_grant = slackInstanceGrant(
          slackApp,
          attempt.connectionId,
          teamId,
        );
      }
      for (const key of [
        'token',
        'accessToken',
        'access_token',
        'refresh_token',
        'expires_at',
        'scope',
        'token_type',
      ])
        delete current.credentials[key];
      await setCredentials(tx, attempt.connectionId, { ...current.credentials, ...tokens });
      await updateConnection(tx, {
        connectionId: attempt.connectionId,
        config: instance ? { ...metadata, app: 'instance' } : (metadata ?? {}),
        connectorFor: connectorForConnection,
        // Who connected it, on the `connection.updated` row.
        actor: { type: 'user', id: p.userId },
      });
      await tx
        .update(schema.connections)
        .set({ status: statusAfterAuthorization, updatedAt: now() })
        .where(eq(schema.connections.id, attempt.connectionId));
      await connectionActivated(tx, attempt.connectionId, {
        ...(grantedScopes ? { grantedScopes } : {}),
      });
      await tx.insert(schema.auditEvents).values({
        actorType: 'user',
        actorId: p.userId,
        action: 'connection.connected',
        subjects: {
          connectionId: attempt.connectionId,
          kind: 'slack',
          ...(instance ? { app: 'instance' } : {}),
          clientIp: clientIp(c),
        },
      });
    });
    return c.redirect(`/sources?connected=${encodeURIComponent(attempt.connectionId)}`, 302);
  });
  return app;
}
