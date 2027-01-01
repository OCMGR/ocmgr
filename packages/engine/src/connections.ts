import { usesDiscordInstanceApp } from '@ocmgr/connector-discord';
import { assertComparableConfig, checkExpected, type Expected } from '@ocmgr/core';
import { parseConnectorConfig, storedConnectorSettings } from './connector-config.js';
import { assertConnectionEgress } from './egress.js';
import { editEnrichmentCredentials, enrichmentSignInAfterEdit } from './enrichment-credentials.js';
import { ConnectionUpdateValidation } from './query-enums.js';
import { initialSetupCredentials } from './setup-credentials.js';
import { assertUrlSecret } from './url-secret.js';

/**
 * Changing a connection's config after it exists.
 *
 * `connection verify` on the Slack API connector asks the caller to set
 * `teamId`. Updating the config keeps the cursor and ingest history intact.
 * ADR 0019's agent-first rule is that a hint has to be executable, so the hint
 * prints the command, and the update is available on all three surfaces.
 *
 * Three properties are worth stating, because they are what makes this safe to
 * hand an agent:
 *
 * 1. **It merges, it does not overwrite.** A caller that wants to set `teamId`
 *    sends `{teamId}` and keeps the rest. `--replace` is the deliberate other
 *    thing, and it is a flag rather than the default because a config sent by a
 *    caller who thought it was merging would silently drop the channel list.
 * 2. **The connector's own schema validates the result**, the same schema
 *    `connection create` parses with (AGENTS.md ground rule 4). So a config
 *    cannot be updated into a shape the connector will fail on at ingest time,
 *    hours later, in a cron.
 * 3. **Secrets are refused rather than stripped.** The schemas have no place
 *    for a token, so Zod would drop one in silence and the caller would believe
 *    a credential was stored. Say so at the point of the mistake instead.
 */

import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { usesOAuthInstanceApp } from '@ocmgr/connector-oauth';
import {
  type Actor,
  authenticatesByUrlSecret,
  type Connector,
  CRM_CLEAR_MODE_KEY,
  instanceKeysOf,
  isSchemeDowngrade,
  sameInstanceValue,
} from '@ocmgr/core';
import { lockWorkspace as lockGraph, schema, type TenantTx } from '@ocmgr/db';
import { SEGMENT_NO_DELETION_TOKEN, s3Partition } from '@ocmgr/pieces-host';
import { lockWorkspace } from '@ocmgr/vault';
import { and, eq, exists, inArray, or, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { agentPrivacyMode } from './agent-privacy.js';
import { isProvenanceConnection } from './carriers.js';
import { connectionActivated, connectionNeedsReauth } from './connection-activation.js';
import {
  CredentialPatch,
  invalidateConnectionDestinations,
  NOT_A_KEY,
  readCredentials,
  setCredentials,
} from './credentials.js';
import { crmClearsRetract, queueCrmClearRebuild } from './crm-field-states.js';
import { auditDecision } from './decision-audit.js';
import { releaseEnrichmentHolds } from './enrichment-holds.js';
import {
  ConnectionConfigChangedError,
  ConnectionNeedsReconnectError,
  ConnectionNotFoundError,
  ConnectionSchemeDowngradeError,
  ConnectionScopeChangeError,
  ManualConnectionError,
  MigrationStateError,
  PathOutsideImportRootError,
  RequestRefusedError,
  SecretInConfigError,
  UnknownConnectorError,
} from './errors.js';
import { readPieceStore, writePieceStore } from './piece-store.js';
import { wakeFailingPresence } from './presence-wake.js';
import { possibleSinkCopy } from './sinks/copy-evidence.js';
import { assertConnectionKeepsTablesApart, releaseSharedTableHolds } from './sinks/shared-table.js';

const { connections } = schema;

// Record-valued settings merge recursively. Arrays and scalar values
// remain whole. An absent optional setting reads as null.
function namedSettings(keys: unknown, current: unknown, raw: unknown): unknown {
  if (!isPlainObject(keys) || !isPlainObject(current)) return current ?? null;
  return Object.fromEntries(
    Object.keys(keys).map((key) => [
      key,
      // A null copied from an absent setting guards absence, even when
      // today's connector schema would inject a non-null default.
      keys[key] === null && (!isPlainObject(raw) || !Object.hasOwn(raw, key))
        ? null
        : namedSettings(
            keys[key],
            Object.hasOwn(current, key) ? current[key] : null,
            isPlainObject(raw) ? raw[key] : undefined,
          ),
    ]),
  );
}

function credentialInputs(connector: Connector) {
  const declared = connector.setup.inputs
    .filter((i) => i.kind === 'secret')
    .map((i) => ({ name: i.name, env: i.env ?? null }));
  if (connector.setup.auth?.kind === 'oauth2')
    declared.push({ name: 'clientId', env: null }, { name: 'clientSecret', env: null });
  return declared;
}

/** The credential inputs this config names, if any. */
export function secretsInConfig(
  connector: Connector,
  config: Record<string, unknown>,
): { name: string; env: string | null }[] {
  return credentialInputs(connector).filter((i) => Object.hasOwn(config, i.name));
}

// Use declared names, independent of whether this connection holds a credential.
export function assertComparableConnectionConfig(connector: Connector, config: unknown) {
  if (!isPlainObject(config) || Object.keys(config).some((key) => key.startsWith('_')))
    throw new RequestRefusedError('FORBIDDEN', 'Cannot compare sensitive configuration.');
  const names = new Set([
    ...credentialInputs(connector).map((i) => i.name),
    ...(connector.setup.ownApp?.inputs ?? []).filter((i) => i.kind === 'secret').map((i) => i.name),
    connector.webhookSecretKey ?? 'secret',
    connector.webhookUrlSecretKey ?? 'secret',
    'webhookSigningKey',
    'hookdeckState',
    'hookdeckDeliveryToken',
  ]);
  assertComparableConfig(config, names);
}

/**
 * Refuse a credential no part of this source reads, such as a misspelt
 * `api_key`: stored, it is reported as held while the source still has none.
 * OAuth sources are left out, because a provider's grant decides those names.
 */
function assertKnownCredentials(
  connector: Connector,
  credentials: z.infer<typeof CredentialPatch> | undefined,
  stored: Record<string, string> = {},
): void {
  if (connector.setup.auth?.kind === 'oauth2') return;
  const declared = [...connector.setup.inputs, ...(connector.setup.ownApp?.inputs ?? [])]
    .filter((input) => input.kind === 'secret')
    .map((input) => input.name);
  if (declared.length === 0) return;
  const known = new Set([
    ...declared,
    // `secret` is the webhook secret where a source names no other.
    connector.webhookSecretKey ?? 'secret',
    // Stored by the webhook set-up beside the source's own.
    'hookdeckState',
    'hookdeckDeliveryToken',
  ]);
  const unknown = Object.entries(credentials ?? {})
    .filter(([name, value]) => value !== null && !known.has(name) && !Object.hasOwn(stored, name))
    .map(([name]) => name);
  if (unknown.length > 0)
    throw new RequestRefusedError(
      'USAGE',
      `credentials: ${connector.name} does not use ${unknown.join(', ')}. Nothing was stored.`,
      `It takes ${[...new Set(declared)].join(', ')}.`,
    );
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function mergeConfig(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (NOT_A_KEY.has(key)) continue;
    if (value === null) {
      delete out[key];
      continue;
    }
    const current = out[key];
    // An object with nothing to merge into goes through too, so a nested null
    // means the same whether or not the stored config already had the object.
    out[key] = isPlainObject(value)
      ? mergeConfig(isPlainObject(current) ? current : {}, value)
      : value;
  }
  return out;
}

export interface UpdateConnectionInput {
  expected?: Expected | undefined;
  agentChannel?: boolean;
  status?: 'active' | 'paused';
  /** Prepared outside the transaction, then checked against the locked row. */
  preparation?: { before: Record<string, unknown>; config: Record<string, unknown> };
  connectionId: string;
  /** Merge named values into the encrypted record; null removes one stored input. */
  credentials?: z.infer<typeof CredentialPatch>;
  /** The keys to merge in — or, with `replace`, the whole config. */
  config: Record<string, unknown>;
  /** The complete stored config last read by the caller, including engine metadata. */
  expectedConfig?: Record<string, unknown>;
  /** Replace the stored config instead of merging into it. */
  replace?: boolean;
  /**
   * The connector for a stored row. Injected, as `runBackfill` takes its
   * connector: the registry knows about every connector package, and the engine
   * deliberately does not.
   */
  connectorFor: (row: { kind: string; config: Record<string, unknown> }) => Connector | undefined;
  now?: () => Date;
  /** Who changed it, for the `connection.updated` audit row; the system when absent. */
  actor?: Actor;
}

export interface UpdateConnectionResult {
  status: string;
  id: string;
  kind: string;
  connector: string;
  name: string;
  /** The stored config as it now is, after the connector's schema parsed it. */
  config: Record<string, unknown>;
  previousConfig: Record<string, unknown>;
  /** Top-level keys whose value changed, added or removed. Empty means a no-op. */
  changed: string[];
  credentials?: string[];
  changedCredentials?: string[];
}

/** Keys whose value differs between two configs, added and removed included. */
function changedKeys(before: Record<string, unknown>, after: Record<string, unknown>): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys].filter((k) => !isDeepStrictEqual(before[k], after[k])).sort();
}

