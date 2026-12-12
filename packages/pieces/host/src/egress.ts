import { PieceCredentialError } from '@ocmgr/core';
import { egressPolicy } from '@ocmgr/egress';
import { isSnowflakeSqlApi } from './snowflake.js';

/**
 * Exact reviewed bundles whose mapped operations use the runner's global fetch.
 * The warehouse SDKs use net/http/https directly: PostgreSQL's pg, Snowflake's
 * driver and S3's Smithy NodeHttpHandler cannot enforce a fetch-only policy.
 * New pins fail closed until their mapped operations' transports are reviewed.
 * This is a gate on supported recipes, not isolation of hostile JavaScript.
 */
const FETCH_PINS = new Set([
  '@activepieces/piece-hubspot@0.9.0',
  '@activepieces/piece-reddit@0.2.1',
  '@activepieces/piece-posthog@0.5.4',
  '@activepieces/piece-salesforce@0.7.8',
  // Each mapped operation is `custom_api_call` (or, for Typeform's
  // and Calendly's webhook triggers, the subscription the trigger makes), and
  // every one of those goes through the bundle's FetchHttpClient — the global
  // `fetch` the runner replaces. Google Sheets' typed actions use googleapis
  // and gaxios instead, which is why its sink names `custom_api_call` only.
  '@activepieces/piece-zoom@0.8.0',
  '@activepieces/piece-calendly@0.6.0',
  '@activepieces/piece-youtube@0.7.0',
  '@activepieces/piece-typeform@0.6.1',
  '@activepieces/piece-google-sheets@0.17.0',
]);

export function pieceSupportsPrivateEgressDeny(name: string, version: string): boolean {
  return (
    ([
      '@ocmgr/adapter-bigquery',
      '@ocmgr/adapter-amplitude',
      '@ocmgr/adapter-segment',
      '@ocmgr/adapter-mixpanel',
      '@ocmgr/adapter-posthog',
    ].includes(name) &&
      version === '1.0.0') ||
    rawPieceSupportsPrivateEgressDeny(name, version) ||
    isSnowflakeSqlApi(name, version)
  );
}

/** The Snowflake host adapter is safe; its original raw-network SDK is not. */
export function rawPieceSupportsPrivateEgressDeny(name: string, version: string): boolean {
  return FETCH_PINS.has(`${name}@${version}`);
}

/** The typed refusal every surface shows for a raw-network piece under deny. */
export const PIECE_EGRESS_DENIED =
  'This piece uses a network transport that cannot enforce OCMGR_EGRESS_PRIVATE=deny. ' +
  'Use a supported HTTP connector, or run it on a self-hosted instance whose operator ' +
  'permits private egress. PostgreSQL and S3 pieces require a network boundary ' +
  'before they can run under deny.';

/**
 * Refuse, as a {@link PieceCredentialError}, a piece that cannot run under this
 * process's egress policy — before a credential is resolved, an attempt is
 * claimed or a sink is marked verified or enabled.
 *
 * `callPiece` asks the same question at the last moment; this is the one place
 * the answer is written, so a sink's verify, test, backfill, enable and each
 * delivery can ask it first and say why, instead of reporting that an
 * invocation failed. `describe` reads the package's own metadata and makes no
 * network call, so it is always allowed.
 */
export function assertPieceEgress(
  piece: { name: string; version: string },
  kind?: 'describe' | (string & {}),
): void {
  if (
    egressPolicy() === 'deny' &&
    kind !== 'describe' &&
    !pieceSupportsPrivateEgressDeny(piece.name, piece.version)
  )
    throw new PieceCredentialError(PIECE_EGRESS_DENIED);
}
