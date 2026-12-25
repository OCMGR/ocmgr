/** Authenticated native webhook deliveries enter the durable gateway. */
import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { verifyForward } from '@ocmgr/auth/polar-webhook';
import {
  githubAppCredentials,
  githubInstanceApp,
  validateGitHubInstallation,
  verifyGitHubSignature,
} from '@ocmgr/connector-github';
import {
  oauthAppCredentials,
  oauthInstanceApp,
  verifyHubSpotSignatureV3,
} from '@ocmgr/connector-oauth';
import {
  parseEvent as parseSlackEvent,
  SlackWebhookError,
  slackAppCredentials,
  slackInstanceApp,
  verifySignature as verifySlackSignature,
} from '@ocmgr/connector-slack';
import { connectorForConnection, credentialsFor, lookupConnector } from '@ocmgr/connectors';
import { WebhookResult } from '@ocmgr/core';
import { readUsageLimit, schema, type TenantDb } from '@ocmgr/db';
import {
  connectionRequestCounter,
  findInstanceAppTenant,
  gatewaySlackClock,
  INBOUND_MAX_BYTES,
  type InboundPrepare,
  inboundDiscardReason,
  inboundJobGroups,
  instanceAppTenants,
  intakeRetry,
  readCredentials,
  readCredentialsForReceipt,
  recordInbound,
  resolveConnectionCredentials,
  revokeInstanceAppGrant,
  storedConnectorSettings,
} from '@ocmgr/engine';
import { eq } from 'drizzle-orm';
import { type Context, Hono } from 'hono';
import { z } from 'zod';
import { readWebhookBody } from './body.js';
import { compatInboundPrepare } from './compat/inbound.js';
import { ApiError, badRequest, notFound } from './errors.js';
import type { ApiEnv } from './principal.js';
import { committedWebhook, verifiedWebhook } from './rate-limit.js';
import type { ServerDeps } from './types.js';
import { withCachedWebhookConnection } from './webhook-connection-cache.js';
import { enqueueWebhook } from './webhook-enqueue.js';

function installation(body: unknown, org: unknown) {
  const parsed = z
    .object({
      action: z.string(),
      installation: z.object({
        id: z.number().int().positive(),
        account: z.object({ login: z.string() }),
      }),
    })
    .safeParse(body);
  if (
    !parsed.success ||
    parsed.data.installation.account.login.toLowerCase() !== String(org).toLowerCase()
  )
    throw badRequest('The installation does not match this connection.');
  return parsed.data;
}
const githubInstallationRef = z.object({
  installation: z.object({ id: z.number().int().positive() }),
});
const slackTeamRef = z.object({ team_id: z.string().min(1) });

function signedAppTenant(
  kind: 'github' | 'slack',
  body: unknown,
  config: Record<string, unknown>,
): string {
  const signed =
    kind === 'github'
      ? githubInstallationRef.safeParse(body).data?.installation.id
      : slackTeamRef.safeParse(body).data?.team_id;
  const pinned = kind === 'github' ? config.installation_id : config.teamId;
  if (signed === undefined || signed !== pinned)
    throw new ApiError('UNAUTHENTICATED', 'Invalid webhook installation.');
  return String(signed);
}