export interface CreateConnectionInput {
  agentChannel?: boolean;
  kind: string;
  name?: string;
  config: Record<string, unknown>;
  credentials?: Record<string, string>;
  /** Validated and prepared before opening the write transaction. */
  preparation?: Record<string, unknown>;
  /** Who made it, for the `connection.created` audit row; the system when absent. */
  actor?: Actor;
}

export interface ConnectionPathPolicy {
  importRoot?: string;
  workspaceId?: string;
}

/** Resolve existing ancestors too: a not-yet-uploaded file can sit below a symlink. */
async function realPathWithMissingTail(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    // A dangling symlink is not a missing upload directory. Fail closed.
    const entry = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (entry?.isSymbolicLink() || dirname(path) === path) throw err;
    return resolve(await realPathWithMissingTail(dirname(path)), basename(path));
  }
}

/**
 * A file a served call names: inside `importRoot/workspaceId` when a root is set, else as
 * given. Returns the resolved path to open, so a `..` or a symlink cannot
 * reach past the check.
 */
export async function resolveImportPath(
  path: string,
  importRoot?: string,
  workspaceId?: string,
): Promise<string> {
  if (importRoot === undefined) return path;
  let boundary = importRoot;
  try {
    if (
      !workspaceId ||
      workspaceId === '.' ||
      workspaceId === '..' ||
      !/^[a-zA-Z0-9_-]+$/.test(workspaceId)
    )
      throw new PathOutsideImportRootError(boundary);
    boundary = resolve(importRoot, workspaceId);
    const base = await realPathWithMissingTail(resolve(importRoot));
    const scoped = resolve(base, workspaceId);
    const root = await realPathWithMissingTail(scoped);
    // The workspace directory itself must not alias another workspace.
    if (root !== scoped) throw new PathOutsideImportRootError(boundary);
    const target = await realPathWithMissingTail(resolve(path));
    const inside = relative(root, target);
    if (!inside || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside))
      throw new PathOutsideImportRootError(boundary);
    return target;
  } catch {
    // Filesystem errors can name the symlink's target. Only name the import root.
    throw new PathOutsideImportRootError(boundary);
  }
}

