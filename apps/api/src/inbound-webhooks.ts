/** Authenticated generic intake; accepted bytes always outlive queue availability. */
import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { jsonPointer } from '@ocmgr/connector-catalogue';
import {
  constantTimeSecret,
  GenericConfig,
  genericDeliveryId,
  genericMapping,
  verifyGenericSignature,
} from '@ocmgr/connector-generic';
import {
  calendlyWebhookGrantMatches,
  calendlyWebhookSelectionMatches,
} from '@ocmgr/connector-oauth';
import { connectorForConnection } from '@ocmgr/connectors';
import { PieceCredentialError, URL_SECRET_MIN_LENGTH } from '@ocmgr/core';
import { readUsageLimit, schema } from '@ocmgr/db';
import {
  gatewayCalendlyClock,
  INBOUND_MAX_BYTES,
  inboundJobGroups,
  intakeRetry,
  readCredentials,
  readCredentialsForReceipt,
  recordInbound,
  recordShortUrlSecret,
  shortUrlSecretMessage,
  storedConnectorSettings,
} from '@ocmgr/engine';
import { verifyWebhookSignature } from '@ocmgr/pieces-host';
import { eq } from 'drizzle-orm';
import { type Context, Hono } from 'hono';
import { z } from 'zod';
import { readWebhookBody } from './body.js';
import { ApiError, badRequest, notFound } from './errors.js';
import type { ApiEnv } from './principal.js';
import { committedWebhook, trackWebhookWork, verifiedWebhook } from './rate-limit.js';
import type { ServerDeps } from './types.js';
import { waitlistAdmission, waitlistDelivery } from './waitlist.js';
import { withCachedWebhookConnection } from './webhook-connection-cache.js';
import { enqueueWebhook } from './webhook-enqueue.js';
/** Apply before logging or returning a URL, including unknown webhook paths. */
export function safeRequestPath(path: string): string {
  return path.replace(
    /^(\/webhooks\/(?:generic|piece|circle|discourse)\/[^/]+)\/.*$/,
    '$1/[redacted]',
  );
}
export function inboundWebhookRouter(deps: ServerDeps): Hono<ApiEnv> {
  const app = new Hono<ApiEnv>();
  const receive = async (c: Context<ApiEnv>, waitlist: boolean) => {
    const retry = intakeRetry();
    const piece = c.req.path.startsWith('/webhooks/piece/');
    const id = c.req.param('connection') ?? '';
    if (!z.uuid().safeParse(id).success) throw notFound('No such webhook.');
    // The whole body arrives, and a webhook database slot is held, before any
    // database work, so a slow or unauthenticated sender pins no connection.
    const raw = await readWebhookBody(
      c,
      Math.min(deps.maxBodyBytes ?? INBOUND_MAX_BYTES, waitlist ? 4096 : INBOUND_MAX_BYTES),
    );
    let shortSecretRecorded = false;
    return withCachedWebhookConnection(
      deps,
      `${piece ? 'piece' : 'generic'}:${id.toLowerCase()}`,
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
            const [row] = await tx
              .select()
              .from(schema.connections)
              .where(eq(schema.connections.id, id));
            if (
              row?.kind !== 'generic' ||
              (piece
                ? typeof row.config.connector !== 'string' ||
                  !row.config.connector.startsWith('piece:') ||
                  row.config.enabled === false ||
                  !connectorForConnection(row)?.handleWebhook
                : row.config.connector && row.config.connector !== 'generic')
            )
              throw notFound('No such webhook.');
            return {
              row,
              stored: await readCredentials(tx, row.id),
              config: GenericConfig.parse(piece ? {} : storedConnectorSettings(row.config)),
            };
          }),
        );
        return { target, loaded };
      },
      async ({ target, loaded }) => {
        let shortSecretMessage: string | undefined;
        const { receipt, challenge, capped, group } = await (async () => {
          const secret = loaded.stored.secret ?? '';
          const pathSecret = c.req.param('secret');
          const pathVerified = constantTimeSecret(pathSecret, secret);
          if ((piece || pathSecret !== undefined) && !pathVerified)
            throw notFound('No such webhook.');
          // A guessable URL secret is no secret: the secret URL is refused like a
          // wrong one when the stored secret is short, for a piece and
          // for every generic source — a signed one too, since a matching path secret
          // stands in for its signature; its signed deliveries to
          // `/webhooks/generic/<id>` still work. When the caller did send the
          // matching short secret, the connection says so, as a failed verify would.
          // The record is not awaited, so a right-but-short secret is answered as
          // fast as a wrong one and the timing says nothing; it changes no row once
          // recorded, so a flood writes once, and a failure to record is logged.
          if (pathVerified && secret.length < URL_SECRET_MIN_LENGTH) {
            const connector = connectorForConnection(loaded.row);
            const message = shortUrlSecretMessage(connector, loaded.row.config, secret);
            if (message !== null) {
              shortSecretMessage = message;
              throw notFound('No such webhook.');
            }
            // Every piece webhook requires a strong URL secret.
            if (piece) throw notFound('No such webhook.');
          }
          if (
            waitlist &&
            (loaded.config.trusted ||
              loaded.config.manual ||
              loaded.config.mapping !== 'generic-users-activities')
          )
            throw notFound('No such webhook.');
          const headers = Object.fromEntries(c.req.raw.headers.entries());
          /*
           * The HMAC is computed over the bytes that arrived, and those are the bytes
           * `recordInbound` stores.
           *
           * A UTF-8 text round trip would lose invalid bytes: a vendor signing raw
           * bytes could fail verification, and two byte strings decoding to the same
           * replacement characters could pass one signature. Verify the original
           * bytes so the copy in `inbound_events` is exactly what was checked.
           * `pathVerified` above covers the path secret, so only the signature
           * check is needed here.
           */
          if (
            !piece &&
            !pathVerified &&
            !verifyGenericSignature(raw, headers, secret, loaded.config)
          )
            throw notFound('No such webhook.');
          /*
           * A piece whose mapping subscribes a signed webhook (Typeform, Calendly) is
           * also held to the vendor's HMAC, with the connection's own signing key, before
           * anything is stored. The secret URL alone is visible to anyone who can read
           * the vendor's webhook settings; the signing key is not.
           */
          if (piece) {
            const connector = connectorForConnection(loaded.row);
            if (connector?.verifyWebhook) {
              // Verifiers take text; refuse a lossy decoding so a replacement character
              // cannot make two byte strings one signed delivery.
              if (!isUtf8(raw)) throw badRequest('Webhook JSON must be valid UTF-8.');
              try {
                await connector.verifyWebhook(
                  {
                    connectionId: id,
                    ingestRunId: 'pending',
                    config: loaded.row.config,
                    credentials: loaded.stored,
                    now: () => {
                      const now = (deps.now?.() ?? new Date()).getTime();
                      return new Date(
                        connector.name === 'piece:calendly'
                          ? gatewayCalendlyClock(headers, loaded.stored, id, now)
                          : now,
                      ).toISOString();
                    },
                  },
                  {
                    method: 'POST',
                    url: safeRequestPath(c.req.path),
                    headers,
                    rawBody: raw.toString('utf8'),
                  },
                );
              } catch (error) {
                if (error instanceof PieceCredentialError)
                  throw new ApiError('CONFIG', error.message);
                // Calendly signs OAuth subscriptions with the app key. Validate the
                // connection grant before using it, entirely inside the gateway:
                // neither the vault nor the piece runtime receives this key.
                let appSigned = false;
                if (
                  connector.name === 'piece:calendly' &&
                  loaded.stored.app_owner === 'instance' &&
                  !loaded.stored.apiKey
                ) {
                  try {
                    appSigned =
                      verifyWebhookSignature(
                        'calendly',
                        process.env.OCMGR_CALENDLY_APP_WEBHOOK_SIGNING_KEY?.trim() ?? '',
                        headers,
                        raw,
                        gatewayCalendlyClock(
                          headers,
                          loaded.stored,
                          id,
                          (deps.now?.() ?? new Date()).getTime(),
                        ),
                      ) &&
                      calendlyWebhookGrantMatches(
                        id,
                        loaded.row.config,
                        loaded.stored,
                        JSON.parse(raw.toString('utf8')),
                      );
                  } catch {
                    // A forged or stale grant cannot authorize the instance key.
                  }
                }
                if (!appSigned)
                  throw new ApiError(
                    'UNAUTHENTICATED',
                    'Invalid webhook signature, timestamp or source.',
                  );
              }
            }
          }
          let payload: unknown;
          try {
            payload = JSON.parse(raw.toString('utf8'));
          } catch {
            payload = undefined;
          }
          if (
            piece &&
            loaded.row.config.connector === 'piece:calendly' &&
            !calendlyWebhookSelectionMatches(loaded.row.config, payload)
          ) {
            throw new ApiError(
              'UNAUTHENTICATED',
              'Invalid webhook signature, timestamp or source.',
            );
          }
          verifiedWebhook(c);
          const signup = waitlist
            ? waitlistDelivery(
                isUtf8(raw) ? payload : undefined,
                deps.now?.() ?? new Date(),
                secret,
                deps.requestLog,
              )
            : undefined;
          const mapping = piece || waitlist ? undefined : genericMapping(loaded.config);
          const challenge =
            mapping?.challenge === undefined ? undefined : jsonPointer(payload, mapping.challenge);
          if (
            challenge !== undefined &&
            typeof challenge !== 'string' &&
            typeof challenge !== 'number'
          )
            throw badRequest('Invalid webhook challenge.');
          /*
           * The dedupe key comes from signed material only (ADR 0021).
           *
           * A mapping may name a `delivery_id_header`, and the generic verifier signs
           * the *body*. So a captured signed delivery replayed with a fresh header
           * value would earn a new `provider_event_id`, bypass the
           * `(connection, provider_event_id)` dedupe and be processed twice — a
           * duplicate transport row and a second observation timestamp for a fact
           * nobody re-asserted. Headers are only trusted here when the caller proved
           * it holds the URL secret, which authenticates the whole request rather
           * than a range of bytes within it; with an HMAC alone the header is
           * withheld and `genericDeliveryId` falls back to the hash of the body it
           * signed. A `dedupeKey` pointer into the payload is signed either way and is
           * unaffected.
           */
          let providerEventId: string;
          try {
            providerEventId =
              signup?.providerEventId ??
              (piece
                ? createHash('sha256').update(raw).digest('hex')
                : genericDeliveryId(loaded.config, payload, pathVerified ? headers : {}, raw));
          } catch {
            throw badRequest('Invalid delivery ID or mapping.');
          }
          const persistedHeaders = { ...headers };
          // Receipt provenance belongs to the verifier. A replay can distinguish
          // today's accepted booking from an older, app-wide signature alone.
          delete persistedHeaders['x-ocmgr-calendly-verified'];
          if (piece && loaded.row.config.connector === 'piece:calendly')
            persistedHeaders['x-ocmgr-calendly-verified'] = '1';
          if (!piece) delete persistedHeaders[loaded.config.signature.header.toLowerCase()];

          return retry(() =>
            deps.db.tenant(target.workspaceId, async (tx) => {
              const { connection: current, credentials } = await readCredentialsForReceipt(tx, id);
              if (
                !current ||
                JSON.stringify(current.config) !== JSON.stringify(loaded.row.config) ||
                // Signed pieces authenticate with a separate key, not just the URL
                // secret. Fence every credential used by the verifier before commit.
                (piece && JSON.stringify(credentials) !== JSON.stringify(loaded.stored)) ||
                !constantTimeSecret(credentials.secret, secret)
              )
                throw new ApiError('CONFLICT', 'The connection changed during delivery; retry.');
              const receipt = await recordInbound(tx, {
                connectionId: id,
                providerEventId,
                raw: signup?.raw ?? raw,
                ...(waitlist ? { adapter: 'waitlist' } : {}),
                headers: waitlist ? {} : persistedHeaders,
                verified: true,
                rememberDelivery: !piece && !pathVerified,
                ...(deps.now ? { now: deps.now() } : {}),
                ...(challenge === undefined ? {} : { status: 'ignored' as const }),
              });
              const capped =
                challenge === undefined &&
                (await readUsageLimit(tx, deps.billing ? 'polar' : 'off', deps.now?.()))?.state ===
                  'capped';
              const [hint] =
                challenge === undefined && !capped
                  ? await inboundJobGroups(tx, [receipt.inbound_event_id])
                  : [];
              return { receipt, challenge, capped, group: hint?.groupId ?? null };
            }),
          );
        })().catch((error: unknown) => {
          // Record only after the refused receipt transaction has ended. This stays
          // fire-and-forget, so the response never waits for the health write.
          if (shortSecretMessage !== undefined && !shortSecretRecorded) {
            // A cached verifier can fail again after its one fresh retry.
            shortSecretRecorded = true;
            const message = shortSecretMessage;
            const healthWrite = deps.db
              .tenant(target.workspaceId, (tx) =>
                recordShortUrlSecret(tx, id, message, deps.now?.() ?? new Date()),
              )
              .catch((err: unknown) =>
                deps.requestLog?.('inbound: could not record a refused short webhook secret', {
                  connection_id: id,
                  error_class: err instanceof Error ? err.name : typeof err,
                }),
              );
            trackWebhookWork(c, healthWrite);
          }
          throw error;
        });
        committedWebhook(c);
        if (challenge !== undefined) return c.text(String(challenge), 200);
        if (capped)
          return waitlist ? c.body(null, 202) : c.json({ ...receipt, usage_state: 'capped' }, 202);
        await enqueueWebhook(deps, target.workspaceId, receipt.inbound_event_id, group);
        return waitlist ? c.body(null, 202) : c.json(receipt, 202);
      },
    );
  };
  app.post('/webhooks/piece/:connection/:secret', (c) => receive(c, false));
  app.post('/webhooks/generic/:connection', (c) => receive(c, false));
  app.post('/webhooks/generic/:connection/:secret', (c) => receive(c, false));
  app.post('/webhooks/generic/:connection/:secret/waitlist', waitlistAdmission(), (c) =>
    receive(c, true),
  );
  return app;
}
