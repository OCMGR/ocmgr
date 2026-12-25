/**
 * The one code path for a connection whose deliveries are authenticated by the
 * secret in their URL (`authenticatesByUrlSecret`): a secret shorter than
 * `URL_SECRET_MIN_LENGTH` is refused when it is stored, refused at the gateway,
 * reported by verify and setup status, and — when a delivery arrives carrying
 * the matching short secret — recorded on the connection, so the refusal is
 * visible without anyone running verify.
 *
 * Only a secret's length is ever read here; never its value.
 */
import {
  authenticatesByUrlSecret,
  MISSING_URL_SECRET_MESSAGE,
  SHORT_SECRET_URL_SIGNED_MESSAGE,
  SHORT_URL_SECRET_MESSAGE,
  servesSecretUrl,
  URL_SECRET_MIN_LENGTH,
  urlSecretTooShort,
} from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { and, eq, or, sql } from 'drizzle-orm';
import { RequestRefusedError } from './errors.js';

type UrlSecretConnector = {
  name: string;
  handleWebhook?: unknown;
  webhookSecretKey?: string;
  webhookUrlSecretKey?: string;
};

function secretKey(connector: UrlSecretConnector): string {
  return connector.webhookUrlSecretKey ?? 'secret';
}

/** Refuse storing a URL secret too short to be one. */
export function assertUrlSecret(
  connector: UrlSecretConnector,
  config: Readonly<Record<string, unknown>>,
  secret: string | null | undefined,
): void {
  if (typeof secret !== 'string' || !authenticatesByUrlSecret(connector, config)) return;
  if (secret.length < URL_SECRET_MIN_LENGTH)
    throw new RequestRefusedError(
      'USAGE',
      `${secretKey(connector)}: a webhook secret in a URL must be at least ${URL_SECRET_MIN_LENGTH} characters`,
      `Generate one with \`openssl rand -hex 32\` and store it as the connection's \`${secretKey(connector)}\` credential.`,
    );
}

/**
 * What a short stored secret means for this connection, or null: its only
 * proof is refused (a piece, an unsigned generic source), or only its secret
 * URL is (a signed generic source).
 */
export function shortUrlSecretMessage(
  connector: UrlSecretConnector | undefined,
  config: Readonly<Record<string, unknown>>,
  secret: string | undefined,
): string | null {
  if (connector === undefined || !urlSecretTooShort(secret) || !servesSecretUrl(connector))
    return null;
  return authenticatesByUrlSecret(connector, config)
    ? SHORT_URL_SECRET_MESSAGE
    : SHORT_SECRET_URL_SIGNED_MESSAGE;
}

/** The warning setup status and the connection read carry; empty when none. */
export function urlSecretWarnings(
  connector: UrlSecretConnector | undefined,
  config: Readonly<Record<string, unknown>>,
  credentials: Readonly<Record<string, string>>,
): string[] {
  // A signing secret with no URL secret is a webhook registered before the URL
  // carried one: its sender is refused, and nothing else would say so.
  if (
    connector?.webhookUrlSecretKey !== undefined &&
    connector.webhookSecretKey !== undefined &&
    credentials[connector.webhookSecretKey] &&
    !credentials[connector.webhookUrlSecretKey]
  )
    return [MISSING_URL_SECRET_MESSAGE];
  const message = shortUrlSecretMessage(
    connector,
    config,
    connector ? credentials[secretKey(connector)] : undefined,
  );
  return message === null ? [] : [message];
}

/**
 * The gateway refused a delivery whose URL secret matched but is too short:
 * say so on the connection, as a failed verify would, with
 * `details.gatewaySecret: 'too_short'`. One conditional update that matches
 * no row once the connection already says so — whether the gateway or verify
 * said it — so a flood of deliveries costs a write only on the first, and a
 * verify result that also reports a refused credential is never overwritten.
 */
export async function recordShortUrlSecret(
  tx: TenantTx,
  connectionId: string,
  message: string,
  now: Date = new Date(),
): Promise<boolean> {
  const { connections } = schema;
  const detail = { ok: false, message, details: { gatewaySecret: 'too_short' } };
  const updated = await tx
    .update(connections)
    .set({ lastVerifyAt: now, lastVerifyOk: false, lastVerifyDetail: detail })
    .where(
      and(
        eq(connections.id, connectionId),
        or(
          sql`${connections.lastVerifyOk} is distinct from false`,
          sql`${connections.lastVerifyDetail}->'details'->>'gatewaySecret' is distinct from 'too_short'`,
        ),
      ),
    )
    .returning({ id: connections.id });
  return updated.length > 0;
}