/** The import root `serve` and `worker` hand served and queued calls. */
export function servedImportRoot(env: NodeJS.ProcessEnv = process.env): string {
  return env.OCMGR_IMPORT_DIR ?? join(env.OCMGR_DATA_DIR ?? '/data', 'imports');
}

/**
 * A terminal may import any path, but a queued or served run of the same
 * connection may not. Says so at `connection verify`, before the first queued
 * run fails, rather than leaving a green verify beside a red run.
 */
export async function servedImportPathWarning(
  connectorName: string,
  config: Record<string, unknown>,
  workspaceId: string,
  connectionId: string,
  importRoot: string = servedImportRoot(),
): Promise<string | undefined> {
  if (!['csv', 'slack-export'].includes(connectorName)) return undefined;
  if (typeof config.path !== 'string' || config.path === '') return undefined;
  try {
    await resolveImportPath(config.path, importRoot, workspaceId);
    return undefined;
  } catch (err) {
    if (!(err instanceof PathOutsideImportRootError)) throw err;
    const directory = resolve(importRoot, workspaceId);
    return `This path is outside ${directory}, the only directory queued and served imports read (the web app, REST, MCP, a queued import and scheduled runs), so those runs will fail. Move the file into ${directory} and run \`ocmgr connection update ${connectionId} --config '{"path":"${directory}/<file>"}'\`, or import it with \`ocmgr ingest ${connectionId}\` at a terminal.`;
  }
}

// CSV mapping discovery opens every YAML entry, including links inside the directory.
export async function resolveImportCatalogue(
  dir: string,
  importRoot?: string,
  workspaceId?: string,
): Promise<string> {
  const directory = await resolveImportPath(dir, importRoot, workspaceId);
  if (importRoot === undefined) return directory;
  const entries = await readdir(directory, { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw new PathOutsideImportRootError(resolve(importRoot, workspaceId ?? ''));
    },
  );
  for (const entry of entries) {
    if (entry.name === 'role-addresses.yaml' || !/\.ya?ml$/.test(entry.name) || entry.isFile())
      continue;
    if (entry.isSymbolicLink()) {
      const file = await resolveImportPath(resolve(directory, entry.name), importRoot, workspaceId);
      if ((await stat(file).catch(() => null))?.isFile()) continue;
    }
    throw new PathOutsideImportRootError(resolve(importRoot, workspaceId ?? ''));
  }
  return directory;
}

/**
 * A browser-upload export has no file for a run to read. Refused before a run
 * exists: reaching the connector would fail the run, mark a healthy source
 * `error` and emit `connection.unhealthy`.
 */
export function assertSourceFileToRead(config: Record<string, unknown>): void {
  if (config.connector === 'slack-export' && config.browserUpload === true && !config.path)
    throw new RequestRefusedError(
      'USAGE',
      'This Slack export connection imports ZIPs uploaded in the browser, so there is nothing to run. Upload the ZIP on its page, or send batches with `import_slack_export_batch` (CLI: `ocmgr slack-export import`).',
    );
  if (config.connector === 'csv' && config.browserUpload === true && !config.path)
    throw new RequestRefusedError(
      'USAGE',
      'This CSV source imports files uploaded in the browser, so there is nothing to run. Upload the file on its page, or send batches with `import_csv_batch` (CLI: `ocmgr csv import`).',
    );
}

export async function checkConnectionPaths(
  connector: Connector,
  config: Record<string, unknown>,
  pathPolicy: ConnectionPathPolicy = {},
): Promise<Record<string, unknown>> {
  await assertConnectionEgress(config);
  const checked = { ...config };
  if (pathPolicy.importRoot !== undefined) {
    for (const input of connector.setup.inputs) {
      if (input.kind !== 'path' || typeof config[input.name] !== 'string') continue;
      const check = input.name === 'catalogueDir' ? resolveImportCatalogue : resolveImportPath;
      checked[input.name] = await check(
        config[input.name] as string,
        pathPolicy.importRoot,
        pathPolicy.workspaceId,
      );
    }
  }
  if (typeof checked.path === 'string' && ['csv', 'slack-export'].includes(connector.name)) {
    const root =
      (pathPolicy.importRoot === undefined
        ? undefined
        : resolve(pathPolicy.importRoot, pathPolicy.workspaceId ?? '')) ?? servedImportRoot();
    const target = await realPathWithMissingTail(resolve(checked.path));
    if (target === (await realPathWithMissingTail(resolve(root))))
      throw new PathOutsideImportRootError(root);
    const info = await stat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (info && !info.isFile() && !(connector.name === 'csv' && info.isDirectory()))
      throw new RequestRefusedError(
        'USAGE',
        'Import paths must name a regular file or a CSV export folder.',
      );
  }
  return checked;
}

async function prepareSettings(
  connector: Connector,
  config: Record<string, unknown>,
  previous?: Record<string, unknown>,
  patch?: Readonly<Record<string, unknown>>,
  pathPolicy: ConnectionPathPolicy = {},
) {
  const secrets = secretsInConfig(connector, config);
  if (secrets.length) throw new SecretInConfigError(secrets);
  const validated = parseConnectorConfig(connector, config);
  const checked = await checkConnectionPaths(connector, validated, pathPolicy);
  return connector.prepareConfig ? connector.prepareConfig(checked, previous, patch) : checked;
}

export async function prepareConnectionCreate(
  input: CreateConnectionInput,
  connector: Connector,
  pathPolicy: ConnectionPathPolicy = {},
) {
  const secrets = secretsInConfig(connector, input.config);
  if (secrets.length) throw new SecretInConfigError(secrets);
  // Calendly identifies the account in the consent response. Only a configured
  // instance app can defer the personal-token lookup until that callback.
  const credentials = input.credentials ?? {};
  const pendingCalendly =
    connector.name === 'piece:calendly' &&
    !credentials.access_token &&
    !credentials.accessToken &&
    usesOAuthInstanceApp(connector.name, input.config, credentials);
  const pendingDiscord =
    connector.name === 'discord' && usesDiscordInstanceApp(input.config, credentials);
  const config =
    pendingCalendly || pendingDiscord
      ? { ...input.config, app: 'instance' }
      : connector.resolveSetup
        ? await connector.resolveSetup(input.config, credentials)
        : input.config;
  return {
    ...input,
    config,
    preparation: await prepareSettings(connector, config, undefined, undefined, pathPolicy),
  };
}

