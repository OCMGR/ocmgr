/**
 * API keys: the token format, the hash, and the one lookup that runs before a
 * workspace is known.
 *
 * A token is `ocmgr_live_<id>_<secret>` (`cf_live_` is also accepted):
 *
 * - `ocmgr_live_` is a fixed marker, so a leaked key is greppable — GitHub's
 *   secret scanning and every "did I paste a credential" tool key off a stable
 *   prefix, and a key that looks like any other base64 blob is one nobody spots;
 * - `<id>` is the row's uuid with the dashes removed. It is not a secret: it is
 *   there so an operator can match a token in a config file against a row in
 *   `apikey list` without the secret ever being needed, and so a stolen-key
 *   report can be acted on from the token alone;
 * - `<secret>` is 32 bytes of `randomBytes`, base64url. Only its SHA-256 is
 *   stored, so the plaintext exists exactly once, in the response to
 *   `apikey create`.
 *
 * Resolution is by hash, not by id: `where secret_hash = $1` is a unique-index
 * probe that tells the truth about the whole token in one comparison, and it
 * cannot be turned into an id-enumeration oracle. The id in the token is
 * checked afterwards, as a cheap consistency assertion.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { setRole } from './plan-recovery.js';
import { authMember, authOrganization } from './schema/auth.js';
import { apiKeys, auditEvents, workspaceSettings } from './schema/tables.js';
import { APP_ROLE, AUTH_ROLE, type TenantDb, type TenantTx } from './tenant.js';

/** The scopes a key may carry, widest last. */
export const API_SCOPES = ['read', 'write', 'admin'] as const;
export type ApiScope = (typeof API_SCOPES)[number];

export const API_KEY_PREFIX = 'ocmgr_live_';
/**
 * The legacy prefix remains valid so credentials in CI secret stores keep
 * working. New keys use `ocmgr_live_`.
 */
export const LEGACY_API_KEY_PREFIX = 'cf_live_';

export function isApiScope(value: string): value is ApiScope {
  return (API_SCOPES as readonly string[]).includes(value);
}

/**
 * Scope implication: `admin` can do anything `write` can, `write` anything
 * `read` can. Stored scopes are exactly what was granted; this is what
 * `requireScope` compares against, so a key created with `admin` alone still
 * reads.
 */
const IMPLIES: Readonly<Record<ApiScope, readonly ApiScope[]>> = {
  read: ['read'],
  write: ['write', 'read'],
  admin: ['admin', 'write', 'read'],
};

export function grants(scopes: readonly string[], needed: ApiScope): boolean {
  return scopes.some((s) => isApiScope(s) && IMPLIES[s].includes(needed));
}

/** The widest scopes a person with this role may use, by session, agent or API key. An unknown role only reads. */
export function scopesForRole(role: string): ApiScope[] {
  return role === 'owner' ? ['admin'] : role === 'member' ? ['read', 'write'] : ['read'];
}

/** Whether a key with these scopes can do more than somebody with this role. */
export function exceedsRole(scopes: readonly string[], role: string): boolean {
  const allowed = scopesForRole(role);
  return scopes.some((scope) => isApiScope(scope) && !grants(allowed, scope));
}

