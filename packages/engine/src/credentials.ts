import { isDeepStrictEqual } from 'node:util';
import { lockWorkspace as lockGraph, schema, type TenantTx } from '@ocmgr/db';
import { TYPEFORM_ALL_STATE, typeformStateAfterRegrant } from '@ocmgr/pieces-host';
import { createVault, lockWorkspace, VaultError, type WorkspaceVault } from '@ocmgr/vault';
import { and, eq, inArray, like, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { STOPPED_STATUSES } from './connection-status.js';
import { releaseEnrichmentHolds } from './enrichment-holds.js';
import { ConnectionConfigChangedError, ConnectionNotFoundError } from './errors.js';
import { expireGatewayReferences } from './gateway-ephemeral.js';

const { connections, workspaceKeys } = schema;

/**
 * Credential locking (ADR 0015's amendment has the audit by caller).
 *
 * - **Reading takes no lock.** `readCredentials` reads the ciphertext and the
 *   wrapped key in one statement, so one snapshot, and needs nothing else to keep
 *   them matched through a rotation.
 * - **Changing a record takes the connection's row**, under the vault lock, in the
 *   order vault → graph → row. `readCredentialsForUpdate` is the read for it.
 *   `setCredentials` takes the row itself and refuses a stale read made earlier
 *   in its transaction, so a writer that skips the locked read fails rather than
 *   writing a spent token back.
 * - **An OAuth refresh takes a per-connection mutex across its HTTP**, which nothing
 *   else asks for, and the row only to compare and save (`oauth.ts`). So nothing
 *   waits for a provider, and the save keeps what other writers did meanwhile.
 */

/**
 * Merge `patch` into `base`, one level at a time.
 *
 * Two decisions a caller has to be able to predict:
 *
 * - **An array replaces, it does not concatenate.** `channels` is a list of
 *   what to read, not an accumulator; a caller narrowing it to one channel must
 *   not end up with both.
 * - **`null` removes the key.** Every optional field in a connector's schema is
 *   optional by absence, so without this there would be no way to unset
 *   `teamId` except `--replace`, which is a much bigger hammer.
 */
/**
 * Keys that are not keys. `JSON.parse` gives `__proto__` as an own property,
 * and assigning it back with `out[key] =` runs the setter instead of storing a
 * key — the merge then reports a config it did not write. The connector schema
 * would drop them before storage; skipping them here makes the *returned*
 * config match the one that is saved.
 */
export const NOT_A_KEY = new Set(['__proto__', 'constructor', 'prototype']);

export const CredentialName = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9_]*$/)
  .refine((key) => !NOT_A_KEY.has(key), 'Invalid credential name');

export const CredentialValue = z.string().min(1);

/** Credential values never appear in public connection results. */
export const Credentials = z.record(CredentialName, CredentialValue);

/** Update-only removal; persisted records and create inputs remain string-only. */
export const CredentialPatch = z.record(CredentialName, CredentialValue.nullable());

/**
 * Decrypt rows that were read in the same statement as the workspace key row,
 * taking no lock. One statement is one snapshot, so a key rotation committed
 * wholly before or after it, and the ciphertext and key always belong together.
 * This keeps the connection list (every page load, and Home's digest) from
 * queueing behind the vault lock that every inbound delivery holds while
 * it commits. A missing key row with ciphertext present is refused, as
 * `forWorkspace` refuses it; a key is never created on a read.
 */
export function snapshotCredentialReader(
  workspaceId: string,
  key: { masterKeyId: string | null; wrappedDek: Buffer | null },
) {
  let vault: WorkspaceVault | undefined;
  return (row: {
    id: string;
    config: Record<string, unknown>;
    credentialsEnc: Buffer | null;
  }): Record<string, string> => {
    if (!row.credentialsEnc || row.config.connector === 'judgment') return {};
    const { masterKeyId, wrappedDek } = key;
    if (masterKeyId === null || wrappedDek === null)
      throw new VaultError('Workspace key is missing for stored credentials');
    vault ??= createVault().fromKeyRow(workspaceId, { masterKeyId, wrappedDek });
    return Credentials.parse(
      JSON.parse(
        vault
          .decrypt('connections', 'credentials_enc', row.id, row.credentialsEnc)
          .toString('utf8'),
      ),
    );
  };
}