export function nativeWebhookRouter(deps: ServerDeps): Hono<ApiEnv> {
  const app = new Hono<ApiEnv>();
  const hubspotPublicUrl = deps.publicUrl ?? deps.auth?.publicUrl ?? 'http://localhost';
  const forwarded = (c: Context<ApiEnv>, raw: Buffer, vendor: string): boolean => {
    if (!c.req.raw.headers.has('x-ocmgr-forward-signature')) return false;
    const headers = Object.fromEntries(c.req.raw.headers);
    try {
      if (
        !deps.controlSecret ||
        !headers['webhook-id']?.startsWith(`app:${vendor}:`) ||
        headers['webhook-id'].length > 300
      )
        throw new Error('Invalid forward');
      verifyForward(raw, headers, deps.controlSecret, (deps.now?.() ?? new Date()).getTime());
    } catch {
      throw new ApiError('UNAUTHENTICATED', 'the control signature did not verify');
    }
    return true;
  };
  /** `routed`: a delivery to an instance app's address, already matched to its connection. */
  const receive = async (
    c: Context<ApiEnv>,
    routed?: {
      kind: 'github' | 'slack';
      id: string;
      raw: Buffer;
      verifiedSecret: string;
      retry: ReturnType<typeof intakeRetry>;
    },
  ) => {
    const retry = routed?.retry ?? intakeRetry();
    const kind = routed?.kind ?? c.req.param('kind') ?? '',
      // The UUID also enters the replay hash, where SQL cannot normalize it.
      id = (routed?.id ?? c.req.param('connection') ?? '').toLowerCase();
    if (
      (c.req.param('secret') !== undefined && kind !== 'circle' && kind !== 'discourse') ||
      kind === 'generic' ||
      kind.startsWith('piece:') ||
      !lookupConnector(kind)?.verifyWebhook ||
      !z.uuid().safeParse(id).success
    )
      throw notFound('No such webhook.');
    // The whole body arrives, and a webhook database slot is held, before any
    // database work, so a slow or unauthenticated sender pins no connection.
    const raw =
      routed?.raw ??
      (await readWebhookBody(
        c,
        Math.min(deps.maxBodyBytes ?? INBOUND_MAX_BYTES, INBOUND_MAX_BYTES),
      ));
    return withCachedWebhookConnection(
      deps,
      `native:${kind}:${id}`,
      async () => {
        const [target] = await retry(() =>
          deps.db.sweeper((tx) =>
            tx
              .select({ workspaceId: schema.connections.workspaceId })
              .from(schema.connections)
              .where(eq(schema.connections.id, id)),
          ),
        );
        if (!target) throw notFound('No such webhook.');
        const loaded = await retry(() =>
          deps.db.tenant(target.workspaceId, async (tx) => {
            const stored = await readCredentials(tx, id);
            const [row] = await tx
              .select()
              .from(schema.connections)
              .where(eq(schema.connections.id, id));
            const connector = row ? connectorForConnection(row) : undefined;
            if (!row || !connector?.handleWebhook || connector.name !== kind)
              throw notFound('No such webhook.');
            const config = connector.configSchema.safeParse(storedConnectorSettings(row.config));
            if (!config.success)
              throw new ApiError(
                'UNAUTHENTICATED',
                'Invalid webhook signature, timestamp or source.',
              );
            return {
              row,
              stored,
              connector,
              config: config.data,
              credentials: credentialsFor(connector, deps.credentialEnv ?? {}, stored),
            };
          }),
        );
        return { target, loaded };
      },
      async ({ target, loaded }) => {
        // Connector verifiers accept text, but replay keys retain the original
        // bytes. Refuse lossy decoding before verification so a replacement
        // character cannot authenticate several different byte sequences.
        if (!isUtf8(raw)) throw badRequest('Webhook JSON must be valid UTF-8.');
        const headers = Object.fromEntries(c.req.raw.headers.entries());
        // Gainsight identifies the subscription in the callback URL, not a delivery header.
        delete headers['x-ocmgr-provider-event'];
        if (kind === 'gainsight-cc') {
          const event = new URL(c.req.url).searchParams.get('event');
          if (!event || !/^[A-Za-z][A-Za-z0-9.]{0,100}$/.test(event))
            throw badRequest('Missing or invalid Gainsight event subscription.');
          headers['x-ocmgr-provider-event'] = event;
        }
        const now = deps.now?.() ?? new Date();
        const request = { method: 'POST', url: c.req.url, headers, rawBody: raw.toString('utf8') };
        try {
          if (!loaded.connector.verifyWebhook) throw new Error('Missing verifier');
          // A provider-authenticated Hookdeck delivery may have waited in its queue.
          // The transport determines the verification clock; the adapter owns auth.
          const verificationTime =
            kind === 'slack'
              ? gatewaySlackClock(
                  headers,
                  loaded.stored,
                  loaded.credentials.signingSecret ?? '',
                  now.getTime(),
                  id,
                )
              : now.getTime();
          if (routed) {
            // The shared endpoint already checked the HMAC. Still validate the
            // connection's cryptographic grant and bind it to that exact app key.
            const effective =
              kind === 'github'
                ? githubAppCredentials(
                    loaded.credentials,
                    id,
                    typeof loaded.row.config.installation_id === 'number'
                      ? loaded.row.config.installation_id
                      : undefined,
                  )
                : slackAppCredentials(
                    loaded.credentials,
                    id,
                    typeof loaded.row.config.teamId === 'string'
                      ? loaded.row.config.teamId
                      : undefined,
                  );
            if (
              effective[kind === 'github' ? 'webhook_secret' : 'signingSecret'] !==
              routed.verifiedSecret
            )
              throw new Error('Webhook app grant changed');
          } else
            await loaded.connector.verifyWebhook(
              {
                connectionId: id,
                ingestRunId: 'pending',
                config: loaded.config,
                credentials: loaded.credentials,
                now: () => new Date(verificationTime).toISOString(),
              },
              request,
            );
        } catch {
          throw new ApiError('UNAUTHENTICATED', 'Invalid webhook signature, timestamp or source.');
        }
        verifiedWebhook(c);
        let body: unknown;
        try {
          body = JSON.parse(request.rawBody);
        } catch {
          throw badRequest('Invalid webhook JSON.');
        }
        // A shared app signs every installation with the same key, including on
        // direct or gateway-forwarded URLs. The signed tenant must match the
        // current grant before this connection can retain even an unprocessed body.
        let appTenant: string | undefined;
        if (routed && loaded.stored.app_owner !== 'instance')
          throw new ApiError('CONFLICT', 'The connection changed during delivery; retry.');
        if (loaded.stored.app_owner === 'instance' && (kind === 'github' || kind === 'slack'))
          appTenant = signedAppTenant(kind, body, loaded.row.config);
        let intake: Pick<WebhookResult, 'providerEventId' | 'response'> = {};
        if (loaded.connector.webhookIntake) {
          try {
            intake = WebhookResult.pick({ providerEventId: true, response: true }).parse(
              await loaded.connector.webhookIntake(
                {
                  connectionId: id,
                  ingestRunId: 'pending',
                  config: loaded.config,
                  credentials: loaded.credentials,
                  now: () => now.toISOString(),
                },
                request,
              ),
            );
          } catch {
            throw badRequest('Invalid provider webhook metadata or challenge.');
          }
        }
        let response: WebhookResult['response'] = intake.response;
        let providerEventId = nativeReplayKey(kind, loaded.row.id, raw, intake.providerEventId);
        if (kind === 'gainsight-cc') {
          const eventType = headers['x-ocmgr-provider-event'];
          if (!eventType || !/^[A-Za-z][A-Za-z0-9_.-]{0,100}$/.test(eventType))
            throw badRequest('Missing or invalid provider event type.');
          providerEventId = createHash('sha256')
            .update(eventType)
            .update('\0')
            .update(raw)
            .digest('hex');
        }
        if (kind === 'github' && headers['x-github-event'] === 'installation')
          installation(body, loaded.row.config.org);
        if (kind === 'slack') {
          try {
            const parsed = parseSlackEvent(
              {
                connectionId: id,
                ingestRunId: 'pending',
                now: () => now.toISOString(),
              },
              body,
              {
                storeMessageText: false,
                includeDeleted: loaded.row.config.includeDeleted !== false,
                ...(typeof loaded.row.config.teamId === 'string'
                  ? { teamId: loaded.row.config.teamId }
                  : {}),
              },
            );
            response = parsed.response;
            providerEventId =
              parsed.providerEventId ?? createHash('sha256').update(raw).digest('hex');
          } catch (error) {
            if (error instanceof SlackWebhookError)
              throw new ApiError('UNAUTHENTICATED', 'Invalid webhook workspace.');
            throw badRequest('Invalid Slack event.');
          }
        }
        const persistedHeaders = { ...headers };
        // Only the verifier may classify the signature behind a retained receipt.
        delete persistedHeaders['x-ocmgr-github-verifier'];
        if (kind === 'github')
          persistedHeaders['x-ocmgr-github-verifier'] =
            appTenant === undefined ? 'connection' : 'installation';
        if (kind === 'bevy' && typeof loaded.row.config.webhookHeader === 'string')
          delete persistedHeaders[loaded.row.config.webhookHeader.toLowerCase()];

        const committed = await retry(() =>
          deps.db.tenant(target.workspaceId, async (tx) => {
            const { connection: current, credentials } = await readCredentialsForReceipt(tx, id);
            if (
              !current ||
              JSON.stringify(credentials) !== JSON.stringify(loaded.stored) ||
              JSON.stringify(current.config) !== JSON.stringify(loaded.row.config)
            )
              throw new ApiError('CONFLICT', 'The connection changed during delivery; retry.');
            if (
              appTenant !== undefined &&
              !(await instanceAppTenants(tx, id)).some(
                (claim) => claim.kind === kind && claim.tenantId === appTenant,
              )
            )
              throw new ApiError('UNAUTHENTICATED', 'Invalid webhook installation.');
            const receipt = await recordInbound(tx, {
              connectionId: id,
              providerEventId,
              raw,
              headers: persistedHeaders,
              rememberDelivery: kind === 'github' || kind === 'discourse' || kind === 'vanilla',
              verified: true,
              now,
              ...(response ? { status: 'ignored' as const } : {}),
            });
            const capped =
              !response &&
              (await readUsageLimit(tx, deps.billing ? 'polar' : 'off', deps.now?.()))?.state ===
                'capped';
            const [hint] =
              !response && !capped ? await inboundJobGroups(tx, [receipt.inbound_event_id]) : [];
            return { receipt, response, capped, group: hint?.groupId ?? null };
          }),
        );
        committedWebhook(c);
        const { receipt, capped, group } = committed;
        if (response)
          return new Response(response.body, {
            status: response.status,
            headers: { 'content-type': response.contentType },
          });
        if (capped) return c.json({ ...receipt, usage_state: 'capped' }, 202);
        await enqueueWebhook(deps, target.workspaceId, receipt.inbound_event_id, group);
        return c.json({ ok: true, ...receipt }, 202);
      },
    );
  };
  /*
   * The instance's own GitHub App delivers every customer's events here (ADR 0026
   * amendment). Authenticate with the app's secret first, then route on
   * the installation GitHub signed into the body. An installation no connection
   * holds is acknowledged and dropped: it is somebody who installed the app and
   * has not finished connecting, or who disconnected.
   */
  app.post('/webhooks/github/app', async (c) => {
    const retry = intakeRetry();
    const instance = deps.githubInstanceApp ?? githubInstanceApp();
    if (!instance && !c.req.raw.headers.has('x-ocmgr-forward-signature'))
      throw notFound('No such webhook.');
    const raw = await readWebhookBody(
      c,
      Math.min(deps.maxBodyBytes ?? INBOUND_MAX_BYTES, INBOUND_MAX_BYTES),
    );
    if (!isUtf8(raw)) throw badRequest('Webhook JSON must be valid UTF-8.');
    const fromControl = forwarded(c, raw, 'github');
    if (!instance) throw notFound('No such webhook.');
    if (
      !fromControl &&
      !verifyGitHubSignature(raw, c.req.header('x-hub-signature-256'), instance.webhookSecret)
    )
      throw new ApiError('UNAUTHENTICATED', 'Invalid webhook signature, timestamp or source.');
    verifiedWebhook(c);
    let body: unknown;
    try {
      body = JSON.parse(raw.toString('utf8'));
    } catch {
      throw badRequest('Invalid webhook JSON.');
    }
    const envelope = z
      .object({
        action: z.string().optional(),
        installation: z
          .object({
            id: z.number().int().positive(),
            suspended_at: z.string().nullish(),
          })
          .optional(),
      })
      .safeParse(body);
    const installationId = envelope.success ? envelope.data.installation?.id : undefined;
    if (installationId === undefined) return c.json({ ok: true, ignored: 'no_installation' }, 202);
    const tenantId = String(installationId);
    const target = await retry(() =>
      deps.db.sweeper((tx) => findInstanceAppTenant(tx, 'github', tenantId)),
    );
    if (!target) return c.json({ ok: true, ignored: 'not_connected' }, 202);
    const action = envelope.success ? envelope.data.action : undefined;
    if (
      c.req.header('x-github-event') === 'installation' &&
      (action === 'deleted' || action === 'suspend')
    ) {
      // A repository event carries only an installation reference. The event
      // header is unsigned, so revocation requires the signed installation
      // object of this app, and a signed suspension time for a suspension.
      const lifecycle = z
        .object({
          installation: z.object({
            app_id: z.number().int().positive(),
            account: z.object({ login: z.string().min(1) }),
            suspended_at: z.iso.datetime({ offset: true }).nullish(),
          }),
        })
        .safeParse(body);
      if (
        !lifecycle.success ||
        String(lifecycle.data.installation.app_id) !== instance.appId ||
        (action === 'suspend' && !lifecycle.data.installation.suspended_at)
      )
        throw badRequest('Invalid GitHub installation lifecycle event.');
      // Uninstalling is disconnecting; suspending stops it until somebody reconnects.
      // Nothing already ingested is touched.
      const suspendedAt = lifecycle.data.installation.suspended_at;
      const applied = await retry(() =>
        deps.db.tenant(target.workspaceId, (tx) =>
          revokeInstanceAppGrant(tx, {
            kind: 'github',
            connectionId: target.connectionId,
            tenantId,
            action:
              action === 'deleted' ? 'connection.app_uninstalled' : 'connection.app_suspended',
            signedEventKey: raw,
            ...(action === 'suspend' && suspendedAt && Number.isFinite(Date.parse(suspendedAt))
              ? { eventSecond: Math.floor(Date.parse(suspendedAt) / 1000) }
              : {}),
            now: deps.now?.() ?? new Date(),
          }),
        ),
      );
      return c.json(
        applied ? { ok: true, needs_reauth: true } : { ok: true, ignored: 'stale_event' },
        202,
      );
    }
    return receive(c, {
      kind: 'github',
      id: target.connectionId,
      raw,
      verifiedSecret: instance.webhookSecret,
      retry,
    });
  });
  /*
   * The instance's own Slack app delivers every customer's Events API traffic
   * here (ADR 0026 amendment). Authenticate with the app's signing
   * secret, answer Slack's URL check, then route on the signed `team_id` (and
   * refuse another app's `api_app_id`). Removing the app from a workspace, or
   * revoking its bot token, disconnects that workspace's connection.
   */
  app.post('/webhooks/slack/app', async (c) => {
    const retry = intakeRetry();
    const instance = deps.slackInstanceApp ?? slackInstanceApp();
    if (!instance && !c.req.raw.headers.has('x-ocmgr-forward-signature'))
      throw notFound('No such webhook.');
    const raw = await readWebhookBody(
      c,
      Math.min(deps.maxBodyBytes ?? INBOUND_MAX_BYTES, INBOUND_MAX_BYTES),
    );
    if (!isUtf8(raw)) throw badRequest('Webhook JSON must be valid UTF-8.');
    const fromControl = forwarded(c, raw, 'slack');
    if (!instance) throw notFound('No such webhook.');
    try {
      if (!fromControl)
        verifySlackSignature(
          {
            method: 'POST',
            url: c.req.url,
            headers: Object.fromEntries(c.req.raw.headers.entries()),
            rawBody: raw.toString('utf8'),
          },
          instance.signingSecret,
          (deps.now?.() ?? new Date()).getTime(),
        );
    } catch {
      throw new ApiError('UNAUTHENTICATED', 'Invalid webhook signature, timestamp or source.');
    }
    verifiedWebhook(c);
    let body: unknown;
    try {
      body = JSON.parse(raw.toString('utf8'));
    } catch {
      throw badRequest('Invalid webhook JSON.');
    }
    const envelope = z
      .object({
        type: z.string(),
        challenge: z.string().max(1024).optional(),
        api_app_id: z.string().optional(),
        event_id: z.string().min(1).optional(),
        event_time: z.number().int().nonnegative().optional(),
        team_id: z.string().min(1).optional(),
        event: z
          .object({
            type: z.string().optional(),
            tokens: z.object({ bot: z.array(z.string()).optional() }).optional(),
          })
          .optional(),
      })
      .safeParse(body);
    if (!envelope.success) throw badRequest('Invalid Slack event.');
    const event = envelope.data;
    if (event.type === 'url_verification') return c.json({ challenge: event.challenge ?? '' }, 200);
    if (event.api_app_id !== undefined && event.api_app_id !== instance.appId)
      throw new ApiError('UNAUTHENTICATED', 'Invalid webhook workspace.');
    if (event.team_id === undefined) return c.json({ ok: true, ignored: 'no_team' }, 202);
    const tenantId = event.team_id;
    const target = await retry(() =>
      deps.db.sweeper((tx) => findInstanceAppTenant(tx, 'slack', tenantId)),
    );
    if (!target) return c.json({ ok: true, ignored: 'not_connected' }, 202);
    const kind = event.event?.type;
    const disconnect =
      kind === 'app_uninstalled' ||
      (kind === 'tokens_revoked' && (event.event?.tokens?.bot?.length ?? 0) > 0);
    if (disconnect) {
      // Nothing already ingested is touched; reconnecting installs the app again.
      const applied = await retry(() =>
        deps.db.tenant(target.workspaceId, (tx) =>
          revokeInstanceAppGrant(tx, {
            kind: 'slack',
            connectionId: target.connectionId,
            tenantId,
            action:
              kind === 'app_uninstalled'
                ? 'connection.app_uninstalled'
                : 'connection.tokens_revoked',
            signedEventKey: event.event_id ?? raw,
            ...(event.event_time === undefined ? {} : { eventSecond: event.event_time }),
            now: deps.now?.() ?? new Date(),
          }),
        ),
      );
      return c.json(
        applied ? { ok: true, needs_reauth: true } : { ok: true, ignored: 'stale_event' },
        202,
      );
    }
    return receive(c, {
      kind: 'slack',
      id: target.connectionId,
      raw,
      verifiedSecret: instance.signingSecret,
      retry,
    });
  });
  /*
   * The instance's own HubSpot app delivers every connected account's events
   * here (ADR 0026 amendment): a HubSpot app has one webhook target.
   * Authenticate with HubSpot's v3 signature under the app's client secret, over
   * the public URL HubSpot called, then route each event on the portal it names.
   * One request may carry several portals' events, so each portal's share is
   * stored as its own delivery on the connection holding it. A portal no
   * connection holds is acknowledged and dropped. HubSpot sends no uninstall
   * event; an uninstall surfaces as a refused refresh, which releases the portal.
   */
  app.post('/webhooks/hubspot/app', async (c) => {
    const retry = intakeRetry();
    // Read from the environment, as the connect flow and token refresh read it.
    const instance = oauthInstanceApp('piece:hubspot');
    if (!instance && !c.req.raw.headers.has('x-ocmgr-forward-signature'))
      throw notFound('No such webhook.');
    const raw = await readWebhookBody(
      c,
      Math.min(deps.maxBodyBytes ?? INBOUND_MAX_BYTES, INBOUND_MAX_BYTES),
    );
    if (!isUtf8(raw)) throw badRequest('Webhook JSON must be valid UTF-8.');
    const now = deps.now?.() ?? new Date();
    const fromControl = forwarded(c, raw, 'hubspot');
    if (!instance) throw notFound('No such webhook.');
    const requested = new URL(c.req.url);
    const signedUri = new URL(
      `${requested.pathname}${requested.search}`,
      hubspotPublicUrl,
    ).toString();
    if (
      !fromControl &&
      !verifyHubSpotSignatureV3({
        method: 'POST',
        uri: signedUri,
        rawBody: raw.toString('utf8'),
        signature: c.req.header('x-hubspot-signature-v3'),
        timestamp: c.req.header('x-hubspot-request-timestamp'),
        clientSecret: instance.clientSecret,
        nowMs: now.getTime(),
      })
    )
      throw new ApiError('UNAUTHENTICATED', 'Invalid webhook signature, timestamp or source.');
    verifiedWebhook(c);
    let body: unknown;
    try {
      body = JSON.parse(raw.toString('utf8'));
    } catch {
      throw badRequest('Invalid webhook JSON.');
    }
    const parsed = z
      .array(
        z.looseObject({
          portalId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
          appId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
          subscriptionType: z.string().max(128).optional(),
        }),
      )
      .max(100)
      .safeParse(body);
    if (!parsed.success) throw badRequest('Invalid HubSpot webhook.');
    const byPortal = new Map<string, unknown[]>();
    let ignored = 0;
    for (const event of parsed.data) {
      if (event.appId !== undefined && String(event.appId) !== instance.appId)
        throw new ApiError('UNAUTHENTICATED', 'Invalid webhook app.');
      // The app's subscriptions reach every account, so a type the HubSpot piece
      // does not read (a deletion, a merge) is dropped here rather than failing
      // the delivery it shares with supported events.
      if (
        event.portalId === undefined ||
        !/^(contact|company)\.(creation|propertyChange|associationChange|restore)$/.test(
          event.subscriptionType ?? '',
        )
      ) {
        ignored += 1;
        continue;
      }
      const portal = String(event.portalId);
      byPortal.set(portal, [...(byPortal.get(portal) ?? []), event]);
    }
    const accepted: Record<string, unknown>[] = [];
    const notifications: { workspaceId: string; id: string; group: string | null }[] = [];
    for (const [portal, events] of byPortal) {
      const target = await retry(() =>
        deps.db.sweeper((tx) => findInstanceAppTenant(tx, 'piece:hubspot', portal)),
      );
      if (!target) {
        ignored += events.length;
        continue;
      }
      // The whole request when it is one portal's, so the stored bytes are the signed ones.
      const share =
        byPortal.size === 1 && ignored === 0 ? raw : Buffer.from(JSON.stringify(events));
      const acceptedReceipt = await retry(() =>
        deps.db.tenant(target.workspaceId, async (tx) => {
          const { connection: row, credentials: stored } = await readCredentialsForReceipt(
            tx,
            target.connectionId,
          );
          if (
            row?.kind !== 'generic' ||
            row.config.connector !== 'piece:hubspot' ||
            row.config.enabled === false ||
            row.config.hubspotPortalId !== portal ||
            stored.app_owner !== 'instance' ||
            !(await instanceAppTenants(tx, row.id)).some(
              (claim) => claim.kind === 'piece:hubspot' && claim.tenantId === portal,
            )
          )
            return undefined;
          try {
            oauthAppCredentials('piece:hubspot', stored, row.id, row.config);
          } catch {
            return undefined;
          }
          const receipt = await recordInbound(tx, {
            connectionId: target.connectionId,
            providerEventId: createHash('sha256').update(share).digest('hex'),
            raw: share,
            headers: { 'content-type': 'application/json' },
            verified: true,
            now,
          });
          const capped =
            (await readUsageLimit(tx, deps.billing ? 'polar' : 'off', deps.now?.()))?.state ===
            'capped';
          const [hint] = capped ? [] : await inboundJobGroups(tx, [receipt.inbound_event_id]);
          return { receipt, capped, group: hint?.groupId ?? null };
        }),
      );
      if (!acceptedReceipt) {
        ignored += events.length;
        continue;
      }
      const { receipt, capped, group } = acceptedReceipt;
      if (capped) accepted.push({ ...receipt, usage_state: 'capped' });
      else {
        notifications.push({
          workspaceId: target.workspaceId,
          id: receipt.inbound_event_id,
          group,
        });
        accepted.push(receipt);
      }
    }
    committedWebhook(c);
    for (const { workspaceId, id, group } of notifications)
      await enqueueWebhook(deps, workspaceId, id, group);
    return c.json({ ok: true, accepted, ignored }, 202);
  });
  app.post('/webhooks/:kind/:connection', (c) => receive(c));
  app.post('/webhooks/:kind/:connection/:secret', (c) => receive(c));
  return app;
}