export function hashApiKeySecret(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

export interface MintedApiKey {
  id: string;
  /** `ocmgr_live_<id>_` — safe to log, store and print. */
  prefix: string;
  secretHash: string;
  /** The whole token. Shown once and never stored. */
  token: string;
}

/** Mint the secret half for a key whose row id is already known. */
export function mintApiKey(id: string): MintedApiKey {
  const prefix = `${API_KEY_PREFIX}${id.replaceAll('-', '')}_`;
  const secret = randomBytes(32).toString('base64url');
  return { id, prefix, secretHash: hashApiKeySecret(secret), token: `${prefix}${secret}` };
}

export interface ParsedApiKey {
  /** The uuid the token names, dashes restored. */
  id: string;
  secret: string;
}

const TOKEN_RE = /^(?:ocmgr_live|cf_live)_([0-9a-f]{32})_([A-Za-z0-9_-]{16,})$/;

/** Whether a presented bearer token has the shape of an API key, current or legacy prefix. */
export function isApiKeyToken(token: string): boolean {
  return token.startsWith(API_KEY_PREFIX) || token.startsWith(LEGACY_API_KEY_PREFIX);
}

export function parseApiKey(token: string): ParsedApiKey | null {
  const m = TOKEN_RE.exec(token.trim());
  if (m === null) return null;
  const raw = m[1] as string;
  const id = [
    raw.slice(0, 8),
    raw.slice(8, 12),
    raw.slice(12, 16),
    raw.slice(16, 20),
    raw.slice(20),
  ].join('-');
  return { id, secret: m[2] as string };
}

export type ApiKeyPurpose = 'agent' | 'integration';

export interface ResolvedApiKey {
  purpose: ApiKeyPurpose;
  id: string;
  workspaceId: string;
  name: string;
  scopes: string[];
  revokedAt: Date | null;
}

/**
 * Why a token did not resolve. The caller renders one message for all of them —
 * telling an unauthenticated client which of "malformed", "unknown" and
 * "revoked" it hit is free information about other people's keys — but the
 * distinction is worth logging.
 */
export type ApiKeyRejection = 'malformed' | 'unknown' | 'revoked';

export type ApiKeyResolution =
  | { ok: true; key: ResolvedApiKey }
  | { ok: false; reason: ApiKeyRejection };

/**
 * Resolve a presented token. Runs as `ocmgr_key_resolver`, whose only
 * grant in the database is SELECT on this one table.
 */
export async function resolveApiKey(db: TenantDb, token: string): Promise<ApiKeyResolution> {
  const parsed = parseApiKey(token);
  if (parsed === null) return { ok: false, reason: 'malformed' };
  const hash = hashApiKeySecret(parsed.secret);
  const [row] = await db.keyResolution((tx) =>
    tx
      .select({
        id: apiKeys.id,
        workspaceId: apiKeys.workspaceId,
        name: apiKeys.name,
        scopes: apiKeys.scopes,
        purpose: apiKeys.purpose,
        revokedAt: apiKeys.revokedAt,
      })
      .from(apiKeys)
      .where(eq(apiKeys.secretHash, hash))
      .limit(1),
  );
  if (row === undefined) return { ok: false, reason: 'unknown' };
  // The hash already matched a unique index, so this only catches a token whose
  // two halves came from different keys — a copy-paste seam, not an attack. It
  // is compared in constant time anyway, because doing otherwise here would be
  // a habit worth not having.
  const a = Buffer.from(row.id);
  const b = Buffer.from(parsed.id);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, reason: 'unknown' };
  if (row.revokedAt !== null) return { ok: false, reason: 'revoked' };
  return { ok: true, key: row };
}

export interface CreateApiKeyInput {
  purpose?: ApiKeyPurpose | undefined;
  name: string;
  scopes: readonly ApiScope[];
  createdBy: { type: 'system' | 'user' | 'import' | 'api' | 'operator' | 'scim'; id?: string };
  /**
   * The signed-in person who issued it, when one did.
   *
   * Separate from `createdBy.id` on purpose: that is the free-text actor tuple
   * every history row carries and it can name a connector run or an import,
   * while this is a foreign key into `auth_user`. Null for a key minted at a
   * terminal, which is the bootstrap path and has no session to name.
   */
  createdByUserId?: string | null;
}

export class ApiKeyIssuerMembershipError extends Error {
  constructor() {
    super('The API key issuer no longer belongs to this workspace.');
    this.name = 'ApiKeyIssuerMembershipError';
  }
}

export class ApiKeyIssuerRoleError extends Error {
  constructor() {
    super('Only a workspace owner can create an API key.');
    this.name = 'ApiKeyIssuerRoleError';
  }
}

/**
 * Somebody's role in this workspace, or null, held as it is until `tx` commits:
 * a removal or a change of role waits. `tx` is handed back as `ocmgr_app`.
 */
export async function lockedWorkspaceRole(tx: TenantTx, userId: string): Promise<string | null> {
  await setRole(tx, AUTH_ROLE);
  // Match membership writers' lock order: organisation, then member. The
  // organisation lock also keeps SCIM's user lock ahead of a key's user FK.
  await tx
    .select({ id: authOrganization.id })
    .from(authOrganization)
    .where(eq(authOrganization.id, tx.workspaceId))
    .for('share');
  const [member] = await tx
    .select({ role: authMember.role })
    .from(authMember)
    .where(and(eq(authMember.organizationId, tx.workspaceId), eq(authMember.userId, userId)))
    .for('share');
  await setRole(tx, APP_ROLE);
  return member?.role ?? null;
}

/**
 * Insert a key and return its token. The row id is minted client-side so the
 * prefix can name it, which keeps the token self-describing without a second
 * round trip.
 */