/** For a batched setup read of several rows, which are not one snapshot with the key: caller holds the vault lock before reading them. */
export async function connectionCredentialReader(tx: TenantTx) {
  let pending: ReturnType<ReturnType<typeof createVault>['forWorkspace']> | undefined;
  return async (row: {
    id: string;
    config: Record<string, unknown>;
    credentialsEnc: Buffer | null;
  }): Promise<Record<string, string>> => {
    if (!row.credentialsEnc || row.config.connector === 'judgment') return {};
    // Vault fence shared (or held exclusive): only excludes erasure and rotation (ADR 0053).
    pending ??= createVault().forWorkspace(tx);
    const vault = await pending;
    return Credentials.parse(
      JSON.parse(
        vault
          .decrypt('connections', 'credentials_enc', row.id, row.credentialsEnc)
          .toString('utf8'),
      ),
    );
  };
}

/** The ciphertext this transaction last read per connection: {@link setCredentials}'s base. */
const readBases = new WeakMap<TenantTx, Map<string, Buffer | null>>();
function rememberRead(tx: TenantTx, connectionId: string, ciphertext: Buffer | null): void {
  const bases = readBases.get(tx) ?? new Map<string, Buffer | null>();
  bases.set(connectionId, ciphertext);
  readBases.set(tx, bases);
}

/**
 * One connection's row and its credential key, as of one snapshot and with no
 * lock. `open` decrypts, separately, because a caller's binding check goes first:
 * a replaced connection is reported as changed even if its record cannot be read.
 */
export async function loadCredentialRow(tx: TenantTx, connectionId: string) {
  const [row] = await tx
    .select({
      kind: connections.kind,
      status: connections.status,
      config: connections.config,
      ciphertext: connections.credentialsEnc,
      masterKeyId: workspaceKeys.masterKeyId,
      wrappedDek: workspaceKeys.wrappedDek,
    })
    .from(connections)
    .leftJoin(workspaceKeys, eq(workspaceKeys.workspaceId, connections.workspaceId))
    .where(eq(connections.id, connectionId))
    .limit(1);
  if (!row) throw new ConnectionNotFoundError(connectionId);
  const { masterKeyId, wrappedDek, ciphertext } = row;
  rememberRead(tx, connectionId, ciphertext);
  let handle: WorkspaceVault | undefined;
  const vault = (): WorkspaceVault => {
    // Lost key rows must not read as a fresh workspace (`forWorkspace` says the same).
    if (masterKeyId === null || wrappedDek === null)
      throw new VaultError('Workspace key is missing for stored credentials');
    handle ??= createVault().fromKeyRow(tx.workspaceId, { masterKeyId, wrappedDek });
    return handle;
  };
  return {
    kind: row.kind,
    status: row.status,
    config: row.config,
    ciphertext,
    vault,
    open(): Record<string, string> {
      // Retained BYO judgment keys are historical ciphertext, never a credential source.
      if ((row.config as Record<string, unknown>).connector === 'judgment') return {};
      if (!ciphertext) return {};
      return Credentials.parse(
        JSON.parse(
          vault()
            .decrypt('connections', 'credentials_enc', connectionId, ciphertext)
            .toString('utf8'),
        ),
      );
    },
  };
}

/** The committed record, with no lock. Read-modify-write uses {@link readCredentialsForUpdate}. */
export async function readCredentials(
  tx: TenantTx,
  connectionId: string,
): Promise<Record<string, string>> {
  return (await loadCredentialRow(tx, connectionId)).open();
}

/**
 * The record, stable until this transaction ends. Waits for the vault lock and then
 * for whoever holds the row, never for a provider: a refresh holds no row across its
 * HTTP. `graph` is for a transaction that goes on to take the graph fence, which must
 * precede the row.
 */
export async function readCredentialsForUpdate(
  tx: TenantTx,
  connectionId: string,
  options: { graph?: boolean } = {},
): Promise<Record<string, string>> {
  // Vault fence shared: only excludes erasure and rotation (ADR 0053).
  await lockWorkspace(tx, 'shared');
  if (options.graph) await lockGraph(tx, 'exclusive', 'credentials.update');
  await lockCredentialRow(tx, connectionId);
  return readCredentials(tx, connectionId);
}

/**
 * For a webhook receipt: the connection row and its record, fenced against every
 * settings or credential write until the receipt commits, so the delivery is
 * stored against exactly the secret it was verified with.
 *
 * SHARE on the row and nothing else. Not {@link readCredentialsForUpdate}: the
 * vault lock and an exclusive row lock would queue every receipt behind the
 * workspace's busiest ingest. Receipts do not exclude one another, and
 * processing takes SHARE too unless the delivery rewrites the settings.
 * A writer that already holds the vault lock and has not reached the row is
 * ordered after the receipt, as it would be when waiting on the lock. Decrypting
 * reads the key row in the same statement and takes no lock, so this must not
 * be followed by anything in the transaction that takes the vault lock.
 */