export { DISCOURSE_PM_DISCARDED } from '@ocmgr/engine';

/** No vendor network request holds a tenant transaction. Replays use current credentials. */
export function nativeInboundPrepare(db: TenantDb, env: NodeJS.ProcessEnv = {}): InboundPrepare {
  return async ({ row, connection, runId, pieceStore, calendlyAuthority, signal }) => {
    if (row.adapter.startsWith('commonroom-'))
      return compatInboundPrepare({ row, connection, runId });
    if (!row.verified || row.adapter !== 'connector')
      throw new Error('Not an authenticated native delivery');
    const connector = connectorForConnection(connection);
    if (
      !connector?.handleWebhook ||
      (!connector.verifyWebhook && !connector.name.startsWith('piece:'))
    )
      throw new Error('Unsupported native delivery');
    const rawBody = row.rawPayload?.toString('utf8') ?? JSON.stringify(row.payload);
    const discard = inboundDiscardReason(row, connection, pieceStore, calendlyAuthority);
    if (discard !== undefined) return { page: { fragments: [], activities: [] }, discard };
    const stored = await resolveConnectionCredentials(
      (fn) => db.tenant(row.workspaceId, fn),
      connection,
      connectorForConnection,
      signal === undefined ? {} : { signal },
    );
    const credentials = credentialsFor(connector, env, stored);
    // Queued receipts and operator replays can predate the intake check.
    if (
      stored.app_owner === 'instance' &&
      (connector.name === 'github' || connector.name === 'slack')
    ) {
      const tenantId = signedAppTenant(connector.name, JSON.parse(rawBody), connection.config);
      if (connector.name === 'github')
        githubAppCredentials(stored, connection.id, Number(tenantId));
      const claims = await db.tenant(row.workspaceId, (tx) =>
        instanceAppTenants(tx, connection.id),
      );
      if (!claims.some((claim) => claim.kind === connector.name && claim.tenantId === tenantId))
        throw new Error('The webhook installation is no longer connected.');
    }
    let configPatch: Record<string, unknown> | undefined;
    if (connector.name === 'github' && row.headers['x-github-event'] === 'installation') {
      const event = installation(JSON.parse(rawBody), connection.config.org);
      if (event.action === 'created') {
        await validateGitHubInstallation(
          githubAppCredentials(
            credentials,
            connection.id,
            typeof connection.config.installation_id === 'number'
              ? connection.config.installation_id
              : undefined,
          ),
          String(connection.config.org),
          event.installation.id,
        );
        configPatch = { installation_id: event.installation.id };
      }
    }
    const page = WebhookResult.parse(
      await connector.handleWebhook(
        {
          connectionId: connection.id,
          ingestRunId: runId,
          config: connector.configSchema.parse(storedConnectorSettings(connection.config)),
          credentials,
          // HubSpot hydrates current source facts, including when replaying an old receipt.
          now: () =>
            connector.name === 'piece:hubspot'
              ? new Date().toISOString()
              : row.observedAt.toISOString(),
          webhookVerified: true,
          processingNow: () => new Date().toISOString(),
          ...(pieceStore ? { pieceStore } : {}),
          deferRateLimits: true,
          requestCounter: connectionRequestCounter(db, row.workspaceId, connection.id),
          // Only piece connectors honour cancellation; a native connector keeps its
          // own request bounds, and merge preparation abandons late native results.
          ...(signal !== undefined && connector.name.startsWith('piece:') ? { signal } : {}),
        },
        {
          method: 'POST',
          url: connector.name.startsWith('piece:')
            ? new URL(
                `/webhooks/piece/${connection.id}/${encodeURIComponent(credentials.secret ?? '')}`,
                env.OCMGR_PUBLIC_URL ?? 'https://ocmgr.invalid',
              ).toString()
            : `https://ocmgr.invalid/webhooks/${connector.name}/${connection.id}${connector.name === 'gainsight-cc' && row.headers['x-ocmgr-provider-event'] ? `?event=${encodeURIComponent(row.headers['x-ocmgr-provider-event'])}` : ''}`,
          headers: row.headers,
          rawBody,
        },
      ),
    );
    return { page, ...(configPatch ? { configPatch } : {}) };
  };
}

/** Delivery headers are metadata, not authenticated source evidence.
 * The signed-body key also identifies the durable replay claim after receipt expiry.
 */
export function nativeReplayKey(
  kind: string,
  connectionId: string,
  raw: Uint8Array,
  providerEventId?: string,
): string {
  if (kind === 'github' || kind === 'discourse' || kind === 'vanilla')
    return createHash('sha256').update(connectionId).update('\0').update(raw).digest('hex');
  return providerEventId ?? createHash('sha256').update(raw).digest('hex');
}
