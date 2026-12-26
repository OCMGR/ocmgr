import { ENRICHMENT_MOVED_MESSAGES } from '@ocmgr/core';
import { McpUrl } from '@ocmgr/enrichment-mcp';
import { RequestRefusedError } from './errors.js';

type Config = Record<string, unknown>;
type Stored = Record<string, string>;

/** What a completed MCP sign-in writes. Nobody types these. */
const SIGN_IN_KEYS = [
  'mcp_tokens',
  'mcp_server_url',
  'mcp_public_url',
  'mcp_expires_at',
  'mcp_client_id',
] as const;

/** Where this provider's credentials are sent. */
const address = (config: Config) =>
  config.provider === 'mcp' ? McpUrl.parse(config.url) : String(config.provider);

const signInMode = (config: Config) =>
  config.provider === 'mcp' && (config.auth === 'oauth2' || config.auth === 'cimd')
    ? config.auth
    : undefined;

const sendsApiKey = (config: Config) =>
  config.provider !== 'mcp' || (config.auth ?? 'secret') === 'secret';

const grantFits = (config: Config, stored: Stored) =>
  !!stored.mcp_tokens &&
  (stored.mcp_server_url === undefined || stored.mcp_server_url === address(config));

/**
 * What an edit leaves in an enrichment source's vault record, given the stored
 * record and the same record with the caller's patch applied.
 *
 * A key or client secret was given for one address. When the address changes it
 * is never sent to the new one: the caller sends it again, or it is refused if
 * the new settings need it and removed if they do not. A sign-in belongs to its
 * method and client, so changing either ends it. One whose server moved is kept
 * with that server's address, so moving back can use it.
 */
export function editEnrichmentCredentials(
  before: Config,
  after: Config,
  stored: Stored,
  patch: Record<string, string | null>,
): { next: Stored; grantServer?: string } {
  const typed = SIGN_IN_KEYS.filter((key) => typeof patch[key] === 'string');
  if (typed.length > 0)
    throw new RequestRefusedError(
      'USAGE',
      `credentials: ${typed.join(', ')} can only be written by signing in. Nothing was stored.`,
      'Connect the source to sign in again, or send null to remove the sign-in.',
    );
  const next = { ...stored };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete next[key];
    else next[key] = value;
  }

  const moved = address(before) !== address(after);
  if (moved) {
    if (stored.apiKey && patch.apiKey === undefined) {
      if (sendsApiKey(after))
        throw new RequestRefusedError('USAGE', ENRICHMENT_MOVED_MESSAGES.apiKey);
      delete next.apiKey;
    }
    if (stored.clientSecret && patch.clientSecret === undefined) {
      // A client ID sent on its own is a public client, which has no secret.
      if (signInMode(after) === 'oauth2' && !patch.clientId)
        throw new RequestRefusedError('USAGE', ENRICHMENT_MOVED_MESSAGES.clientSecret);
      delete next.clientSecret;
    }
  }

  const mode = signInMode(after);
  if (
    SIGN_IN_KEYS.some((key) => patch[key] === null) ||
    signInMode(before) !== mode ||
    (mode === 'oauth2' && stored.clientId !== next.clientId)
  )
    for (const key of SIGN_IN_KEYS) delete next[key];

  // An older sign-in did not record its server. Bind it before that is lost.
  return moved && next.mcp_tokens && next.mcp_server_url === undefined
    ? { next, grantServer: address(before) }
    : { next };
}

/**
 * What an edit does to the source's status. A sign-in the new settings cannot
 * use is asked for again now, not at the next lookup. One that is no longer
 * needed, or fits again because the server moved back, stops being waited for.
 */
export function enrichmentSignInAfterEdit(
  before: Config,
  after: Config,
  stored: Stored,
  next: Stored,
): 'lost' | 'settled' | undefined {
  if (signInMode(after)) {
    if (!stored.mcp_tokens) return undefined;
    if (!grantFits(after, next)) return 'lost';
    return grantFits(before, stored) ? undefined : 'settled';
  }
  return !sendsApiKey(after) || next.apiKey ? 'settled' : undefined;
}