export async function readCredentialsForReceipt(tx: TenantTx, connectionId: string) {
  const [connection] = await tx
    .select()
    .from(connections)
    .where(eq(connections.id, connectionId))
    .for('share');
  if (!connection) throw new ConnectionNotFoundError(connectionId);
  return { connection, credentials: await readCredentials(tx, connectionId) };
}

async function lockCredentialRow(tx: TenantTx, connectionId: string) {
  // NO KEY UPDATE, not UPDATE: foreign-key checks from rows naming this connection
  // take KEY SHARE, and they have no reason to wait for a provider.
  const [row] = await tx
    .select({
      kind: connections.kind,
      status: connections.status,
      ciphertext: connections.credentialsEnc,
      connector: sql<string | null>`${connections.config}->>'connector'`,
    })
    .from(connections)
    .where(eq(connections.id, connectionId))
    .for('no key update');
  if (!row) throw new ConnectionNotFoundError(connectionId);
  return row;
}

const SINK_CONNECTION_CHANGED =
  'Connection changed; run sink verify before sending ordinary deliveries.';

/** Called under the vault lock: a far account must be checked again after replacement. */
export async function invalidateConnectionDestinations(
  tx: TenantTx,
  connectionId: string,
): Promise<void> {
  // Vault fence shared: only excludes erasure and rotation (ADR 0053).
  await lockWorkspace(tx, 'shared');
  await tx
    .update(schema.sinks)
    .set({ verifiedAt: null, lastError: SINK_CONNECTION_CHANGED, updatedAt: new Date() })
    .where(eq(schema.sinks.connectionId, connectionId));
  const gateways = schema.gatewayServers;
  const changed = await tx
    .update(gateways)
    .set({ tokenVersion: sql`${gateways.tokenVersion} + 1` })
    .where(eq(gateways.connectionId, connectionId))
    .returning({ id: gateways.id });
  for (const gateway of changed) await expireGatewayReferences(tx, gateway.id);
}

/**
 * One refresh per connection, across processes, until this transaction ends.
 *
 * A classid of its own, keyed on the connection, and asked for by nothing but a
 * refresh, so holding it across HTTP keeps no other work waiting: unlike the row,
 * which webhook jobs, receipts and page commits all take. A hash collision between
 * two connections makes one wait its turn and costs nothing else. Taken before the
 * row by everything that takes both, and no row holder ever waits for it.
 */
export async function tryTakeRefreshMutex(tx: TenantTx, connectionId: string): Promise<boolean> {
  const { rows } = await tx.execute<{ free: boolean }>(
    sql`select pg_catalog.pg_try_advisory_xact_lock(20261106, pg_catalog.hashtext((${connectionId}::uuid)::text)) as free`,
  );
  return rows[0]?.free === true;
}

/**
 * Longer than a row can be held by a transaction that has stopped: the idle limit is
 * five minutes and keepalives find a vanished client in two. A pinned connection for
 * that long is the worst case of a save, and its slot is capped; a lost token is not.
 */
const SAVE_STATEMENT_TIMEOUT = '330s';
async function allowSaveToWait(tx: TenantTx): Promise<void> {
  await tx.execute(sql`select set_config('statement_timeout', ${SAVE_STATEMENT_TIMEOUT}, true)`);
}

/** Whether a record still holds the grant `previous` did. */
export function sameGrant(
  current: Readonly<Record<string, string>>,
  previous: Readonly<Record<string, string>>,
): boolean {
  return (
    current.access_token === previous.access_token &&
    current.refresh_token === previous.refresh_token
  );
}

/** What a token response decides; anything else in a record belongs to somebody else. */
const TOKEN_FIELDS = [
  'access_token',
  'refresh_token',
  'expires_at',
  'scope',
  'token_type',
  'instance_url',
] as const;

/**
 * Save what a provider issued, with the old refresh token already spent. This is the
 * only copy of the new one, so it waits for the row past the statement timeout, and
 * nothing is held that a row holder could be waiting on: the mutex comes before the
 * row everywhere, so no lock cycle can pass through here.
 *
 * Compare-and-swap, because the row was free during the HTTP. The same grant is still
 * stored: write the token fields onto the record as it is now, keeping any edit or
 * gateway bookkeeping made meanwhile. Anything else is a person reconnecting, and
 * theirs stands. The key is read under the row, which a rotation must take before it
 * changes the key, so it cannot go stale before this commits.
 *
 * A standard refresh stays on the same account, so neither the sinks' verification
 * nor the connection's own is spent on it. A changed Salesforce instance is an
 * endpoint replacement and needs both again, atomically with the token. A sink's
 * verification made during the HTTP compared the old record, so it is cleared here.
 */
