import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { GenericConfig, genericMapping } from '@ocmgr/connector-generic';
import {
  type Actor,
  authenticatesByUrlSecret,
  type Connector,
  PieceCredentialError,
  SHORT_URL_SECRET_MESSAGE,
  supportsWebhookSetup,
  urlSecretTooShort,
} from '@ocmgr/core';
import { schema, type TenantDb } from '@ocmgr/db';
import { readJsonBounded } from '@ocmgr/egress';
import { SIGNING_KEY_MIN_LENGTH } from '@ocmgr/pieces-host';
import { lockWorkspace } from '@ocmgr/vault';
import { eq, isNotNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { storedConnectorSettings } from './connector-config.js';
import {
  connectionCredentialReader,
  readCredentialsForUpdate,
  setCredentials,
} from './credentials.js';
import { auditDecision } from './decision-audit.js';
import { ConnectionNotFoundError, WebhookSetupBusyError } from './errors.js';
import { recordConnectionUnhealthy } from './events-hooks.js';
import { wakeFailedPiece } from './piece-store.js';
import { initialSetupCredentials } from './setup-credentials.js';

export const HOOKDECK_API = 'https://api.hookdeck.com/2026-09-01/';
export const GATEWAY_HEADER = 'x-ocmgr-gateway-token';
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const DELIVERY_TOKEN = /^[0-9a-f]{64}$/;
const ROTATION_PENDING_HINT =
  'Rotation is incomplete; the previous credential may still be accepted. Retry preparation to finish it.';
/**
 * How long a pending rotation may wait before it is reported as overdue: long
 * enough for the seventeen hours a delivery can spend in the gateway's ten doubling
 * retries from one minute, so a credential a queued delivery carries can still be
 * accepted. Passing it raises an alert and changes no trust; see
 * `trustedGatewayDelivery`.
 */
const ROTATION_OVERDUE_MS = 24 * 60 * 60 * 1000;
/**
 * The gateway's own state and delivery token share the source's credential
 * record but are not its credential: the source's key and account are what
 * they were, so the connection's last verification still stands, and so does
 * every sink's that writes through it.
 */
const GATEWAY_BOOKKEEPING = {
  preserveConnectionVerification: true,
  preserveSinkVerification: true,
} as const;
/**
 * Hookdeck's maximum delivery rate for one connection's destination. Above it
 * the gateway accepts and queues inbound requests rather than forwarding them, so
 * a provider's burst reaches this instance at a pace it can ingest. One
 * destination per connection keeps each delivery token separate, so the rate is
 * per connection, not per instance.
 */
export interface HookdeckDeliveryRate {
  rate: number;
  period: 'second' | 'minute' | 'hour';
}
const RATE = /^\s*([1-9]\d{0,5})\s*(?:\/\s*(second|minute|hour))?\s*$/;
/** Shared by runtime provisioning and doctor; the six-digit cap is OCMGR's bound. */
export const HookdeckDeliveryRateSetting = z.string().regex(RATE, {
  message: 'must be an integer from 1 to 999999, optionally /second, /minute or /hour',
});
export const HookdeckDeliveryRatesSetting = z.string().superRefine((value, ctx) => {
  const names = new Set<string>();
  for (const entry of value.split(',')) {
    const [name, rate, extra] = entry.split('=').map((part) => part.trim());
    if (
      !name ||
      !/^[a-z][a-z0-9:_-]*$/.test(name) ||
      names.has(name) ||
      extra !== undefined ||
      !HookdeckDeliveryRateSetting.safeParse(rate).success
    ) {
      ctx.addIssue({
        code: 'custom',
        message:
          'must be unique kind=rate pairs with rates from 1 to 999999; see deploy/.env.example',
      });
      return;
    }
    names.add(name);
  }
});
/**
 * A bare number is per second. No concurrent period: the rate is per connection and
 * becomes a delivery-group rate under ADR 0058, which Hookdeck allows per period only.
 */
export function parseHookdeckDeliveryRate(value: string): HookdeckDeliveryRate | undefined {
  if (!HookdeckDeliveryRateSetting.safeParse(value).success) return undefined;
  const match = RATE.exec(value);
  if (!match) return undefined;
  return {
    rate: Number(match[1]),
    period: (match[2] ?? 'second') as HookdeckDeliveryRate['period'],
  };
}
/**
 * Validate the entire operator configuration before selecting a kind override.
 * Unset or empty values impose no OCMGR limit. Never echo configuration values.
 */
export function hookdeckDeliveryRateFor(
  kind: string,
  rate: string | undefined,
  perKind: string | undefined,
): HookdeckDeliveryRate | undefined {
  if (rate && !HookdeckDeliveryRateSetting.safeParse(rate).success)
    throw new Error(
      'OCMGR_HOOKDECK_CONNECTION_RATE must be an integer from 1 to 999999, optionally /second, /minute or /hour.',
    );
  if (perKind && !HookdeckDeliveryRatesSetting.safeParse(perKind).success)
    throw new Error(
      'OCMGR_HOOKDECK_CONNECTION_RATES must be unique kind=rate pairs with rates from 1 to 999999; see deploy/.env.example.',
    );
  for (const entry of perKind?.split(',') ?? []) {
    const [name, override] = entry.split('=').map((part) => part.trim());
    if (name === kind && override) return parseHookdeckDeliveryRate(override);
  }
  return rate ? parseHookdeckDeliveryRate(rate) : undefined;
}
/**
 * ADR 0058: with `OCMGR_HOOKDECK_CELL_RATE` set, every route in the cell's gateway
 * project delivers through this one destination, so one rate protects the whole
 * cell. Routes keep their own source URL and delivery token.
 */
export const CELL_DESTINATION = 'ocmgr-cell';
/** Set by each route's transformation; the cell destination's delivery groups key on it. */
export const CONNECTION_HEADER = 'x-ocmgr-connection';
/** Hookdeck caps a destination's delivery group overrides. */
const MAX_GROUP_OVERRIDES = 100;
const MAX_GROUP_RATE = 100_000;
/** Additional provider limits when connection rates become delivery groups. */
export function hookdeckGroupRateProblem(rate?: string, perKind?: string) {
  if (perKind && !rate)
    return {
      key: 'OCMGR_HOOKDECK_CONNECTION_RATE',
      message:
        'is required by OCMGR_HOOKDECK_CONNECTION_RATES when OCMGR_HOOKDECK_CELL_RATE is set.',
    };
  const exceedsLimit = (value: string) =>
    (parseHookdeckDeliveryRate(value)?.rate ?? 0) > MAX_GROUP_RATE;
  const key =
    rate && exceedsLimit(rate)
      ? 'OCMGR_HOOKDECK_CONNECTION_RATE'
      : perKind?.split(',').some((pair) => exceedsLimit(pair.split('=')[1] ?? ''))
        ? 'OCMGR_HOOKDECK_CONNECTION_RATES'
        : undefined;
  return key
    ? { key, message: 'must use rates of at most 100000 when OCMGR_HOOKDECK_CELL_RATE is set.' }
    : undefined;
}
export interface HookdeckCellRate {
  rate: number;
  period: 'second' | 'minute' | 'hour' | 'concurrent';
}
const CELL_RATE = /^\s*([1-9]\d{0,5})\s*(?:\/\s*(second|minute|hour|concurrent))?\s*$/;
export const HookdeckCellRateSetting = z.string().regex(CELL_RATE, {
  message: 'must be an integer from 1 to 999999, optionally /second, /minute, /hour or /concurrent',
});
export interface HookdeckCellPacing {
  cell: HookdeckCellRate;
  /** Each connection's delivery group rate: `OCMGR_HOOKDECK_CONNECTION_RATE`. */
  group?: HookdeckDeliveryRate;
  /** This connection's rate, when its kind has an override. */
  own?: HookdeckDeliveryRate;
}
/** Validates all three settings together, before any secret or remote write. */
export function hookdeckCellPacing(
  kind: string,
  cellRate: string | undefined,
  rate: string | undefined,
  perKind: string | undefined,
): HookdeckCellPacing | undefined {
  if (!cellRate) return undefined;
  const match = HookdeckCellRateSetting.safeParse(cellRate).success
    ? CELL_RATE.exec(cellRate)
    : null;
  if (!match)
    throw new Error(
      'OCMGR_HOOKDECK_CELL_RATE must be an integer from 1 to 999999, optionally /second, /minute, /hour or /concurrent.',
    );
  const own = hookdeckDeliveryRateFor(kind, rate, perKind);
  const problem = hookdeckGroupRateProblem(rate, perKind);
  if (problem) throw new Error(`${problem.key} ${problem.message}`);
  const group = rate ? parseHookdeckDeliveryRate(rate) : undefined;
  return {
    cell: {
      rate: Number(match[1]),
      period: (match[2] ?? 'second') as HookdeckCellRate['period'],
    },
    ...(group ? { group } : {}),
    ...(own ? { own } : {}),
  };
}
const GroupOverride = z.strictObject({
  rate: z.int().min(1).max(MAX_GROUP_RATE),
  rate_period: z.enum(['second', 'minute', 'hour']),
});
/**
 * The cell destination's policy after this connection's Prepare: the cell rate, the
 * default group rate, and every other connection's override kept as it was. Only a
 * connection whose kind rate differs from the default has an override. An
 * unreadable override aborts the update so other routes retain their limits.
 */
export function cellDeliveryPolicy(
  existing: unknown,
  pacing: HookdeckCellPacing,
  connectionId: string,
) {
  const prior = z
    .object({
      groups: z.object({ overrides: z.record(z.string(), GroupOverride).nullish() }).nullish(),
    })
    .nullish()
    .safeParse(existing);
  if (!prior.success)
    throw new GatewayError(
      'The shared gateway delivery policy could not be read. Review it before updating connection rates.',
    );
  const overrides = { ...prior.data?.groups?.overrides };
  delete overrides[connectionId];
  const { cell, group, own } = pacing;
  if (group && own && (own.rate !== group.rate || own.period !== group.period))
    overrides[connectionId] = { rate: own.rate, rate_period: own.period };
  if (Object.keys(overrides).length > MAX_GROUP_OVERRIDES)
    throw new GatewayError(
      `The cell gateway destination already has ${MAX_GROUP_OVERRIDES} per-connection rate overrides. Use fewer per-kind rates in OCMGR_HOOKDECK_CONNECTION_RATES.`,
    );
  return {
    rate: cell.rate,
    period: cell.period,
    groups: group
      ? {
          key: `headers.${CONNECTION_HEADER}`,
          rate: group.rate,
          rate_period: group.period,
          ...(Object.keys(overrides).length ? { overrides } : {}),
        }
      : null,
  };
}
/** Only a root receiver with the configured origin can serve all routes in this cell. */
function checkedCellDestination(value: unknown, origin: string, id?: string) {
  const parsed = z
    .object({
      id: id === undefined ? z.string().min(1) : z.literal(id),
      name: z.literal(CELL_DESTINATION),
      type: z.literal('HTTP'),
      disabled_at: z.null().optional(),
      config: z.looseObject({
        url: z.union([z.literal(origin), z.literal(`${origin}/`)]),
        http_method: z.literal('POST'),
        path_forwarding_disabled: z.literal(false),
        // Hookdeck may add its standard signature to an otherwise unauthenticated receiver.
        auth_type: z.literal('HOOKDECK_SIGNATURE').nullish(),
        delivery_policy: z.unknown().optional(),
      }),
    })
    .safeParse(value);
  if (!parsed.success)
    throw new GatewayRouteChangedError(
      'The shared gateway destination is disabled or does not match this cell. Check the project and receiver settings before retrying.',
    );
  return parsed.data;
}
/**
 * The destination belongs to the whole Hookdeck project, not one workspace.
 * Serialize its read/replace across processes with one database-wide mutex.
 * Only the bounded destination reads and write hold a transaction; no tenant rows or vault
 * locks are held. A competing Prepare fails promptly and can be retried.
 * Hookdeck's destination API has no documented conditional update operation.
 */
export async function prepareCellDestination(
  db: TenantDb,
  workspaceId: string,
  api: ReturnType<typeof hookdeckClient>,
  url: string,
  pacing: HookdeckCellPacing,
  connectionId: string,
): Promise<Record<string, unknown>> {
  return db.tenant(workspaceId, async (tx) => {
    const { rows } = await tx.execute<{ acquired: boolean }>(
      sql`select pg_catalog.pg_try_advisory_xact_lock(20261211, 58) as acquired`,
    );
    if (rows[0]?.acquired !== true)
      throw new GatewayError('Cell gateway setup is already running. Retry preparation shortly.');
    const { models } = z
      .object({ models: z.array(z.object({ id: z.string().min(1), name: z.string() })) })
      .parse(await api(`destinations?name=${CELL_DESTINATION}`));
    const existing = models.find((model) => model.name === CELL_DESTINATION);
    // List results can omit config. Read the full policy from the destination
    // itself before merging this connection's override.
    const cell =
      existing &&
      checkedCellDestination(
        await api(`destinations/${encodeURIComponent(existing.id)}`),
        url,
        existing.id,
      );
    const policy = cellDeliveryPolicy(cell?.config.delivery_policy, pacing, connectionId);
    // Create by name or update the verified ID. A lookup miss must never repoint
    // another cell's destination through a name-based upsert.
    const written = await api(
      cell ? `destinations/${encodeURIComponent(cell.id)}` : 'destinations',
      {
        name: CELL_DESTINATION,
        type: 'HTTP',
        config: {
          auth_type: null,
          ...cell?.config,
          url,
          path_forwarding_disabled: false,
          http_method: 'POST',
          delivery_policy: policy,
        },
      },
      cell ? 'PUT' : 'POST',
    );
    const confirmed = checkedCellDestination(written, url, cell?.id);
    const applied = z
      .object({
        rate: z.number(),
        period: z.string(),
        groups: z
          .object({
            key: z.string(),
            rate: z.number(),
            rate_period: z.string(),
            overrides: z.record(z.string(), GroupOverride).nullish(),
          })
          .nullish(),
      })
      .safeParse(confirmed.config.delivery_policy);
    if (
      !applied.success ||
      applied.data.rate !== policy.rate ||
      applied.data.period !== policy.period ||
      applied.data.groups?.key !== policy.groups?.key ||
      applied.data.groups?.rate !== policy.groups?.rate ||
      applied.data.groups?.rate_period !== policy.groups?.rate_period ||
      !isDeepStrictEqual(applied.data.groups?.overrides ?? {}, policy.groups?.overrides ?? {})
    )
      throw new GatewayError(
        'The gateway did not confirm the requested cell delivery rates. Check the destination before retrying.',
      );
    return written;
  });
}
/**
 * Each route's transformation: the delivery token and connection header, and the
 * receiver path, from its own environment. Touch only headers and path; do not
 * access the body or change its encoding headers. Original wire-byte preservation
 * also depends on Hookdeck's runtime and needs end-to-end verification. A caller's
 * own copy of either header is replaced.
 */
export const CELL_TRANSFORMATION = `addHandler('transform', (request, context) => {
  request.headers = request.headers || {};
  request.headers['${GATEWAY_HEADER}'] = process.env.TOKEN;
  request.headers['${CONNECTION_HEADER}'] = process.env.CONNECTION;
  request.path = process.env.RECEIVER_PATH + (process.env.FORWARD_PATH === '1' ? request.path || '' : '');
  return request;
});
`;
export const ConnectionWebhookInput = z.strictObject({
  id: z.uuid(),
  dryRun: z.boolean().default(false),
  rotateDeliveryToken: z.boolean().default(false),
  finishPendingRotationOnly: z.boolean().optional(),
});
export const ConnectionWebhookOutput = z.strictObject({
  url: z.httpUrl().nullable(),
  transport: z.enum(['direct', 'hookdeck']),
  status: z.enum(['ready', 'unavailable', 'unsupported', 'preview']),
  hint: z.string(),
  urlContainsSecret: z.boolean().optional(),
  deliveryTokenRotation: z.enum(['pending', 'complete']).optional(),
});
type Result = z.infer<typeof ConnectionWebhookOutput>;
const State = z.object({
  url: z.httpUrl().optional(),
  connectionId: z.string().optional(),
  sourceId: z.string().optional(),
  destinationId: z.string().optional(),
  sourceType: z.string().optional(),
  receiverConnectionId: z.string().optional(),
  receiverKind: z.string().optional(),
  sourceAuthDigest: z.string().optional(),
  urlSecretDigest: z.string().optional(),
  /** ADR 0058: the route delivers through the cell destination and this transformation. */
  mode: z.literal('cell').optional(),
  transformationId: z.string().optional(),
  preparingMode: z.enum(['dedicated', 'cell']).optional(),
  pendingDeliveryToken: z
    .object({
      token: z.string().regex(DELIVERY_TOKEN),
      binding: z.string(),
      pendingSince: z.iso.datetime().optional(),
      overdueAlertedAt: z.iso.datetime().optional(),
      teamId: z.string().optional(),
    })
    .optional(),
  lease: z.string().optional(),
  leaseUntil: z.number().optional(),
});
function state(credentials: Record<string, string>): z.infer<typeof State> {
  if (!credentials.hookdeckState) return {};
  try {
    return State.parse(JSON.parse(credentials.hookdeckState));
  } catch {
    throw new Error('Stored webhook gateway configuration is invalid.');
  }
}
/** A saved address belongs to the configuration that published it. Older
 * routes without receiver metadata may include a secret (notably Circle). */
function savedAddress(saved: z.infer<typeof State>) {
  if (!saved.url) return undefined;
  return {
    url: saved.url,
    transport: 'hookdeck' as const,
    urlContainsSecret:
      !saved.receiverKind ||
      saved.receiverKind === 'circle' ||
      saved.receiverKind.startsWith('piece:') ||
      saved.urlSecretDigest !== undefined,
  };
}
/** Bind a staged key to exactly one established receiver/route and active key. */
function rotationBinding(saved: z.infer<typeof State>, active: string): string {
  return hash(
    JSON.stringify([
      saved.receiverConnectionId,
      saved.receiverKind,
      saved.connectionId,
      saved.sourceId,
      saved.destinationId,
      saved.sourceType,
      saved.sourceAuthDigest,
      saved.urlSecretDigest,
      // Appended only when present, so a binding staged before cell pacing still matches.
      ...(saved.transformationId ? [saved.mode, saved.transformationId] : []),
      hash(active),
    ]),
  );
}
/**
 * A rotation that has not finished, for connection health. No secret and no
 * provider call. An in-flight attempt under a live lease is not yet news, unless
 * it is already overdue. Unreadable state reads as none: health must not fail on it.
 */
export function gatewayRotationStatus(
  credentials: Record<string, string>,
  now: Date,
): { since?: string; overdue: boolean } | undefined {
  let saved: z.infer<typeof State>;
  try {
    saved = state(credentials);
  } catch {
    return undefined;
  }
  const pending = saved.pendingDeliveryToken;
  if (!pending) return undefined;
  const since = pending.pendingSince;
  const overdue = !since || now.getTime() - Date.parse(since) > ROTATION_OVERDUE_MS;
  if (!overdue && (saved.leaseUntil ?? 0) > now.getTime()) return undefined;
  return { ...(since ? { since } : {}), overdue };
}
/**
 * The token is unique to one connection and encrypted by the existing vault.
 *
 * A pending rotation stays accepted past `ROTATION_OVERDUE_MS`, deliberately, and
 * the alert is `gatewayRotationStatus`. Only the gateway knows which key its
 * destination holds, and intake cannot ask it. Dropping the one it holds would turn
 * every queued Slack or Calendly delivery into a 401, which the retry rule does not
 * retry, so those deliveries would be lost. Keeping both risks less: this check only
 * relaxes the provider's timestamp, its signature is still required, so a leaked key
 * can replay only bodies the provider really signed, which event dedupe absorbs.
 */
export function trustedGatewayDelivery(
  headers: Record<string, string>,
  credentials: Record<string, string>,
  connectionId?: string,
): boolean {
  const supplied = headers[GATEWAY_HEADER],
    expected = credentials.hookdeckDeliveryToken;
  if (!supplied || !expected) return false;
  const matches = (token: string) =>
    timingSafeEqual(Buffer.from(hash(supplied)), Buffer.from(hash(token)));
  if (matches(expected)) return true;
  // A remote update can succeed before its acknowledgement is lost. Keep one
  // encrypted candidate usable until retry confirms promotion; never add a third key.
  try {
    const saved = state(credentials),
      pending = saved.pendingDeliveryToken;
    return Boolean(
      connectionId &&
        saved.receiverConnectionId === connectionId &&
        saved.connectionId &&
        saved.sourceId &&
        saved.destinationId &&
        pending &&
        pending.binding === rotationBinding(saved, expected) &&
        matches(pending.token),
    );
  } catch {
    return false;
  }
}
export function gatewaySlackClock(
  headers: Record<string, string>,
  credentials: Record<string, string>,
  signingSecret: string,
  now: number,
  connectionId?: string,
): number {
  // Intake must not fail closed on stored setup state. `state()` throws on an
  // unreadable value, and every Slack delivery — direct ones included — runs
  // through here inside a catch that answers UNAUTHENTICATED, so one damaged
  // credential would silently stop the whole connection's webhook intake.
  // Unreadable state means "no gateway", which is the direct-delivery clock.
  // `prepareConnectionWebhook` still throws, because an admin should see it.
  let saved: z.infer<typeof State>;
  try {
    saved = state(credentials);
  } catch {
    return now;
  }
  if (
    !trustedGatewayDelivery(headers, credentials, connectionId) ||
    saved.sourceType !== 'SLACK' ||
    saved.sourceAuthDigest !== hash(signingSecret)
  )
    return now;
  const seconds = headers['x-slack-request-timestamp'];
  if (!seconds || !/^\d{1,12}$/.test(seconds)) return now;
  // Hookdeck verified freshness at intake. Still verify Slack's original HMAC
  // over these exact bytes; only its wall-clock age check changes for queued delivery.
  return Number(seconds) * 1000;
}

/** Calendly validates freshness at gateway intake; retain its original HMAC on retry. */
export function gatewayCalendlyClock(
  headers: Record<string, string>,
  credentials: Record<string, string>,
  connectionId: string,
  now: number,
): number {
  let saved: z.infer<typeof State>;
  try {
    saved = state(credentials);
  } catch {
    return now;
  }
  const signingKey = credentials.webhookSigningKey ?? '';
  if (
    !trustedGatewayDelivery(headers, credentials, connectionId) ||
    saved.sourceType !== 'CALENDLY' ||
    saved.receiverConnectionId !== connectionId ||
    saved.receiverKind !== 'piece:calendly' ||
    signingKey.length < SIGNING_KEY_MIN_LENGTH ||
    saved.sourceAuthDigest !== hash(signingKey) ||
    saved.urlSecretDigest !== hash(credentials.secret ?? '')
  )
    return now;
  const value = headers['calendly-webhook-signature'];
  if (!value || value.length > 1024) return now;
  const part = value.split(',').find((entry) => entry.slice(0, entry.indexOf('=')).trim() === 't');
  const seconds = part?.slice(part.indexOf('=') + 1).trim();
  return seconds && /^\d{1,12}$/.test(seconds) ? Number(seconds) * 1000 : now;
}

function gatewaySourceType(kind: string) {
  return (
    (
      {
        slack: 'SLACK',
        github: 'GITHUB',
        'piece:calendly': 'CALENDLY',
        'piece:typeform': 'TYPEFORM',
      } as Record<string, string>
    )[kind] ?? 'WEBHOOK'
  );
}
function gatewaySourceSecret(kind: string, urlSecret: string, credentials: Record<string, string>) {
  return ['piece:calendly', 'piece:typeform'].includes(kind)
    ? (credentials.webhookSigningKey ?? '')
    : urlSecret;
}

/** Pollers consume prepared state, never provision gateways or replace published URLs on an outage. */
export function preparedPieceWebhookUrl(
  kind: string,
  connectionId: string,
  credentials: Record<string, string>,
  publicUrl?: string,
): string | undefined {
  const secret = credentials.secret;
  const repair = () =>
    new PieceCredentialError(
      'Stored webhook gateway setup is invalid or its secrets changed. Use Prepare webhook before enabling collection again.',
    );
  let saved: z.infer<typeof State>;
  try {
    saved = state(credentials);
  } catch {
    throw new PieceCredentialError(
      'Stored webhook gateway configuration is unreadable. Ask the operator to repair it before enabling collection; existing subscriptions have not been changed.',
    );
  }
  if (saved.url) {
    const published = new URL(saved.url);
    if (
      !secret ||
      secret.length < 32 ||
      published.protocol !== 'https:' ||
      published.username ||
      published.password ||
      published.search ||
      published.hash ||
      !published.pathname.endsWith(`/${encodeURIComponent(secret)}`) ||
      !saved.connectionId ||
      !saved.sourceId ||
      !saved.destinationId ||
      saved.sourceType !== gatewaySourceType(kind) ||
      saved.receiverConnectionId !== connectionId ||
      saved.receiverKind !== kind ||
      saved.urlSecretDigest !== hash(secret) ||
      saved.sourceAuthDigest !== hash(gatewaySourceSecret(kind, secret, credentials))
    )
      throw repair();
    return published.href;
  }
  if (saved.connectionId || saved.sourceId || saved.destinationId || saved.sourceType)
    throw repair();
  return publicUrl && secret
    ? new URL(`/webhooks/piece/${connectionId}/${encodeURIComponent(secret)}`, publicUrl).href
    : undefined;
}
class GatewayError extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}
/** The route answered, and is not the one this connection prepared. */
class GatewayRouteChangedError extends GatewayError {}
/** A resource the route uses is gone, or this key cannot see it. */
class GatewayResourceMissingError extends GatewayRouteChangedError {}
export function hookdeckClient(apiKey: string, request: typeof fetch = fetch) {
  return async (
    path: string,
    body?: Record<string, unknown>,
    method = body ? 'PUT' : 'GET',
  ): Promise<Record<string, unknown>> => {
    let response: Response;
    const signal = AbortSignal.timeout(10000);
    try {
      response = await request(new URL(path, HOOKDECK_API), {
        method,
        redirect: 'error',
        signal,
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw new GatewayError('Webhook gateway could not be reached. Retry setup.');
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      if (response.status === 404 || response.status === 410)
        throw new GatewayResourceMissingError(
          'The webhook gateway no longer has this source’s route, or the API key belongs to another project. Ask the operator to check the key. If the route was deleted, the operator can clear its saved gateway state, and Prepare then builds a new route and URL to register with the provider.',
        );
      throw new GatewayError(
        response.status === 401 || response.status === 403
          ? 'The hosted webhook gateway API key is invalid or lacks permission. Ask the operator to check it.'
          : response.status === 429
            ? 'Webhook gateway rate limit reached. Retry setup shortly.'
            : 'Webhook gateway provisioning failed. Ask the operator to check its configuration.',
      );
    }
    try {
      return z
        .record(z.string(), z.unknown())
        .parse(
          await readJsonBounded(response, { maxBytes: 2 * 1024 * 1024, timeoutMs: 10000, signal }),
        );
    } catch {
      throw new GatewayError('Webhook gateway returned an invalid response.');
    }
  };
}
const Source = z.object({
  type: z.string(),
  authenticated: z.boolean(),
  id: z.string().min(1),
  url: z.httpUrl(),
  disabled_at: z.string().nullable().optional(),
});
const Resource = z.object({ id: z.string().min(1) });
/**
 * A 404 alone cannot tell a deleted route from a management key of another project,
 * and re-provisioning under the wrong one would replace the URL a customer was
 * given. The project recorded when the candidate was staged tells them apart, unless
 * this key's project is empty, which a project with a deleted route may also be.
 */
async function sameGatewayProject(
  api: ReturnType<typeof hookdeckClient>,
  teamId: string | undefined,
): Promise<boolean> {
  if (!teamId) return true;
  try {
    return z
      .object({ models: z.array(z.object({ team_id: z.string() })) })
      .parse(await api('sources?limit=1'))
      .models.every((source) => source.team_id === teamId);
  } catch {
    return false;
  }
}
const Connection = z.object({
  id: z.string().min(1),
  team_id: z.string().optional(),
  source: Source,
  destination: Resource,
  disabled_at: z.string().nullable().optional(),
  paused_at: z.string().nullable().optional(),
});
/**
 * The prepared destination, read with `include=config.auth`. The public schema
 * lists `api_key` in a destination response, yet only that parameter asks for
 * auth at all, so a response may carry the key, a redacted value or no auth.
 * Nothing here relies on seeing it; `key` and `to` are checked when present.
 */
function preparedDestination(
  response: Record<string, unknown>,
  expected: { id: string; url: string; forwardSecretPath: boolean },
) {
  const parsed = z
    .object({
      id: z.literal(expected.id),
      type: z.literal('HTTP'),
      disabled_at: z.string().nullable().optional(),
      config: z.looseObject({
        url: z.literal(expected.url),
        http_method: z.literal('POST'),
        path_forwarding_disabled: z.literal(!expected.forwardSecretPath),
        auth_type: z.literal('API_KEY'),
        auth: z
          .object({
            key: z.literal(GATEWAY_HEADER).optional(),
            to: z.literal('header').optional(),
            api_key: z.string().optional(),
          })
          .nullable()
          .optional(),
      }),
    })
    .safeParse(response);
  if (!parsed.success || parsed.data.disabled_at)
    throw new GatewayRouteChangedError(
      'The prepared gateway destination changed or is disabled. Refresh the webhook URL, or restore it at the gateway, before rotating.',
    );
  const { auth, ...config } = parsed.data.config;
  return { auth, config };
}
function cellRulesMatch(connection: unknown, transformationId: string, secretSuffix?: string) {
  const transform = z.object({
    type: z.literal('transform'),
    transformation_id: z.literal(transformationId),
  });
  const retry = z.object({ type: z.literal('retry') });
  const rules =
    secretSuffix === undefined
      ? z.tuple([transform, retry])
      : z.tuple([
          z.object({ type: z.literal('filter'), path: z.object({ $eq: z.literal(secretSuffix) }) }),
          transform,
          retry,
        ]);
  return z.object({ rules }).safeParse(connection).success;
}
function hasRule(connection: unknown, rule: z.ZodType): boolean {
  const rules = z.object({ rules: z.array(z.unknown()) }).safeParse(connection);
  return rules.success && rules.data.rules.some((entry) => rule.safeParse(entry).success);
}
/**
 * A route's transformation, as written or read back. Its environment holds the
 * delivery token, so a response may leave it out; routing values are checked
 * when present, and a complete token is returned for the caller to compare.
 */
function preparedTransformation(
  response: Record<string, unknown>,
  expected: {
    id?: string;
    name: string;
    connection: string;
    receiverPath: string;
    forward: string;
  },
): { id: string; token?: string } {
  const parsed = z
    .object({
      id: expected.id ? z.literal(expected.id) : z.string().min(1),
      name: z.literal(expected.name),
      code: z.string().trim().pipe(z.literal(CELL_TRANSFORMATION.trim())),
      env: z
        .looseObject({
          TOKEN: z.string().optional(),
          CONNECTION: z.literal(expected.connection),
          RECEIVER_PATH: z.literal(expected.receiverPath),
          FORWARD_PATH: z.literal(expected.forward),
        })
        .nullish(),
    })
    .safeParse(response);
  if (!parsed.success)
    throw new GatewayRouteChangedError(
      'The prepared gateway transformation changed. Refresh the webhook URL, or restore it at the gateway, before rotating.',
    );
  const token = parsed.data.env?.TOKEN;
  return { id: parsed.data.id, ...(token && DELIVERY_TOKEN.test(token) ? { token } : {}) };
}
export interface WebhookOptions {
  publicUrl: string;
  apiKey?: string;
  dryRun?: boolean;
  rotateDeliveryToken?: boolean;
  /** Who a rotation's audit rows name. */
  actor?: Actor;
  /**
   * Finish a pending rotation and never start one. A person or the sweep may
   * already have finished it since the caller last read the connection.
   */
  finishPendingRotationOnly?: boolean;
  /** `OCMGR_HOOKDECK_CONNECTION_RATE`: the default maximum delivery rate applied on preparation. */
  deliveryRate?: string;
  /** `OCMGR_HOOKDECK_CONNECTION_RATES`: per-kind rates that override `deliveryRate`. */
  deliveryRates?: string;
  /** `OCMGR_HOOKDECK_CELL_RATE`: deliver every route through the cell destination (ADR 0058). */
  cellRate?: string;
  fetch?: typeof fetch;
  connectorFor(row: { kind: string; config: Record<string, unknown> }): Connector | undefined;
  credentialsFor(connector: Connector, stored: Record<string, string>): Record<string, string>;
}
/** Explicit admin operation. Only the shared destination update holds a database mutex. */
export async function prepareConnectionWebhook(
  db: TenantDb,
  workspaceId: string,
  id: string,
  options: WebhookOptions,
): Promise<Result> {
  const explicitRotation =
    options.rotateDeliveryToken === true || options.finishPendingRotationOnly === true;
  const loaded = await db.tenant(workspaceId, async (tx) => {
    let stored = await readCredentialsForUpdate(tx, id);
    const [row] = await tx.select().from(schema.connections).where(eq(schema.connections.id, id));
    if (!row) throw new ConnectionNotFoundError(id);
    const connector = options.connectorFor(row);
    let deliveryPolicy: HookdeckDeliveryRate | undefined;
    let cellPacing: HookdeckCellPacing | undefined;
    let rateError: string | undefined;
    if (options.apiKey) {
      try {
        deliveryPolicy = hookdeckDeliveryRateFor(
          connector?.name ?? row.kind,
          options.deliveryRate,
          options.deliveryRates,
        );
        cellPacing = hookdeckCellPacing(
          connector?.name ?? row.kind,
          options.cellRate,
          options.deliveryRate,
          options.deliveryRates,
        );
      } catch (error) {
        rateError = (error as Error).message;
      }
    }
    const effective = connector ? options.credentialsFor(connector, stored) : stored;
    const missing =
      connector &&
      supportsWebhookSetup(connector) &&
      ['piece:calendly', 'piece:typeform', 'piece:hubspot', 'circle', 'discourse'].includes(
        connector.name,
      )
        ? (['circle', 'piece:hubspot', 'discourse'].includes(connector.name)
            ? [connector.webhookUrlSecretKey ?? 'secret']
            : ['secret', 'webhookSigningKey']
          ).filter((key) => effective[key] === undefined)
        : [];
    const saved = state(stored);
    const cellMode =
      explicitRotation || saved.pendingDeliveryToken
        ? saved.mode === 'cell'
        : cellPacing !== undefined;
    // A lost response may have created a live remote connection without saving
    // its URL. Retry in the original mode to avoid adding a second delivery path.
    const priorMode =
      saved.mode ??
      saved.preparingMode ??
      (saved.url || saved.connectionId || saved.sourceId || stored.hookdeckDeliveryToken
        ? 'dedicated'
        : undefined);
    const modeError =
      cellMode && priorMode === 'dedicated'
        ? 'Moving an existing gateway route to cell pacing is not supported safely. Keep its current URL and token; disable OCMGR_HOOKDECK_CELL_RATE to prepare this route. New routes can use cell pacing.'
        : !cellMode && priorMode === 'cell'
          ? 'This route uses the shared gateway destination. Set OCMGR_HOOKDECK_CELL_RATE before preparing it again.'
          : undefined;
    // Legacy sources predate creation-time secrets. The explicit admin setup
    // action may fill only missing OCMGR-owned values, under the vault lock.
    // Never copy provider/environment credentials into the vault or rotate an
    // existing URL/signing key, including an invalid one requiring repair.
    if (
      connector &&
      missing.length &&
      !options.dryRun &&
      !explicitRotation &&
      !rateError &&
      !modeError
    ) {
      const generated = initialSetupCredentials(connector.name, effective);
      stored = {
        ...stored,
        ...Object.fromEntries(Object.entries(generated).filter(([key]) => missing.includes(key))),
      };
      await setCredentials(tx, id, stored, GATEWAY_BOOKKEEPING);
      if (connector.name.startsWith('piece:')) await wakeFailedPiece(tx, id);
    }
    return {
      row,
      stored,
      saved,
      cellMode,
      modeError,
      needsSecrets: missing.length > 0,
      deliveryPolicy,
      cellPacing,
      rateError,
    };
  });
  id = loaded.row.id;
  workspaceId = loaded.row.workspaceId;
  const connector = options.connectorFor(loaded.row);
  const kind = connector?.name;
  const savedUrl = savedAddress(loaded.saved);
  const rotationPending = (result: Result): Result =>
    loaded.saved.pendingDeliveryToken
      ? {
          ...result,
          deliveryTokenRotation: 'pending',
          hint: `${result.hint} ${ROTATION_PENDING_HINT}${
            gatewayRotationStatus(loaded.stored, new Date())?.overdue
              ? ' It has been pending for over 24 hours; both credentials stay accepted until it finishes.'
              : ''
          }`,
        }
      : result;
  if (options.finishPendingRotationOnly && !loaded.saved.pendingDeliveryToken)
    return {
      ...(savedUrl ?? { url: null, transport: 'direct' }),
      status: 'unavailable',
      hint: 'No gateway credential rotation is pending.',
    };
  if (!connector || !kind || !supportsWebhookSetup(connector))
    return rotationPending({
      url: null,
      transport: 'direct',
      status: 'unsupported',
      hint: 'This source does not have a supported webhook setup endpoint.',
    });
  const setupError = loaded.rateError ?? (options.apiKey ? loaded.modeError : undefined);
  if (setupError)
    return rotationPending({
      ...(savedUrl ?? { url: null, transport: 'direct' }),
      status: 'unavailable',
      hint: setupError,
    });
  if (options.dryRun && loaded.needsSecrets && !explicitRotation)
    return {
      url: null,
      transport: 'direct',
      status: 'preview',
      hint: 'Would generate missing webhook secrets in the vault and prepare this source’s URL. No remote or database writes performed.',
    };
  const credentials = options.credentialsFor(connector, loaded.stored);
  const isPiece = kind.startsWith('piece:');
  const genericConfig =
    kind === 'generic'
      ? GenericConfig.parse(storedConnectorSettings(loaded.row.config))
      : undefined;
  const secretPath =
    isPiece ||
    kind === 'circle' ||
    connector.webhookUrlSecretKey !== undefined ||
    genericConfig?.signature.algorithm === 'none';
  const webhookSecretKey = connector.webhookSecretKey ?? 'secret';
  const webhookSecret = credentials[webhookSecretKey];
  const urlSecretKey = connector.webhookUrlSecretKey ?? webhookSecretKey;
  const urlSecret = credentials[urlSecretKey];
  const url = new URL(
    `/webhooks/${isPiece ? 'piece' : kind}/${id}${secretPath ? `/${encodeURIComponent(urlSecret ?? '')}` : ''}`,
    options.publicUrl,
  );
  const direct = url.href;
  const previousOrDirect = savedUrl ?? {
    url: direct,
    transport: 'direct' as const,
    urlContainsSecret: secretPath,
  };
  const unavailable = (hint: string): Result => ({
    ...previousOrDirect,
    status: 'unavailable',
    hint,
  });
  const fallback = (hint: string): Result => rotationPending(unavailable(hint));
  const directOnly = (hint: string): Result =>
    loaded.saved.url
      ? fallback(hint)
      : { url: direct, transport: 'direct', status: 'ready', hint, urlContainsSecret: secretPath };
  if (!webhookSecret)
    return rotationPending({
      url: null,
      transport: 'direct',
      status: 'unavailable',
      hint: `Store its webhook secret as credentials.${webhookSecretKey} (update_connection; CLI: \`ocmgr connection update ${id} --secret-file <credentials.json>\`) before preparing its URL.`,
    });
  if (secretPath && !urlSecret)
    return rotationPending({
      url: null,
      transport: 'direct',
      status: 'unavailable',
      hint: `Store its URL secret as credentials.${urlSecretKey} (update_connection; CLI: \`ocmgr connection update ${id} --secret-file <credentials.json>\`) before preparing its URL.`,
    });
  // A URL carrying a secret the gateway refuses is a URL that 404s.
  if (
    secretPath &&
    authenticatesByUrlSecret(connector, loaded.row.config) &&
    urlSecretTooShort(urlSecret)
  )
    return rotationPending({
      url: null,
      transport: 'direct',
      status: 'unavailable',
      hint: SHORT_URL_SECRET_MESSAGE,
    });
  if (explicitRotation && !loaded.saved.url)
    return fallback('Prepare an Event Gateway route before rotating its delivery credential.');
  if (!options.apiKey)
    return loaded.saved.url
      ? fallback(
          'Gateway management is not configured. Keep the existing URL; ask the operator to restore the API key before changing setup.',
        )
      : {
          url: direct,
          transport: 'direct',
          status: 'ready',
          hint: ['piece:calendly', 'piece:typeform'].includes(kind)
            ? 'Direct webhook URL ready. Enabled subscriptions use it on their next sync.'
            : 'Register this URL with the source and use its configured webhook authentication.',
          urlContainsSecret: secretPath,
        };
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    ['localhost', '127.0.0.1', '::1', '[::1]'].includes(url.hostname)
  )
    return fallback('Hosted webhook delivery requires a public HTTPS OCMGR_PUBLIC_URL.');
  // Generic challenges require a synchronous provider-specific response.
  if (kind === 'generic') {
    const mapping = genericMapping(
      genericConfig ?? GenericConfig.parse(storedConnectorSettings(loaded.row.config)),
    );
    if (mapping.challenge !== undefined)
      return directOnly(
        'This mapping requires a synchronous challenge. Use the direct endpoint until a matching gateway source type is configured.',
      );
  }
  // Forward a caller-supplied secret path through Hookdeck. Never
  // put that secret in the destination URL: an unauthenticated source request
  // would then acquire the credential when Hookdeck forwarded it.
  const forwardSecretPath = secretPath;
  const sourceType = gatewaySourceType(kind);
  const sourceSecret = gatewaySourceSecret(kind, urlSecret ?? webhookSecret, credentials);
  if (['CALENDLY', 'TYPEFORM'].includes(sourceType) && sourceSecret.length < SIGNING_KEY_MIN_LENGTH)
    return fallback(
      'Store a webhook signing key of at least 32 characters before preparing the gateway URL.',
    );
  const secretSuffix = `/${encodeURIComponent(urlSecret ?? '')}`;
  const destinationUrl = forwardSecretPath
    ? new URL(`/webhooks/${isPiece ? 'piece' : kind}/${id}`, options.publicUrl).href
    : direct;
  const publishedUrl = (sourceUrl: string): URL => {
    const published = new URL(sourceUrl);
    if (published.protocol !== 'https:' || published.username || published.password)
      throw new GatewayError('Webhook gateway returned an invalid source URL.');
    if (forwardSecretPath) {
      if (published.search || published.hash)
        throw new GatewayError('Webhook gateway returned an invalid source URL.');
      published.pathname = `${published.pathname.replace(/\/$/, '')}${secretSuffix}`;
    }
    return published;
  };
  const { saved, cellMode } = loaded;
  const routeName = `ocmgr-${workspaceId}-${id}`;
  const receiverPath = new URL(destinationUrl).pathname;
  const cellUrl = new URL(options.publicUrl).origin;
  const expectedTransformation = {
    name: routeName,
    connection: id,
    receiverPath,
    forward: forwardSecretPath ? '1' : '0',
  };
  const activeToken = loaded.stored.hookdeckDeliveryToken;
  const candidate = saved.pendingDeliveryToken;
  if (candidate && (!activeToken || candidate.binding !== rotationBinding(saved, activeToken)))
    return fallback(
      'Gateway credential rotation no longer matches its prepared route. Ask the operator to repair it before retrying.',
    );
  const routeUnchanged =
    !!saved.url &&
    !!saved.connectionId &&
    !!saved.sourceId &&
    !!saved.destinationId &&
    !!activeToken &&
    saved.receiverConnectionId === id &&
    saved.receiverKind === kind &&
    saved.sourceType === sourceType &&
    saved.sourceAuthDigest === hash(sourceSecret) &&
    saved.urlSecretDigest === (forwardSecretPath ? hash(urlSecret ?? '') : undefined) &&
    (cellMode ? saved.mode === 'cell' && !!saved.transformationId : saved.mode === undefined);
  if (explicitRotation && !routeUnchanged)
    return fallback(
      'Gateway credential rotation needs an unchanged, prepared route. Refresh the webhook URL to bring the route up to date, then rotate again.',
    );
  // Update one destination's key when the prepared route is intact. If a pending
  // rotation's route has moved, an ordinary Prepare re-provisions it as Prepare
  // always does, carrying the same candidate instead of stranding the source.
  let rotating = routeUnchanged && (explicitRotation || !!candidate);
  let resyncing = !rotating && !!candidate;
  if (options.dryRun)
    return rotationPending({
      ...previousOrDirect,
      status: 'preview',
      hint: rotating
        ? 'Would rotate only this gateway delivery credential. No remote or database writes performed.'
        : cellMode
          ? 'Would prepare a Hookdeck source and a retry connection through the cell’s paced destination, with this route’s own transformation. No remote or database writes performed.'
          : 'Would prepare a Hookdeck source, authenticated destination and retry connection. No remote or database writes performed.',
    });
  const api = hookdeckClient(options.apiKey, options.fetch);
  const destinationPath = `destinations/${encodeURIComponent(saved.destinationId ?? '')}`;
  const expectedDestination = {
    id: saved.destinationId ?? '',
    url: destinationUrl,
    forwardSecretPath,
  };
  // Validate the key before storing anything. A key from a different project
  // cannot silently replace the source URL already given to a customer.
  let existingConnectionResponse: Record<string, unknown> | undefined;
  let preservedDestinationConfig: Record<string, unknown> | undefined;
  let routeTeamId: string | undefined;
  try {
    const existing = await api(
      saved.connectionId
        ? `connections/${encodeURIComponent(saved.connectionId)}`
        : 'connections?limit=1',
    );
    if (rotating) {
      const route = Connection.safeParse(existing);
      if (
        !route.success ||
        route.data.id !== saved.connectionId ||
        route.data.source.id !== saved.sourceId ||
        route.data.destination.id !== saved.destinationId ||
        route.data.source.type !== sourceType ||
        route.data.disabled_at ||
        route.data.paused_at ||
        route.data.source.disabled_at ||
        (sourceType !== 'WEBHOOK' && !route.data.source.authenticated)
      )
        throw new GatewayRouteChangedError(
          'The prepared gateway route changed or is paused. Refresh the webhook URL, or restore the route at the gateway, before rotating.',
        );
      // Everything that can refuse this route is checked here, before anything is
      // staged or written. A custom-domain change moves this URL, and only a
      // re-provisioning Prepare can publish the new one.
      if (publishedUrl(route.data.source.url).href !== saved.url)
        throw new GatewayRouteChangedError(
          'The gateway source URL changed. Refresh the webhook URL to publish it, then rotate.',
        );
      const filters = z.object({ rules: z.array(z.unknown()) }).safeParse(existing);
      if (
        !cellMode &&
        forwardSecretPath &&
        !filters.data?.rules.some(
          (rule) =>
            z
              .object({
                type: z.literal('filter'),
                path: z.object({ $eq: z.literal(secretSuffix) }),
              })
              .safeParse(rule).success,
        )
      )
        throw new GatewayRouteChangedError(
          'The prepared gateway path filter changed. Refresh the webhook URL, or restore the filter at the gateway, before rotating.',
        );
      if (cellMode) {
        checkedCellDestination(await api(destinationPath), cellUrl, saved.destinationId);
        if (
          !cellRulesMatch(
            existing,
            saved.transformationId ?? '',
            forwardSecretPath ? secretSuffix : undefined,
          )
        )
          throw new GatewayRouteChangedError(
            'The prepared gateway transformation rule changed. Refresh the webhook URL, or restore the rule at the gateway, before rotating.',
          );
        preparedTransformation(
          await api(`transformations/${encodeURIComponent(saved.transformationId ?? '')}`),
          { ...expectedTransformation, id: saved.transformationId ?? '' },
        );
      } else
        preservedDestinationConfig = preparedDestination(
          await api(`${destinationPath}?include=config.auth`),
          expectedDestination,
        ).config;
      existingConnectionResponse = existing;
      routeTeamId = route.data.team_id;
    }
  } catch (error) {
    if (
      error instanceof GatewayRouteChangedError &&
      !explicitRotation &&
      candidate &&
      (!(error instanceof GatewayResourceMissingError) ||
        (await sameGatewayProject(api, candidate.teamId)))
    ) {
      rotating = false;
      resyncing = true;
    } else if (error instanceof GatewayResourceMissingError && explicitRotation && candidate)
      return fallback(
        'The webhook gateway no longer has this source’s route. Refresh the webhook URL to rebuild it and finish the rotation.',
      );
    else
      return fallback(
        error instanceof GatewayError ? error.message : 'Webhook gateway validation failed.',
      );
  }
  if (cellMode && !rotating && !loaded.cellPacing)
    return fallback(
      'Set OCMGR_HOOKDECK_CELL_RATE to repair this shared gateway route and finish its pending rotation.',
    );
  const finishingRotation = rotating || resyncing;
  const auditRotation = (tx: Parameters<typeof auditDecision>[0], stage: 'started' | 'completed') =>
    auditDecision(
      tx,
      stage === 'started'
        ? 'connection.webhook_credential_rotation_started'
        : 'connection.webhook_credential_rotated',
      { connectionId: id },
      options.actor ? { actor: options.actor } : {},
    );
  const lease = randomUUID();
  let deliveryToken = '';
  const snapshot = JSON.stringify(loaded.stored);
  await db.tenant(workspaceId, async (tx) => {
    const current = await readCredentialsForUpdate(tx, id),
      latest = state(current);
    if (JSON.stringify(current) !== snapshot || (latest.leaseUntil ?? 0) > Date.now())
      throw new WebhookSetupBusyError(
        'Webhook setup is already running or the credentials changed. Retry shortly.',
      );
    // The snapshot check above means `activeToken` and `candidate` are still current.
    deliveryToken = finishingRotation
      ? (candidate?.token ?? randomBytes(32).toString('hex'))
      : (activeToken ?? randomBytes(32).toString('hex'));
    await setCredentials(
      tx,
      id,
      {
        ...current,
        hookdeckDeliveryToken: finishingRotation ? (activeToken as string) : deliveryToken,
        hookdeckState: JSON.stringify({
          ...latest,
          ...(!latest.url ? { preparingMode: cellMode ? 'cell' : 'dedicated' } : {}),
          ...(finishingRotation
            ? {
                pendingDeliveryToken: {
                  ...candidate,
                  token: deliveryToken,
                  binding: rotationBinding(latest, activeToken as string),
                  pendingSince: candidate?.pendingSince ?? new Date().toISOString(),
                  ...((candidate?.teamId ?? routeTeamId)
                    ? { teamId: candidate?.teamId ?? routeTeamId }
                    : {}),
                },
              }
            : {}),
          lease,
          leaseUntil: Date.now() + 120000,
        }),
      },
      GATEWAY_BOOKKEEPING,
    );
    if (finishingRotation && !candidate) await auditRotation(tx, 'started');
  });
  try {
    const name = routeName;
    const cellDestination =
      cellMode && !rotating && loaded.cellPacing
        ? await prepareCellDestination(db, workspaceId, api, cellUrl, loaded.cellPacing, id)
        : undefined;
    const source = rotating
      ? Connection.parse(existingConnectionResponse).source
      : Source.parse(
          await api('sources', {
            name,
            type: sourceType,
            config: {
              ...(sourceType === 'WEBHOOK' ? {} : { auth: { webhook_secret_key: sourceSecret } }),
              allowed_http_methods: ['POST'],
              ...(kind === 'circle'
                ? { custom_response: { content_type: 'json', body: '{"ok":true,"queued":true}' } }
                : {}),
            },
          }),
        );
    let destination: z.infer<typeof Resource>;
    let destinationView: Record<string, unknown> | undefined;
    let transformationId: string | undefined;
    if (cellMode) {
      destination = cellDestination
        ? Resource.parse(cellDestination)
        : Resource.parse({ id: saved.destinationId });
      const transformationPath = rotating
        ? `transformations/${encodeURIComponent(saved.transformationId ?? '')}`
        : 'transformations';
      const written = await api(transformationPath, {
        ...(rotating ? {} : { name, code: CELL_TRANSFORMATION }),
        env: {
          TOKEN: deliveryToken,
          CONNECTION: id,
          RECEIVER_PATH: receiverPath,
          FORWARD_PATH: expectedTransformation.forward,
        },
      });
      const confirmed = preparedTransformation(rotating ? await api(transformationPath) : written, {
        ...expectedTransformation,
        ...(rotating ? { id: saved.transformationId ?? '' } : {}),
      });
      if (confirmed.token !== undefined && confirmed.token !== deliveryToken)
        throw new GatewayError(
          'Gateway did not confirm the route’s delivery credential. Retry preparation to finish it.',
        );
      transformationId = confirmed.id;
    } else {
      // Preserve incoming Authorization and vendor signature headers.
      const auth = { key: GATEWAY_HEADER, api_key: deliveryToken, to: 'header' };
      const destinationResponse = rotating
        ? await api(destinationPath, {
            type: 'HTTP',
            config: { ...preservedDestinationConfig, auth },
          })
        : await api('destinations', {
            name,
            type: 'HTTP',
            config: {
              url: destinationUrl,
              path_forwarding_disabled: !forwardSecretPath,
              http_method: 'POST',
              auth_type: 'API_KEY',
              auth,
              ...(loaded.deliveryPolicy ? { delivery_policy: loaded.deliveryPolicy } : {}),
            },
          });
      destination = Resource.parse(destinationResponse);
      destinationView = destinationResponse;
      if (rotating) {
        // The acknowledged PUT carried this exact key and a retry repeats it, so an
        // answer that omits or redacts the key cannot block promotion. A complete
        // key that differs, or other settings that moved, are a failed confirmation.
        destinationView = await api(`${destinationPath}?include=config.auth`);
        const confirmed = preparedDestination(destinationView, expectedDestination);
        const remoteKey = confirmed.auth?.api_key;
        if (
          destination.id !== saved.destinationId ||
          !isDeepStrictEqual(confirmed.config, preservedDestinationConfig) ||
          (remoteKey !== undefined && DELIVERY_TOKEN.test(remoteKey) && remoteKey !== deliveryToken)
        )
          throw new GatewayError(
            'Gateway did not confirm the replacement delivery credential. Retry preparation to finish rotation.',
          );
      }
    }
    const connectionResponse = rotating
      ? (existingConnectionResponse as Record<string, unknown>)
      : await api('connections', {
          // A stable name for new cell routes. Existing non-cell routes are
          // refused above: separate create/disable calls cannot switch atomically.
          name: cellMode ? `${name}-cell` : name,
          source_id: source.id,
          destination_id: destination.id,
          rules: [
            ...(forwardSecretPath ? [{ type: 'filter', path: { $eq: secretSuffix } }] : []),
            ...(transformationId
              ? [{ type: 'transform', transformation_id: transformationId }]
              : []),
            {
              type: 'retry',
              strategy: 'exponential',
              interval: 60000,
              count: 10,
              response_status_codes: ['408', '409', '429', '500-599'],
            },
          ],
        });
    const connection = Connection.parse(connectionResponse);
    if (
      source.type !== sourceType ||
      connection.source.type !== sourceType ||
      (sourceType !== 'WEBHOOK' && (!source.authenticated || !connection.source.authenticated)) ||
      source.disabled_at ||
      connection.source.disabled_at ||
      connection.disabled_at ||
      connection.paused_at ||
      connection.source.id !== source.id ||
      connection.destination.id !== destination.id ||
      (transformationId !== undefined &&
        !cellRulesMatch(
          connectionResponse,
          transformationId,
          forwardSecretPath ? secretSuffix : undefined,
        ))
    )
      throw new GatewayError(
        'The webhook gateway source or connection is paused, disabled or mismatched. Ask the operator to review it.',
      );
    if (forwardSecretPath && !cellMode) {
      // Check the provider kept the secret-free destination and path filter.
      // The native receiver still checks the forwarded secret independently.
      const destinationCheck = z
        .object({
          config: z.object({
            url: z.literal(destinationUrl),
            path_forwarding_disabled: z.literal(false),
          }),
        })
        .safeParse(destinationView);
      const filter = z.object({
        type: z.literal('filter'),
        path: z.object({ $eq: z.literal(secretSuffix) }),
      });
      if (!destinationCheck.success || !hasRule(connectionResponse, filter))
        throw new GatewayError(
          'The webhook gateway did not preserve the protected forwarding configuration. Retry setup before changing the provider.',
        );
    }
    const published = publishedUrl(connection.source.url);
    await db.tenant(workspaceId, async (tx) => {
      const current = await readCredentialsForUpdate(tx, id);
      const [row] = await tx.select().from(schema.connections).where(eq(schema.connections.id, id));
      const prior = Object.fromEntries(
        Object.entries(current).filter(
          ([key]) => !['hookdeckState', 'hookdeckDeliveryToken'].includes(key),
        ),
      );
      const original = Object.fromEntries(
        Object.entries(loaded.stored).filter(
          ([key]) => !['hookdeckState', 'hookdeckDeliveryToken'].includes(key),
        ),
      );
      const latest = state(current);
      if (
        latest.lease !== lease ||
        (finishingRotation &&
          (current.hookdeckDeliveryToken !== activeToken ||
            latest.pendingDeliveryToken?.token !== deliveryToken ||
            latest.pendingDeliveryToken.binding !==
              rotationBinding(latest, current.hookdeckDeliveryToken ?? ''))) ||
        JSON.stringify(prior) !== JSON.stringify(original) ||
        JSON.stringify(row?.config) !== JSON.stringify(loaded.row.config)
      )
        throw new GatewayError(
          'Source configuration changed during gateway setup. Retry before registering a URL.',
        );
      await setCredentials(
        tx,
        id,
        {
          ...current,
          hookdeckDeliveryToken: deliveryToken,
          hookdeckState: JSON.stringify({
            url: published.href,
            connectionId: connection.id,
            sourceId: source.id,
            destinationId: destination.id,
            sourceType,
            receiverConnectionId: id,
            receiverKind: kind,
            sourceAuthDigest: hash(sourceSecret),
            ...(forwardSecretPath ? { urlSecretDigest: hash(urlSecret ?? '') } : {}),
            ...(cellMode ? { mode: 'cell', transformationId } : {}),
          }),
        },
        GATEWAY_BOOKKEEPING,
      );
      if (isPiece) await wakeFailedPiece(tx, id);
      if (finishingRotation) await auditRotation(tx, 'completed');
    });
    return {
      url: published.href,
      transport: 'hookdeck',
      status: 'ready',
      ...(finishingRotation ? { deliveryTokenRotation: 'complete' as const } : {}),
      hint: rotating
        ? 'Gateway delivery credential rotated. The previous credential is no longer accepted; the provider webhook URL is unchanged.'
        : `${resyncing ? 'Gateway credential rotation finished while bringing the route up to date. ' : ''}${
            ['piece:calendly', 'piece:typeform'].includes(kind)
              ? 'Webhook URL prepared. Enabled subscriptions will use it on their next sync.'
              : 'Register this URL with the source. If it already sends to the direct URL, change it to this one.'
          }`,
      urlContainsSecret: secretPath,
    };
  } catch (error) {
    const reason =
      error instanceof GatewayError
        ? error.message
        : 'Webhook gateway setup could not be completed. Retry before registering a URL.';
    const released = db.tenant(workspaceId, async (tx) => {
      const current = await readCredentialsForUpdate(tx, id),
        latest = state(current);
      if (latest.lease === lease) {
        const { lease: _lease, leaseUntil: _until, ...rest } = latest;
        await setCredentials(
          tx,
          id,
          { ...current, hookdeckState: JSON.stringify(rest) },
          GATEWAY_BOOKKEEPING,
        );
      }
      return { active: current.hookdeckDeliveryToken, latest };
    });
    if (!finishingRotation) {
      await released;
      return unavailable(reason);
    }
    // A failed release must not hide the rotation's state: the lease expires by
    // itself, and a retry finds the same candidate.
    const settled = await released.catch(() => undefined);
    // An expired lease can lose to a retry that promoted this candidate.
    if (settled && !settled.latest.pendingDeliveryToken && settled.active === deliveryToken)
      return {
        ...(savedAddress(settled.latest) ?? { url: null, transport: 'hookdeck' }),
        status: 'ready',
        deliveryTokenRotation: 'complete',
        hint: 'Gateway delivery credential rotated. The previous credential is no longer accepted; the provider webhook URL is unchanged.',
      };
    return settled && !settled.latest.pendingDeliveryToken
      ? unavailable(reason)
      : {
          ...unavailable(`${reason} ${ROTATION_PENDING_HINT}`),
          deliveryTokenRotation: 'pending',
        };
  }
}

/** Bounds the sweep's gateway calls, each up to ten seconds, inside its hourly job. */
const ROTATION_SWEEP_BUDGET_MS = 120_000;
const ROTATION_OVERDUE_REASON =
  'A gateway delivery credential rotation has been unfinished for over 24 hours. Both credentials are still accepted until it finishes in this source’s webhook settings.';

/**
 * Hourly: retry each unfinished rotation, then alert once on any now overdue.
 *
 * A retry takes the narrow path only, updating one destination's key. It never
 * re-provisions, so nothing unattended can reset retry rules or replace a URL a
 * customer was given; a route that changed stays pending for a person. No
 * transaction here spans a gateway call: finding and alerting each hold the vault
 * lock briefly, and `prepareConnectionWebhook` manages its own.
 *
 * Rotation state is inside the encrypted record, so finding it means opening each
 * workspace's connection credentials.
 * The alert is the existing `connection.unhealthy` event, and a mark on the candidate
 * keeps it to one. It fires with no management key too, the case nothing can retry.
 */
export async function sweepGatewayRotations(
  db: TenantDb,
  workspaceIds: readonly string[],
  options: Pick<
    WebhookOptions,
    'publicUrl' | 'apiKey' | 'fetch' | 'connectorFor' | 'credentialsFor'
  > & {
    now?: () => Date;
    budgetMs?: number;
  },
): Promise<{ pending: number; finished: number; alerted: number; failed: number }> {
  const clock = options.now ?? (() => new Date());
  const deadline = clock().getTime() + (options.budgetMs ?? ROTATION_SWEEP_BUDGET_MS);
  const totals = { pending: 0, finished: 0, alerted: 0, failed: 0 };
  for (const workspaceId of workspaceIds) {
    try {
      const found = await db.tenant(workspaceId, async (tx) => {
        // Vault fence shared: only excludes erasure and rotation (ADR 0053).
        await lockWorkspace(tx, 'shared');
        const read = await connectionCredentialReader(tx);
        const rows = await tx
          .select({
            id: schema.connections.id,
            kind: schema.connections.kind,
            config: schema.connections.config,
            credentialsEnc: schema.connections.credentialsEnc,
          })
          .from(schema.connections)
          .where(isNotNull(schema.connections.credentialsEnc));
        const pending: { id: string; kind: string }[] = [];
        for (const row of rows) {
          try {
            if (gatewayRotationStatus(await read(row), clock()))
              pending.push({ id: row.id, kind: row.kind });
          } catch {
            // One record the vault cannot open is not this sweep's to report.
          }
        }
        return pending;
      });
      if (!found.length) continue;
      totals.pending += found.length;
      for (const { id } of found) {
        if (!options.apiKey || clock().getTime() >= deadline) break;
        try {
          const result = await prepareConnectionWebhook(db, workspaceId, id, {
            publicUrl: options.publicUrl,
            apiKey: options.apiKey,
            ...(options.fetch ? { fetch: options.fetch } : {}),
            rotateDeliveryToken: true,
            finishPendingRotationOnly: true,
            actor: { type: 'system' },
            connectorFor: options.connectorFor,
            credentialsFor: options.credentialsFor,
          });
          if (result.deliveryTokenRotation === 'complete') totals.finished += 1;
        } catch (error) {
          // A busy lease means someone else is finishing it.
          if (!(error instanceof WebhookSetupBusyError)) totals.failed += 1;
        }
      }
      // Each alert and its marker commit together. Release this connection's row
      // before locking the next one; overlapping sweeps can discover them in different orders.
      for (const { id, kind } of found) {
        totals.alerted += await db.tenant(workspaceId, async (tx) => {
          const now = clock();
          const current = await readCredentialsForUpdate(tx, id);
          const saved = state(current);
          const pending = saved.pendingDeliveryToken;
          if (!pending || pending.overdueAlertedAt || !gatewayRotationStatus(current, now)?.overdue)
            return 0;
          await setCredentials(
            tx,
            id,
            {
              ...current,
              hookdeckState: JSON.stringify({
                ...saved,
                pendingDeliveryToken: { ...pending, overdueAlertedAt: now.toISOString() },
              }),
            },
            GATEWAY_BOOKKEEPING,
          );
          await recordConnectionUnhealthy(tx, {
            connectionId: id,
            source: kind,
            reason: ROTATION_OVERDUE_REASON,
            previousStatus: 'gateway_rotation_pending',
            status: 'gateway_rotation_overdue',
            now,
          });
          return 1;
        });
      }
    } catch {
      totals.failed += 1;
    }
  }
  return totals;
}

export { WebhookSetupBusyError } from './errors.js';