/**
 * An enrichment connection is a destination as soon as it is created.
 * Other connections become destinations when a sink or gateway refers to them.
 * Check before preparing agent input and again under the write locks.
 */
export async function assertAgentConnectionWrite(
  tx: TenantTx,
  connectionId?: string,
): Promise<void> {
  const mode = await agentPrivacyMode(tx);
  if (mode === 'standard') return;
  if (connectionId === undefined)
    throw new RequestRefusedError(
      'FORBIDDEN',
      `Agent privacy is ${mode} in this workspace: create_connection would add an enrichment destination for community data. Change it in Settings, at a terminal, or with an integration key or session.`,
    );
  const [destination] = await tx
    .select({ id: connections.id })
    .from(connections)
    .where(
      and(
        eq(connections.id, connectionId),
        or(
          eq(connections.kind, 'enrichment'),
          exists(
            tx
              .select({ one: sql`1` })
              .from(schema.sinks)
              .where(eq(schema.sinks.connectionId, connections.id)),
          ),
          exists(
            tx
              .select({ one: sql`1` })
              .from(schema.gatewayServers)
              .where(eq(schema.gatewayServers.connectionId, connections.id)),
          ),
        ),
      ),
    )
    .limit(1);
  if (destination)
    throw new RequestRefusedError(
      'FORBIDDEN',
      `Agent privacy is ${mode} in this workspace: update_connection would retarget a connection that sinks, gateway servers or enrichment send community data through. Change it in Settings, at a terminal, or with an integration key or session.`,
    );
}

// Both preparation and the transaction may check a whole-config snapshot.
// Refuse sensitive guesses before either comparison, even if both guards were supplied.
function connectorForUpdate(
  input: UpdateConnectionInput,
  row: { id: string; kind: string; name: string; config: Record<string, unknown> },
) {
  // Saving settings stores a connector, which would turn every added fact on
  // this connection into an account.
  if (isProvenanceConnection(row))
    throw new RequestRefusedError(
      'USAGE',
      'This connection holds facts added to members. It has no settings to change.',
    );
  const connector = input.connectorFor(row);
  if (connector && input.expected?.config !== undefined)
    assertComparableConnectionConfig(connector, input.expected.config);
  if (input.expectedConfig && !isDeepStrictEqual(row.config, input.expectedConfig))
    throw new ConnectionConfigChangedError();
  if (!connector) throw new UnknownConnectorError(row.id, row.kind);
  return connector;
}

/** Read a snapshot, release its transaction, then inspect external files. */
export async function prepareConnectionUpdate(
  run: <T>(fn: (tx: TenantTx) => Promise<T>) => Promise<T>,
  input: UpdateConnectionInput,
  pathPolicy: ConnectionPathPolicy = {},
): Promise<UpdateConnectionInput> {
  const row = await run(async (tx) => {
    const [row] = await tx
      .select({
        id: connections.id,
        kind: connections.kind,
        name: connections.name,
        config: connections.config,
      })
      .from(connections)
      .where(eq(connections.id, input.connectionId))
      .limit(1);
    if (!row) throw new ConnectionNotFoundError(input.connectionId);
    return row;
  });
  const connector = connectorForUpdate(input, row);
  // Connectors with no preparation or remote paths retain their single-transaction merge semantics.
  if (
    !connector.prepareConfig &&
    (pathPolicy.importRoot === undefined ||
      !connector.setup.inputs.some((input) => input.kind === 'path'))
  )
    return input;
  const merged = input.replace
    ? { ...input.config }
    : mergeConfig(storedConnectorSettings(row.config), input.config);
  return {
    ...input,
    preparation: {
      before: row.config,
      config: await prepareSettings(
        connector,
        merged,
        input.replace ? undefined : storedConnectorSettings(row.config),
        input.replace ? undefined : input.config,
        pathPolicy,
      ),
    },
  };
}

function preparedSettings(
  connector: Connector,
  validated: Record<string, unknown>,
  prepared?: Record<string, unknown>,
) {
  if (prepared) return parseConnectorConfig(connector, prepared);
  if (connector.prepareConfig)
    throw new Error('Prepare connection settings before opening the tenant transaction.');
  return validated;
}

const postHogOrigin = (host: unknown) =>
  typeof host === 'string' ? (URL.parse(host)?.origin ?? host) : undefined;

/**
 * Merge (or replace) one connection's config and store the result.
 *
 * Validate DNS against an unlocked snapshot. Under the vault → graph → row
 * locks, refuse a changed snapshot before applying any writes.
 */