export async function saveMintedCredentials(
  tx: TenantTx,
  connectionId: string,
  record: Record<string, string>,
  previous: Record<string, string>,
): Promise<'saved' | 'superseded'> {
  await allowSaveToWait(tx);
  await lockCredentialRow(tx, connectionId);
  const loaded = await loadCredentialRow(tx, connectionId);
  const current = loaded.open();
  // Previous first: a provider that re-issues the same tokens still set a new expiry.
  if (!sameGrant(current, previous)) return sameGrant(current, record) ? 'saved' : 'superseded'; // Saved: a lost commit landed.
  const merged = { ...current };
  for (const field of TOKEN_FIELDS) {
    const value = record[field];
    if (value === undefined) delete merged[field];
    else merged[field] = value;
  }
  // A Calendly refresh can replace the old connection-only grant with proof
  // of the account from the token exchange. A concurrent grant edit wins.
  if (
    loaded.config.connector === 'piece:calendly' &&
    current.app_owner === 'instance' &&
    current.instance_grant === previous.instance_grant &&
    record.instance_grant &&
    record.instance_grant !== previous.instance_grant
  )
    merged.instance_grant = record.instance_grant;
  const sameAccount = current.instance_url === merged.instance_url;
  await tx
    .update(connections)
    .set({
      credentialsEnc: loaded
        .vault()
        .encrypt(
          'connections',
          'credentials_enc',
          connectionId,
          Buffer.from(JSON.stringify(Credentials.parse(merged))),
        ),
      updatedAt: new Date(),
      ...(sameAccount ? {} : { lastVerifyAt: null, lastVerifyOk: null, lastVerifyDetail: null }),
    })
    .where(eq(connections.id, connectionId));
  if (!sameAccount)
    await tx
      .update(schema.sinks)
      .set({ verifiedAt: null, lastError: SINK_CONNECTION_CHANGED, updatedAt: new Date() })
      .where(eq(schema.sinks.connectionId, connectionId));
  readBases.get(tx)?.delete(connectionId);
  return 'saved';
}

/**
 * The same save after the refresh's own transaction failed: a killed backend, an
 * idle-in-transaction limit, a lost commit. That released the mutex, so this waits
 * for any refresh that has started since before it compares.
 *
 * Such a refresh read the old record and sent the old token, which a rotating provider
 * refuses, and it then marked the connection needs_reauth. Returns true when that is
 * what happened: the status was not stopped when this refresh read it, and the record
 * has not moved, so the refused grant is the one this token just came from.
 */
export async function saveMintedAfterFailure(
  tx: TenantTx,
  connectionId: string,
  record: Record<string, string>,
  previous: Record<string, string>,
): Promise<boolean> {
  await allowSaveToWait(tx);
  await tx.execute(
    sql`select pg_catalog.pg_advisory_xact_lock(20261106, pg_catalog.hashtext((${connectionId}::uuid)::text))`,
  );
  const { status } = await lockCredentialRow(tx, connectionId);
  const refused =
    status === 'needs_reauth' && sameGrant(await readCredentials(tx, connectionId), previous);
  await saveMintedCredentials(tx, connectionId, record, previous);
  return refused;
}

/**
 * Mark a refused grant, if it is still the one that was refused: the row was free
 * during the HTTP, and a person may have reconnected. Returns false if they had.
 */
export async function grantStillStored(
  tx: TenantTx,
  connectionId: string,
  previous: Record<string, string>,
): Promise<boolean> {
  await lockCredentialRow(tx, connectionId);
  return sameGrant(await readCredentials(tx, connectionId), previous);
}

/**
 * Replaces the credential record, in the caller's tenant transaction.
 *
 * A new record clears the connection's last verification, because a different
 * key may not reach what the old one did. `preserveConnectionVerification` is
 * for the writes that are not a different key: an OAuth refresh on the same
 * account, which the token client makes every hour or so, and the webhook
 * gateway's own bookkeeping. Clearing on those would report a working
 * connection as never verified — `get_setup_status` would show its setup
 * steps again, and a migration cutover would refuse it as unverified.
 */