export async function createApiKey(
  tx: TenantTx,
  input: CreateApiKeyInput,
): Promise<
  MintedApiKey & { name: string; purpose: ApiKeyPurpose; scopes: string[]; createdAt: Date }
> {
  if (input.createdByUserId != null) {
    const role = await lockedWorkspaceRole(tx, input.createdByUserId);
    if (role === null) throw new ApiKeyIssuerMembershipError();
    // Only an owner creates keys, whatever the key may do.
    if (role !== 'owner') throw new ApiKeyIssuerRoleError();
    // The locks stay until this transaction commits. A removal or demotion must
    // either see this key when it revokes, or finish before these checks.
  }
  const [settings] = await tx
    .select({ mode: workspaceSettings.agentPrivacy })
    .from(workspaceSettings)
    .limit(1);
  const nonStandard = (settings?.mode ?? 'standard') !== 'standard';
  const purpose = input.purpose ?? (nonStandard ? 'agent' : 'integration');
  const id = crypto.randomUUID();
  const minted = mintApiKey(id);
  const [row] = await tx
    .insert(apiKeys)
    .values({
      id,
      name: input.name,
      purpose,
      prefix: minted.prefix,
      secretHash: minted.secretHash,
      scopes: [...input.scopes],
      createdByType: input.createdBy.type,
      createdById: input.createdBy.id ?? null,
      createdByUserId: input.createdByUserId ?? null,
    })
    .returning({ createdAt: apiKeys.createdAt, scopes: apiKeys.scopes });
  if (row === undefined) throw new Error('api_keys insert returned no row');
  // A credential decision: the audit row is also what tells `restore
  // --decisions` that this database has moved on since an archive.
  await tx.insert(auditEvents).values({
    actorType: input.createdBy.type,
    actorId: input.createdBy.id ?? null,
    action: 'api_key.created',
    subjects: { apiKeyId: id },
    after: {
      name: input.name,
      scopes: row.scopes,
      purpose,
      explicitIntegration: nonStandard && input.purpose === 'integration',
    },
  });
  return { ...minted, purpose, name: input.name, scopes: row.scopes, createdAt: row.createdAt };
}

export interface ApiKeyRow {
  purpose: ApiKeyPurpose;
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  createdAt: Date;
  /** The `auth_user` who issued it, or null for one minted at a terminal. */
  createdByUserId: string | null;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
}

export async function listApiKeys(tx: TenantTx): Promise<ApiKeyRow[]> {
  return tx
    .select({
      id: apiKeys.id,
      name: apiKeys.name,
      prefix: apiKeys.prefix,
      scopes: apiKeys.scopes,
      purpose: apiKeys.purpose,
      createdAt: apiKeys.createdAt,
      createdByUserId: apiKeys.createdByUserId,
      lastUsedAt: apiKeys.lastUsedAt,
      revokedAt: apiKeys.revokedAt,
    })
    .from(apiKeys)
    .orderBy(sql`${apiKeys.createdAt} desc`);
}

/** Revoke a key. Idempotent: an already-revoked key keeps its original timestamp. */
export async function revokeApiKey(
  tx: TenantTx,
  id: string,
  now = new Date(),
  /** Who revoked it, for the audit row; `system` only for a job. */
  actor: {
    type: 'system' | 'user' | 'import' | 'api' | 'operator' | 'scim';
    id?: string | undefined;
  } = {
    type: 'system',
  },
): Promise<{ revoked: boolean }> {
  const rows = await tx
    .update(apiKeys)
    .set({ revokedAt: now })
    .where(and(eq(apiKeys.id, id), isNull(apiKeys.revokedAt)))
    .returning({ id: apiKeys.id });
  if (rows.length > 0)
    await tx.insert(auditEvents).values({
      actorType: actor.type,
      actorId: actor.id ?? null,
      action: 'api_key.revoked',
      subjects: { apiKeyId: id },
      createdAt: now,
    });
  return { revoked: rows.length > 0 };
}

/**
 * Record that a key was used. Deliberately not on the request's critical path:
 * an extra transaction per request to move a timestamp nobody reads in real
 * time is a bad trade, so callers debounce it (once a minute per key is plenty
 * to answer "is this key still in use").
 */
export async function touchApiKey(tx: TenantTx, id: string, now = new Date()): Promise<void> {
  await tx.update(apiKeys).set({ lastUsedAt: now }).where(eq(apiKeys.id, id));
}