export async function updateConnection(
  tx: TenantTx,
  input: UpdateConnectionInput,
): Promise<UpdateConnectionResult> {
  ConnectionUpdateValidation.parse(input);
  // DNS can take seconds. Validate the proposed URL without holding vault,
  // graph or row locks, then refuse a stale snapshot after taking the fences.
  // Runtime fetches still resolve and pin DNS through the egress policy.
  const [snapshot] = await tx
    .select({
      id: connections.id,
      kind: connections.kind,
      name: connections.name,
      config: connections.config,
    })
    .from(connections)
    .where(eq(connections.id, input.connectionId))
    .limit(1);
  if (!snapshot) throw new ConnectionNotFoundError(input.connectionId);
  const candidateConnector = connectorForUpdate(input, snapshot);
  const candidateSecrets = secretsInConfig(candidateConnector, input.config);
  if (candidateSecrets.length > 0) throw new SecretInConfigError(candidateSecrets);
  const candidate = parseConnectorConfig(
    candidateConnector,
    input.replace === true
      ? { ...input.config }
      : mergeConfig(storedConnectorSettings(snapshot.config), input.config),
  );
  await assertConnectionEgress(candidate);
  // Vault fence shared: only excludes erasure and rotation (ADR 0053).
  await lockWorkspace(tx, 'shared');
  await lockGraph(tx, 'exclusive', 'connection.update');
  const [row] = await tx
    .select({
      id: connections.id,
      kind: connections.kind,
      name: connections.name,
      config: connections.config,
      status: connections.status,
    })
    .from(connections)
    .where(eq(connections.id, input.connectionId))
    .limit(1)
    .for('update');
  if (row === undefined) throw new ConnectionNotFoundError(input.connectionId);
  // Privacy changes take the graph lock. A new destination reference must also
  // wait for our connection row lock, so this check covers the committed write.
  if (input.agentChannel) await assertAgentConnectionWrite(tx, row.id);
  if (input.expected) {
    const config = input.expected.config;
    const stored = storedConnectorSettings(row.config);
    checkExpected(
      input.expected,
      row,
      ['config.channels', 'config.categories', 'config.repos', 'config.spaceIds', 'config.tags'],
      (key, value) => {
        if (key !== 'config' || !config) return value;
        // Apply the connector's defaults/transforms to both snapshots. Never
        // return a validator error for a guess (it could quote the value).
        const raw = value as Expected;
        let normalized: Expected;
        try {
          normalized = parseConnectorConfig(candidateConnector, {
            ...stored,
            ...storedConnectorSettings(raw),
          });
        } catch {
          // Old configs can predate today's validation rules.
          normalized = raw;
        }
        return namedSettings(config, { ...raw, ...normalized }, raw);
      },
    );
  }
  if (row.kind !== snapshot.kind || !isDeepStrictEqual(row.config, snapshot.config))
    throw new ConnectionConfigChangedError();
  // Only a reconnect, an OAuth completion or a verify that reached the source
  // may make a connection that cannot authenticate active: those paths prove
  // the credential works. A status edit proves nothing, and `active` here would
  // release every held sink write, routing card and inbound receipt against a
  // dead credential. Pausing one is refused for the same reason: its resume
  // would be that edit.
  if (
    input.status !== undefined &&
    input.status !== row.status &&
    (row.status === 'needs_reauth' || row.status === 'disconnected') &&
    (input.status === 'active' || input.status === 'paused')
  )
    throw new ConnectionNeedsReconnectError(
      row.id,
      row.status,
      input.status === 'active' ? 'resume' : 'pause',
      typeof row.config.connector === 'string' ? row.config.connector : row.kind,
    );

  if (input.preparation && !isDeepStrictEqual(row.config, input.preparation.before))
    throw new ConnectionConfigChangedError();
  const { now } = input;
  const connector = input.connectorFor(row);
  if (connector === undefined) throw new UnknownConnectorError(row.id, row.kind);

  const secrets = secretsInConfig(connector, input.config);
  if (secrets.length > 0) throw new SecretInConfigError(secrets);

  const before = row.config;
  // The stored selector belongs to the engine, not the connector's strict config.
  // Strip only that persisted metadata before merging; caller-supplied unknown
  // keys must still reach schema validation and be refused. Keep the original
  // selector on merge and replace: updates cannot switch connector implementations.
  const storedConnector = before.connector;
  const baseConfig = storedConnectorSettings(before);
  const merged =
    input.replace === true ? { ...input.config } : mergeConfig(baseConfig, input.config);
  const validated = parseConnectorConfig(connector, merged);
  const refusal = connector.configUpdateRefusal?.(baseConfig, validated);
  if (refusal) throw new RequestRefusedError('USAGE', refusal);
  // Datum creates the source for activity added by hand. Turning a push source
  // into it would close the push source's webhook and pass its Verify.
  if (
    connector.name === 'generic' &&
    (baseConfig.manual === true) !== ((validated as { manual?: unknown }).manual === true)
  )
    throw new RequestRefusedError(
      'USAGE',
      'manual: a source cannot be switched between Push API and activity added by hand.',
    );
  const urlSecretKey = connector.webhookUrlSecretKey ?? 'secret';
  assertUrlSecret(connector, validated, input.credentials?.[urlSecretKey]);
  // A config change that makes the stored secret the URL's only proof (a
  // generic source switched to `signature.algorithm: none`) is held to the
  // same floor as storing a short one.
  if (
    input.credentials?.[urlSecretKey] === undefined &&
    authenticatesByUrlSecret(connector, validated) &&
    !authenticatesByUrlSecret(connector, storedConnectorSettings(before))
  )
    assertUrlSecret(connector, validated, (await readCredentials(tx, row.id))[urlSecretKey]);
  const parsed = preparedSettings(connector, validated, input.preparation?.config);
  const connectorName = typeof storedConnector === 'string' ? storedConnector : connector.name;
  const after = {
    ...parsed,
    connector: connectorName,
    ...(before._reauthPriorStatus === undefined
      ? {}
      : { _reauthPriorStatus: before._reauthPriorStatus }),
  };
  if (connector.identityScopeKeys) {
    // Account IDs and feed checkpoints belong to one provider population.
    const previousConfig = parseConnectorConfig(connector, baseConfig);
    // An instance key is compared as the erasure scope compares it, so a
    // respelling of the same forum (https, `www.`, a default port, a trailing
    // slash) is not a repoint, and nothing the scope reads as another forum
    // passes here.
    // A pinnable key may be set once on a connection that had none: pinning
    // HubSpot's portal id after connecting names the population the token
    // already reads. Changing or clearing a set one is refused.
    const pinnable = new Set(connector.identityScopePinKeys ?? []);
    const changedScope = connector.identityScopeKeys.find(
      (key) =>
        !(pinnable.has(key) && (previousConfig[key] ?? null) === null) &&
        !sameInstanceValue(connectorName, key, previousConfig[key], parsed[key]),
    );
    if (changedScope) throw new ConnectionScopeChangeError(changedScope, connectorName);
    // The same instance, but no longer over TLS: refused on an existing
    // connection, whose credentials were being sent over https.
    const downgraded = instanceKeysOf(connectorName).find((key) =>
      isSchemeDowngrade(previousConfig[key], parsed[key]),
    );
    if (downgraded) throw new ConnectionSchemeDowngradeError(downgraded);
  }
  // As for a moved enrichment source: a key given for one server is typed again
  // for another. A us/eu change stays on PostHog's own hosts and keeps the keys.
  if (
    connectorName === 'posthog-analytics' &&
    postHogOrigin(before.host) !== postHogOrigin(parsed.host) &&
    !(input.credentials?.projectApiKey && input.credentials.personalApiKey)
  )
    throw new RequestRefusedError(
      'USAGE',
      'Changing the PostHog host requires both API keys again. Create a new connection for the new host, or send projectApiKey and personalApiKey with this change.',
    );
  if (connectorName === 'commonroom' && parsed.sourceWorkspace !== before.sourceWorkspace) {
    const [bound] = await tx
      .select({ id: schema.migrationRuns.id })
      .from(schema.migrationRuns)
      .where(eq(schema.migrationRuns.connectionId, row.id))
      .limit(1);
    if (bound)
      throw new MigrationStateError(
        'CONFLICT',
        'This connection is permanently bound to its migrated Common Room workspace. Create a separate connection for a different room.',
      );
  }
  if (connector.durableState) {
    // A manual Circle page can already be queued for next month. Let the
    // worker release that exact request even when automatic polling is off.
    const raised =
      connectorName === 'circle' &&
      typeof before.monthlyRequestBudget === 'number' &&
      typeof parsed.monthlyRequestBudget === 'number' &&
      parsed.monthlyRequestBudget > before.monthlyRequestBudget;
    await tx
      .insert(schema.pieceStates)
      .values({ connectionId: row.id, releaseBudgetHolds: raised })
      .onConflictDoUpdate({
        target: [schema.pieceStates.workspaceId, schema.pieceStates.connectionId],
        set: {
          nextPollAt: now?.() ?? new Date(),
          ...(connectorName.startsWith('piece:') &&
          (Object.keys(input.credentials ?? {}).length || changedKeys(before, after).length)
            ? { lastError: null }
            : {}),
          ...(raised ? { releaseBudgetHolds: true } : {}),
        },
      });
  }

  if (connectorName === 'gradual' && baseConfig.baseUrl !== parsed.baseUrl) {
    // Legacy webhook-only connections never wrote Gradual's community pin.
    // Capture the old spelling before accepting an equivalent URL edit: the
    // literal host is part of every account and activity ID. Scope/downgrade
    // checks above have already refused repoints, and this state write shares
    // the config transaction and revision fence with ingestion. Existing feed
    // checkpoints (including an older spelling) remain authoritative.
    const saved = await readPieceStore(tx, row.id);
    if (saved.store['gradual:feeds'] === undefined)
      await writePieceStore(tx, row.id, saved.revision, {
        ...saved.store,
        'gradual:feeds': { community: baseConfig.baseUrl, feeds: {} },
      });
  }

  // A warehouse connection's members and organisation sinks must not be put
  // back in one table by an edit.
  await assertConnectionKeepsTablesApart(tx, row.id, before, after);

  // The graph fence serializes this check with delivery claims. An attempted
  // PUT may already exist even after a lost acknowledgement. Archived sinks
  // still owe erasure, and all their historical keys use this same address.
  if (
    connectorName === 'piece:s3' &&
    (before.bucket !== parsed.bucket ||
      (before.prefix ?? 'ocmgr') !== (parsed.prefix ?? 'ocmgr') ||
      s3Partition(before.region) !== s3Partition(parsed.region))
  ) {
    const copies = await tx.execute(sql`select 1 from sink_deliveries d
      join sinks s on s.id = d.sink_id and s.workspace_id = d.workspace_id
      where s.connection_id = ${row.id}::uuid and ${possibleSinkCopy('d')} limit 1`);
    if (copies.rows.length)
      throw new RequestRefusedError(
        'CONFLICT',
        'Earlier S3 exports need the original bucket and prefix in the same AWS partition for erasure. Use a new connection for a different destination.',
      );
  }

  await tx
    .update(connections)
    .set({
      config: after,
      ...(input.status === undefined ? {} : { status: input.status }),
      updatedAt: now?.() ?? new Date(),
      // How reads are projected says nothing about whether the source still answers.
      ...(changedKeys(before, after).some((key) => key !== CRM_CLEAR_MODE_KEY)
        ? { lastVerifyAt: null, lastVerifyOk: null, lastVerifyDetail: null }
        : {}),
    })
    .where(eq(connections.id, row.id));

  // `hubspotProperties` only says which HubSpot properties a read maps, and
  // `crmClears` only how those reads are projected, so an edit to them alone
  // leaves everything a sink verified intact (hubspot.ts, crm-field-states.ts).
  if (
    changedKeys(before, after).some(
      (key) => key !== 'hubspotProperties' && key !== CRM_CLEAR_MODE_KEY,
    )
  ) {
    await invalidateConnectionDestinations(tx, row.id);
    // Organisation rows held for a shared table are looked at again: this may
    // be the `organisations_table` that splits it (and if not, they hold again).
    await releaseSharedTableHolds(tx, row.id, now?.() ?? new Date());
  }

  // Resuming releases what the stop held back (connection-activation.ts).
  if (input.status === 'active' && row.status !== 'active') await connectionActivated(tx, row.id);

  // An empty credential patch is not a request to store (or clear) a record.
  // Keep returning the current names, without encryption or verification invalidation.
  let credentials: string[] | undefined;
  let changedCredentials: string[] = [];
  let replacedOAuthApp = false;
  const sheetsModeChanged = connectorName === 'piece:google-sheets' && before.app !== parsed.app;
  const enrichment = connectorName === 'enrichment';
  let signIn: 'lost' | undefined;
  const credentialUpdate = input.credentials !== undefined || sheetsModeChanged;
  if (credentialUpdate || (enrichment && changedKeys(before, after).length)) {
    const patch = CredentialPatch.parse(input.credentials ?? {});
    const current = await readCredentials(tx, row.id);
    assertKnownCredentials(connector, patch, current);
    let next = { ...current };
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) delete next[key];
      else next[key] = value;
    }
    let grantServer: string | undefined;
    if (enrichment) {
      ({ next, grantServer } = editEnrichmentCredentials(baseConfig, parsed, current, patch));
      signIn = enrichmentSignInAfterEdit(
        parsed,
        current,
        grantServer ? { ...next, mcp_server_url: grantServer } : next,
      );
    }
    // A grant belongs to its OAuth app. Never pair the previous app's tokens
    // with a replacement client ID, regardless of whether the caller is the
    // browser, CLI or MCP. Same-app secret rotation leaves the grant intact.
    // Removing the ID counts: a later call setting a new one sees no ID to
    // compare with, so the grant has to go when the old one does.
    const grantKeys = [
      'access_token',
      'refresh_token',
      'expires_at',
      'scope',
      'token_type',
      'accessToken',
      'token',
    ];
    const zoomAppChanged = connectorName === 'piece:zoom' && current.clientId !== next.clientId;
    // Existing Sheets connections can select their own client implicitly.
    // Making that choice explicit (or returning to the default) is not a switch.
    const sameCustomerApp =
      before.app !== 'instance' &&
      parsed.app !== 'instance' &&
      current.app_owner !== 'instance' &&
      !!current.clientId;
    const sheetsAppChanged =
      connectorName === 'piece:google-sheets' &&
      ((sheetsModeChanged && !sameCustomerApp) ||
        current.clientId !== next.clientId ||
        current.app_owner !== next.app_owner);
    replacedOAuthApp =
      (zoomAppChanged || sheetsAppChanged) && grantKeys.some((key) => current[key] !== undefined);
    // A client secret belongs to its app too, granted or not.
    if (
      (zoomAppChanged || (sheetsAppChanged && current.clientId !== next.clientId)) &&
      next.clientId &&
      !patch.clientSecret &&
      (current.clientId || replacedOAuthApp)
    )
      throw new RequestRefusedError(
        'USAGE',
        `Replacing the ${connectorName === 'piece:zoom' ? 'Zoom' : 'Google Sheets'} OAuth app requires its client ID and client secret together.`,
      );
    if (replacedOAuthApp) for (const key of grantKeys) delete next[key];
    if (sheetsAppChanged) {
      // Consent must establish the new owner. Keep the spreadsheet ID: changing
      // apps must not silently provision a replacement for an existing destination.
      delete next.app_owner;
      delete next.instance_grant;
    }
    // Removing the ID takes its secret, or a later call could pair it with a new ID.
    if ((zoomAppChanged || sheetsAppChanged) && !next.clientId && !patch.clientSecret)
      delete next.clientSecret;
    changedCredentials = changedKeys(current, next);
    // An edit to an enrichment source's settings alone can remove what no longer fits them.
    if (credentialUpdate || changedCredentials.length) credentials = Object.keys(next).sort();
    // Bind a legacy grant before losing its server, after counting the caller's edits.
    if (grantServer) next.mcp_server_url = grantServer;
    // Stop before setCredentials can wake automatic requests for a changed grant.
    if (signIn === 'lost' && row.status !== 'disconnected') await connectionNeedsReauth(tx, row.id);
    if (credentials && changedCredentials.length)
      await setCredentials(tx, row.id, credentials.length ? next : null);
    else if (grantServer)
      await setCredentials(tx, row.id, next, {
        preserveConnectionVerification: true,
        preserveSinkVerification: true,
      });
    if (connectorName === 'segment' && Object.keys(patch).length && next.publicApiToken?.trim()) {
      // Cleanup remains due even while ordinary writes wait for sink verification.
      const { sinkDeliveries, sinks } = schema;
      await tx
        .update(sinkDeliveries)
        .set({ nextAttemptAt: null, lastError: null, updatedAt: now?.() ?? new Date() })
        .where(
          and(
            eq(sinkDeliveries.status, 'pending'),
            eq(sinkDeliveries.lastError, SEGMENT_NO_DELETION_TOKEN),
            inArray(
              sinkDeliveries.sinkId,
              tx.select({ id: sinks.id }).from(sinks).where(eq(sinks.connectionId, row.id)),
            ),
          ),
        );
    }
    if (replacedOAuthApp) await connectionNeedsReauth(tx, row.id);
  }

  // A settings or credential fix is worth trying now rather than after the
  // rest of a failing presence source's backoff (presence-wake.ts). Keep this
  // broad: an extra poll after an unrelated edit is cheaper than missing a fix;
  // the helper excludes healthy, disabled and non-Discourse sources.
  if (changedKeys(before, after).length || changedCredentials.length)
    await wakeFailingPresence(tx, row.id, now?.() ?? new Date());
  if (
    enrichment &&
    !signIn &&
    row.status !== 'needs_reauth' &&
    row.status !== 'disconnected' &&
    changedKeys(before, after).length
  )
    await releaseEnrichmentHolds(tx);
  // Off means off for good: a later turn-on starts again from reads. Turning it
  // on has nothing to rebuild, because this is the only way rows outlive a read.
  if (changedKeys(before, after).includes(CRM_CLEAR_MODE_KEY) && !crmClearsRetract(after))
    await queueCrmClearRebuild(tx, row.id);
  // Key names only: a config value can be a URL a person would rather keep.
  await auditDecision(
    tx,
    'connection.updated',
    {
      connectionId: row.id,
      changed: changedKeys(before, after),
      ...(input.status === undefined ? {} : { status: input.status }),
      ...(input.credentials === undefined && !(enrichment && credentials)
        ? {}
        : { credentials: credentials ?? [] }),
    },
    input.actor !== undefined ? { actor: input.actor } : {},
  );
  const [persisted] =
    replacedOAuthApp || signIn
      ? await tx
          .select({ status: connections.status, config: connections.config })
          .from(connections)
          .where(eq(connections.id, row.id))
      : [];
  return {
    id: row.id,
    status: persisted?.status ?? input.status ?? row.status,
    kind: connectorName,
    connector: connectorName,
    name: row.name,
    config: persisted?.config ?? after,
    previousConfig: before,
    changed: [
      ...changedKeys(before, after),
      ...(input.status && input.status !== row.status ? ['status'] : []),
    ],
    ...(credentials === undefined ? {} : { credentials, changedCredentials }),
  };
}
export async function createConnection(
  tx: TenantTx,
  input: CreateConnectionInput,
  connector: Connector,
) {
  const secrets = secretsInConfig(connector, input.config);
  if (secrets.length) throw new SecretInConfigError(secrets);
  assertKnownCredentials(connector, input.credentials);
  const validated = parseConnectorConfig(connector, input.config);
  // Nothing is stored yet, so all of it counts as a change.
  const refusal = connector.configUpdateRefusal?.({}, validated);
  if (refusal) throw new RequestRefusedError('USAGE', refusal);
  // The OAuth client pair is optional where a token can stand in for it
  // (`tokenInputs`), but half of it authorizes nothing: say so now, not as a
  // CONFIG failure when somebody presses Connect.
  if (connector.setup.auth?.kind === 'oauth2' && connector.setup.auth.tokenAuth !== 'none') {
    const half = ['clientId', 'clientSecret'].filter((name) => !!input.credentials?.[name]);
    if (half.length === 1)
      throw new RequestRefusedError(
        'USAGE',
        `credentials: ${half[0]} was given without ${half[0] === 'clientId' ? 'clientSecret' : 'clientId'}`,
        'Enter both the OAuth client ID and the OAuth client secret, or leave both empty and use a token instead.',
      );
  }
  // Credential-free connections also support planning and environment-backed
  // terminal use. Optional webhook defaults must not require an unconfigured
  // vault; explicit credentials still fail closed in setCredentials below.
  const initialCredentials = process.env.OCMGR_MASTER_KEYS
    ? initialSetupCredentials(connector.name, input.credentials)
    : (input.credentials ?? {});
  assertUrlSecret(
    connector,
    validated,
    initialCredentials[connector.webhookUrlSecretKey ?? 'secret'],
  );
  await assertConnectionEgress(validated);
  const prepared = preparedSettings(connector, validated, input.preparation);
  const config = {
    ...prepared,
    connector: connector.name,
  };
  if (connector.source === 'enrichment') {
    // Vault fence shared: only excludes erasure and rotation (ADR 0053).
    await lockWorkspace(tx, 'shared');
    await lockGraph(tx, 'exclusive', 'connection.enrichment');
    if (input.agentChannel) await assertAgentConnectionWrite(tx);
  }
  if (connector.name === 'generic' && validated.manual === true) {
    if (input.name !== 'Manual')
      throw new ManualConnectionError(
        'USAGE',
        'name: a manual:true connection must be named Manual',
      );
    // Vault fence shared: only excludes erasure and rotation (ADR 0053).
    await lockWorkspace(tx, 'shared');
    await lockGraph(tx, 'exclusive', 'connection.manual');
    const [existing] = await tx
      .select()
      .from(connections)
      .where(and(eq(connections.kind, 'generic'), eq(connections.name, 'Manual')))
      .orderBy(connections.createdAt)
      .limit(1);
    if (existing) {
      if (existing.config.manual !== true)
        throw new ManualConnectionError(
          'CONFLICT',
          'name: a generic connection called Manual already exists without manual:true; rename it or use it as it is',
        );
      return {
        id: existing.id,
        kind: connector.name,
        source: connector.source,
        name: existing.name,
        config: existing.config,
        credentials: [],
        workspaceId: tx.workspaceId,
      };
    }
  }
  const [row] = await tx
    .insert(connections)
    .values({ kind: connector.source, name: input.name ?? input.kind, config })
    .returning({ id: connections.id, createdAt: connections.createdAt });
  if (!row) throw new Error('Connection insert failed');
  await auditDecision(
    tx,
    'connection.created',
    { connectionId: row.id, kind: connector.name },
    input.actor !== undefined ? { actor: input.actor } : {},
  );
  const credentials = Object.keys(initialCredentials).length
    ? await setCredentials(tx, row.id, initialCredentials)
    : [];
  if (connector.durableState)
    await tx.insert(schema.pieceStates).values({ connectionId: row.id }).onConflictDoNothing();
  if (connector.source === 'enrichment') await connectionActivated(tx, row.id);
  return {
    id: row.id,
    kind: connector.name,
    source: connector.source,
    name: input.name ?? input.kind,
    config,
    credentials,
    workspaceId: tx.workspaceId,
  };
}

export {
  CredentialPatch,
  Credentials,
  readCredentials,
  readCredentialsForReceipt,
  readCredentialsForUpdate,
  setCredentials,
} from './credentials.js';
export {
  ConnectionConfigChangedError,
  ConnectionSchemeDowngradeError,
  ConnectionScopeChangeError,
  SecretInConfigError,
  UnknownConnectorError,
} from './errors.js';