export async function setCredentials(
  tx: TenantTx,
  connectionId: string,
  // null clears the ciphertext. An explicit empty vault record is used by CIMD setup.
  record: Record<string, string> | null,
  options: {
    preserveSinkVerification?: boolean;
    preserveConnectionVerification?: boolean;
    /** The provider completed explicit consent, even if it returned the same token strings. */
    freshConsent?: boolean;
  } = {},
): Promise<string[]> {
  const parsed = Credentials.parse(record ?? {});
  // Vault fence shared: only excludes erasure and rotation (ADR 0053).
  await lockWorkspace(tx, 'shared');
  const row = await lockCredentialRow(tx, connectionId);
  // Compare-and-swap for a record read earlier in this transaction without the row:
  // a refresh may have spent the token it holds, so writing it back loses the grant.
  const base = readBases.get(tx)?.get(connectionId);
  if (
    base !== undefined &&
    (base === null || row.ciphertext === null
      ? base !== row.ciphertext
      : !base.equals(row.ciphertext))
  )
    throw new ConnectionConfigChangedError();
  const enrichmentChange =
    row.kind === 'enrichment' &&
    !STOPPED_STATUSES.includes(row.status) &&
    !options.preserveConnectionVerification;
  const previous =
    !options.preserveSinkVerification || enrichmentChange
      ? await readCredentials(tx, connectionId).catch(() => undefined)
      : undefined;
  if (!options.preserveSinkVerification) {
    // Replacing a record the vault can no longer open (a retired master key,
    // corrupt ciphertext) is exactly how that is recovered from, so the
    // comparison must not need the old record to decrypt. One that cannot be
    // read is not the one being written: the sinks are checked again.
    if (previous === undefined || !isDeepStrictEqual(previous, parsed))
      await invalidateConnectionDestinations(tx, connectionId);
  }
  // These include the legacy OAuth aliases read by the piece host. Removing
  // the last one also fences in-flight reads and account-wide subscriptions.
  // Routine OAuth refreshes use saveMintedCredentials.
  const sourceTokens = ['apiKey', 'access_token', 'accessToken', 'token', 'refresh_token'];
  const changedPieceGrant =
    !options.preserveConnectionVerification &&
    ['piece:youtube', 'piece:zoom', 'piece:typeform', 'piece:calendly'].includes(
      row.connector ?? '',
    ) &&
    (options.freshConsent === true ||
      sourceTokens.some((name) => previous?.[name] !== parsed[name]));
  const startsNewWalk = changedPieceGrant && sourceTokens.some((name) => parsed[name]);
  if (changedPieceGrant) {
    // Preserve completed ingestion/effects and the stopped grant's cleanup
    // metadata. Fresh credentials enumerate parents and establish new hooks.
    const store = schema.pieceStore;
    if (startsNewWalk)
      await tx
        .update(store)
        .set({ value: null })
        .where(
          and(
            eq(store.connectionId, connectionId),
            or(
              inArray(store.key, [
                'ocmgr:cursor',
                'ocmgr:since',
                'ocmgr:cycleStart',
                'ocmgr:webhook',
              ]),
              like(store.key, 'ocmgr:cursor:%'),
              like(store.key, 'ocmgr:due:%'),
            ),
          ),
        );
    if (row.connector === 'piece:typeform') {
      const key = and(eq(store.connectionId, connectionId), eq(store.key, TYPEFORM_ALL_STATE));
      const [previousState] = await tx.select({ value: store.value }).from(store).where(key);
      if (previousState)
        await tx
          .update(store)
          .set({ value: typeformStateAfterRegrant(previousState.value) })
          .where(key);
    }
    await tx
      .update(schema.pieceStates)
      .set({ revision: sql`revision + 1` })
      .where(eq(schema.pieceStates.connectionId, connectionId));
  }
  const names = Object.keys(parsed).sort();
  // Vault fence shared (or held exclusive): only excludes erasure and rotation (ADR 0053).
  const ciphertext =
    record !== null
      ? (await createVault().forWorkspace(tx)).encrypt(
          'connections',
          'credentials_enc',
          connectionId,
          Buffer.from(JSON.stringify(parsed)),
        )
      : null;
  await tx
    .update(connections)
    .set({
      credentialsEnc: ciphertext,
      ...(changedPieceGrant
        ? { routingScopeGeneration: sql`${connections.routingScopeGeneration} + 1` }
        : {}),
      // Keep the stopped connection's recorded position until it gains a new grant.
      ...(startsNewWalk ? { backfillCursor: null, cursorRunId: null } : {}),
      updatedAt: new Date(),
      ...(options.preserveConnectionVerification
        ? {}
        : { lastVerifyAt: null, lastVerifyOk: null, lastVerifyDetail: null }),
    })
    .where(eq(connections.id, connectionId));
  rememberRead(tx, connectionId, ciphertext);
  // A first key or an explicit replacement can make an active fallback usable.
  // Refreshing the same OAuth grant must not turn durable holds into polling.
  if (enrichmentChange && record !== null && !isDeepStrictEqual(previous, parsed))
    await releaseEnrichmentHolds(tx);
  return names;
}
