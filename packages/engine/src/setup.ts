import { verificationFailure } from '@ocmgr/core';
import { scopeLosses } from './routing/readiness.js';
import { releaseHeldRoutes } from './routing/reconnect-hold.js';

/** Workspace setup state and verification, shared by CLI, REST and MCP. */

import { isDeepStrictEqual, toUSVString } from 'node:util';
import { type Connector, VerifyResult } from '@ocmgr/core';
import { lockWorkspace, schema, type TenantTx } from '@ocmgr/db';
import { and, desc, eq, getTableColumns, sql } from 'drizzle-orm';
import { z } from 'zod';
import { isCarrierConnection } from './carriers.js';
import { connectionActivated } from './connection-activation.js';
import { type ConnectionPathPolicy, checkConnectionPaths } from './connections.js';
import { storedConnectorSettings } from './connector-config.js';
import { readCredentials, readCredentialsForUpdate } from './credentials.js';
import { enrichmentSignInMode } from './enrichment-credentials.js';
import {
  ConnectionNotFoundError,
  PathOutsideImportRootError,
  RequestRefusedError,
  safeFailureReason,
  UnknownConnectorError,
} from './errors.js';
import { isProvenanceConnection } from './fragments.js';
import { unstoredExportBatches } from './inbound.js';
import { resolveConnectionSetupCredentials } from './oauth.js';
import { readPieceStore, wakeFailedPiece } from './piece-store.js';
import { NOT_ZERO_PAGE_CLOSE } from './runs.js';
import { missingSetupInputs, renderConnectionSetup } from './setup-inputs.js';
import { urlSecretWarnings } from './url-secret.js';

export type TenantRun = <T>(fn: (tx: TenantTx) => Promise<T>) => Promise<T>;
export interface SetupRuntime extends ConnectionPathPolicy {
  connectorFor(row: { kind: string; config: Record<string, unknown> }): Connector | undefined;
  credentialsFor(connector: Connector, stored: Record<string, string>): Record<string, string>;
  publicUrl: string;
}
const SetupRun = z.object({
  kind: z.string(),
  status: z.string(),
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime().nullable(),
});
export const SetupStatus = z.strictObject({
  connections: z.array(
    z.strictObject({
      id: z.uuid(),
      kind: z.string(),
      name: z.string(),
      status: z.string(),
      internal: z
        .boolean()
        .describe(
          'Fragment provenance (manual, enrichment:<provider>, api:<client>), not a configured source: nothing to set up, so missing and humanSteps are empty. The same flag list_connections carries; Sources hides these rows.',
        ),
      auth: z.strictObject({ kind: z.string(), configured: z.boolean() }),
      lastVerify: z
        .strictObject({ at: z.iso.datetime(), ok: z.boolean(), result: VerifyResult.nullable() })
        .nullable(),
      lastIngest: z
        .strictObject({
          id: z.uuid(),
          status: z.string(),
          startedAt: z.iso.datetime(),
          finishedAt: z.iso.datetime().nullable(),
        })
        .nullable(),
      missing: z.array(z.string()),
      lastImport: SetupRun.nullable(),
      lastDelivery: SetupRun.nullable(),
      /**
       * Problems the stored state shows without anyone running verify: a
       * webhook secret too short for the gateway to accept (read from its
       * length, never its value).
       */
      warnings: z.array(z.string()),
      humanSteps: z.array(z.strictObject({ human_url: z.string(), what_to_say: z.string() })),
    }),
  ),
});
export async function setupStatus(
  tx: TenantTx,
  runtime: SetupRuntime,
): Promise<z.infer<typeof SetupStatus>> {
  const rows = await tx
    .select()
    .from(schema.connections)
    .orderBy(desc(schema.connections.createdAt));
  const result: z.infer<typeof SetupStatus> = { connections: [] };
  const summarize = (run: typeof schema.ingestRuns.$inferSelect | undefined) =>
    run
      ? {
          kind: run.kind,
          status: run.status,
          startedAt: run.startedAt.toISOString(),
          finishedAt: run.finishedAt?.toISOString() ?? null,
        }
      : null;
  // Reuse the newest run, then probe only the other channel. Correlating the
  // ordered lookup to its connection keeps stale tenant statistics from choosing
  // a workspace-only scan. Isolate distinct candidate timestamps so the partial
  // channel index offers a covering scan; the full index needs heap reads for kind.
  // OFFSET 0 keeps the payload/zero-page-close filter outside that probe, and the
  // outer join/order makes PostgreSQL cost it for full retrieval, not LIMIT 1.
  // Try older timestamps when every run at a timestamp is a zero-page close.
  const latest = async (id: string, channel: 'import' | 'pushImport' | 'webhook') => {
    // Poll-only histories rely on the partial webhook index.
    const kinds =
      channel === 'import'
        ? sql`in ('backfill', 'import')`
        : channel === 'pushImport'
          ? sql`in ('backfill', 'import', 'push')`
          : sql`= 'webhook'`;
    const {
      rows: [run],
    } = await tx.execute<{
      kind: string;
      status: string;
      startedAt: string;
      finishedAt: string | null;
    }>(sql`
      select setup_latest_run.* from connections setup_connection
      cross join lateral (
        select r.kind, r.status, r.started_at as "startedAt", r.finished_at as "finishedAt"
        from (
          select distinct candidate.started_at
          from ingest_runs candidate
          where candidate.workspace_id = setup_connection.workspace_id
            and candidate.connection_id = setup_connection.id
            and candidate.kind ${kinds}
          order by candidate.started_at desc offset 0
        ) channel
        cross join lateral (
          select r.kind, r.status, r.started_at, r.finished_at
          from ingest_runs r
          where r.workspace_id = setup_connection.workspace_id
            and r.connection_id = setup_connection.id
            and r.started_at = channel.started_at
            and r.kind ${kinds}
            and ${NOT_ZERO_PAGE_CLOSE}
          limit 1
        ) r
        order by channel.started_at desc limit 1
      ) setup_latest_run
      where setup_connection.id = ${id}::uuid`);
    return run
      ? {
          ...run,
          startedAt: new Date(run.startedAt).toISOString(),
          finishedAt: run.finishedAt ? new Date(run.finishedAt).toISOString() : null,
        }
      : null;
  };
  for (const row of rows) {
    // A provenance row has no connector of its own. The registry's legacy
    // fallback would still resolve `enrichment` and `generic` rows to a
    // connector and report its required inputs as missing, which is a set-up
    // step for something nobody configured.
    const internal = isProvenanceConnection(row);
    const connector = internal ? undefined : runtime.connectorFor(row);
    // A disconnected row whose kind this build does not support has nothing
    // to set up, including migration 0145's retired `judgment` connections.
    // Reporting a missing connector would create a permanent setup step.
    // The row remains visible in list_connections (ground rule 2).
    if (!internal && !connector && row.status === 'disconnected') continue;
    const stored = connector ? await readCredentials(tx, row.id) : {};
    const credentials = connector ? runtime.credentialsFor(connector, stored) : {};
    const setup = connector
      ? renderConnectionSetup(
          connector.setup,
          runtime.publicUrl,
          connector.name,
          row.config,
          credentials,
        )
      : null;
    const missing = missingSetupInputs(row, connector, credentials);
    const [run] = await tx
      .select()
      .from(schema.ingestRuns)
      .where(and(eq(schema.ingestRuns.connectionId, row.id), NOT_ZERO_PAGE_CLOSE))
      .orderBy(desc(schema.ingestRuns.startedAt))
      .limit(1);
    const parsed = VerifyResult.safeParse(row.lastVerifyDetail);
    // What the last poll could not do. Apart from last-verify, which says whether
    // the credentials work: a poll can commit with part of its work failing.
    const pollProblem = connector?.durableState
      ? (
          await tx
            .select({ lastError: schema.pieceStates.lastError })
            .from(schema.pieceStates)
            .where(eq(schema.pieceStates.connectionId, row.id))
        )[0]?.lastError
      : null;
    const unstored =
      row.config.connector === 'slack-export' ? await unstoredExportBatches(tx, row.id) : 0;
    const kind = row.config.connector ?? row.kind;
    // Common Room compatibility pushes also use generic connections.
    const canPush =
      row.kind === 'generic' &&
      !internal &&
      row.config.manual !== true &&
      (kind === 'generic' || kind === 'commonroom-compat');
    result.connections.push({
      id: row.id,
      kind: connector?.name ?? row.kind,
      name: row.name,
      status: row.status,
      internal,
      auth: {
        kind:
          connector?.name === 'enrichment' && enrichmentSignInMode(row.config)
            ? 'oauth2'
            : (connector?.setup.auth?.kind ?? 'secret'),
        configured:
          internal ||
          (!!connector &&
            !missing.some(
              (name) =>
                name === 'authorization' ||
                setup?.inputs.some((input) => input.name === name && input.kind === 'secret'),
            )),
      },
      lastVerify:
        row.lastVerifyAt && row.lastVerifyOk !== null
          ? {
              at: row.lastVerifyAt.toISOString(),
              ok: row.lastVerifyOk,
              result: parsed.success ? parsed.data : null,
            }
          : null,
      lastIngest: run
        ? {
            id: run.id,
            status: run.status,
            startedAt: run.startedAt.toISOString(),
            finishedAt: run.finishedAt?.toISOString() ?? null,
          }
        : null,
      missing,
      lastImport: !run
        ? null
        : run.kind === 'backfill' || run.kind === 'import' || (canPush && run.kind === 'push')
          ? summarize(run)
          : await latest(row.id, canPush ? 'pushImport' : 'import'),
      lastDelivery: !run
        ? null
        : run.kind === 'webhook'
          ? summarize(run)
          : await latest(row.id, 'webhook'),
      warnings: [
        ...urlSecretWarnings(connector, storedConnectorSettings(row.config), stored),
        ...(pollProblem ? [pollProblem] : []),
        ...(unstored > 0
          ? [
              `${unstored} Slack export ${unstored === 1 ? 'batch' : 'batches'} could not be stored, so nothing from ${unstored === 1 ? 'it' : 'them'} was imported and a replay cannot recover ${unstored === 1 ? 'it' : 'them'}. Upload the ZIP again to import ${unstored === 1 ? 'it' : 'them'}.`,
            ]
          : []),
      ],
      humanSteps:
        !isCarrierConnection(row) && (missing.length || row.lastVerifyOk !== true)
          ? (setup?.humanSteps ?? [])
          : [],
    });
  }
  return SetupStatus.parse(result);
}

/** Provider diagnostics must not echo credential values into the database or tools. */
export function safeResult(
  result: VerifyResult,
  credentials: Record<string, string>,
): VerifyResult {
  // app_owner is public. A provider may reflect a credential in a URL or
  // a diagnostic's property name, as well as in its value.
  const variants = new Set<string>();
  for (const [name, value] of Object.entries(credentials)) {
    if (name === 'app_owner' || !value) continue;
    variants.add(value);
    variants.add(encodeURIComponent(toUSVString(value)));
    variants.add(new URLSearchParams({ v: value }).toString().slice(2));
  }
  const secrets = [...variants].sort((a, b) => b.length - a.length);
  const scrub = (value: string) =>
    secrets.reduce((s, secret) => s.split(secret).join('[redacted]'), value);
  // A short credential (a test's 'a', a PIN) would otherwise rewrite structural
  // keys such as `retryable`. Keys still lose any credential long enough to be
  // a real secret, and a key that is exactly a credential is redacted whole.
  const long = secrets.filter((secret) => secret.length >= 8);
  const scrubKey = (key: string) =>
    secrets.includes(key)
      ? '[redacted]'
      : long.reduce((s, secret) => s.split(secret).join('[redacted]'), key);
  const clean = (value: unknown): unknown => {
    if (typeof value === 'string') return scrub(value);
    if (Array.isArray(value)) return value.map(clean);
    if (value && typeof value === 'object')
      return Object.fromEntries(
        Object.entries(value).map(([key, entry]) => [
          scrubKey(key),
          /token|secret|password|authorization|cookie|api[_-]?key|private[_-]?key|^pem$/i.test(key)
            ? '[redacted]'
            : clean(entry),
        ]),
      );
    return value;
  };
  // Preserve the envelope even when a credential happens to match a schema key.
  return VerifyResult.parse({
    ok: result.ok,
    message: scrub(result.message),
    details: clean(result.details),
  });
}
export async function verifyConnection(
  run: TenantRun,
  id: string,
  runtime: SetupRuntime,
  options: { dryRun?: boolean; refreshWaitMs?: number } = {},
): Promise<VerifyResult> {
  const row = await run(async (tx) => {
    const [value] = await tx
      .select({ ...getTableColumns(schema.connections), revision: sql<string>`xmin::text` })
      .from(schema.connections)
      .where(eq(schema.connections.id, id));
    if (!value) throw new ConnectionNotFoundError(id);
    return value;
  });
  const connector = runtime.connectorFor(row);
  if (!connector) throw new UnknownConnectorError(id, row.kind);
  let config: Record<string, unknown>;
  try {
    config = await checkConnectionPaths(connector, storedConnectorSettings(row.config), {
      ...runtime,
      workspaceId: row.workspaceId,
    });
  } catch (err) {
    if (!(err instanceof PathOutsideImportRootError)) throw err;
    const result = { ok: false, message: err.message, details: {} };
    if (!options.dryRun) {
      // The path check ends before any provider or vault access. A concurrent
      // edit or verification changes xmin and owns the newer result.
      const [recorded] = await run((tx) =>
        tx
          .update(schema.connections)
          .set({
            lastVerifyAt: sql`clock_timestamp()`,
            lastVerifyOk: false,
            lastVerifyDetail: result,
          })
          .where(and(eq(schema.connections.id, id), sql`xmin::text = ${row.revision}`))
          .returning({ id: schema.connections.id }),
      );
      if (!recorded)
        throw new RequestRefusedError(
          'CONFLICT',
          'The connection changed during verification. Retry.',
        );
    }
    return result;
  }
  // Refresh must commit independently: a later provider failure cannot roll it back.
  let instanceCredentialRevision: Buffer | null | undefined;
  const onSnapshot = (stored: Record<string, string>, ciphertext?: Buffer | null) => {
    // Consent can reissue exactly the same grant. Use the record actually probed,
    // including a replacement minted by this verification's own token refresh.
    instanceCredentialRevision = stored.app_owner === 'instance' ? ciphertext : undefined;
  };
  let probe = await resolveConnectionSetupCredentials(run, row, runtime.connectorFor, {
    ...options,
    deferEnrichmentActivation: true,
    onSnapshot,
  });
  const stored = probe.credentials;
  let snapshot = probe.snapshot;
  let credentials = runtime.credentialsFor(connector, stored ?? snapshot ?? {});
  let result: VerifyResult;
  const missing =
    stored === null ? [] : missingSetupInputs(row, connector, credentials, { verifying: true });
  if (stored !== null && missing.length > 0)
    result = {
      ok: false,
      message: `Missing connection inputs: ${missing.join(', ')}. Use describe_connector for the input names, update_connection with credentials for secrets and config for settings, then verify_connection. For authorization, use connect_connection after storing the required app credentials, or add a supported token.`,
      details: { missing },
    };
  else if (stored === null)
    // `invalid_grant` says exactly this; the other three reasons say what they
    // mean instead, so the operator is not sent to reconnect a `secret` that
    // was never pasted or a provider that was briefly down.
    result = {
      ok: false,
      message: probe.message ?? 'Reconnect from Settings → Sources.',
      details: probe.busy ? { retryable: true } : probe.missing ? { missing: probe.missing } : {},
    };
  else {
    try {
      // Piece verification can report persisted subscription coverage. A fresh
      // context without its lifecycle checkpoint falsely reports missing setup.
      const pieceStore = connector.name.startsWith('piece:')
        ? await run(async (tx) => (await readPieceStore(tx, id)).store)
        : undefined;
      const parsedConfig = connector.configSchema.safeParse(config);
      const check = async (): Promise<VerifyResult> =>
        !parsedConfig.success
          ? {
              ok: false,
              message: verificationFailure(connector.name, undefined, 'config'),
              details: {},
            }
          : VerifyResult.parse(
              await connector.verify({
                connectionId: id,
                ingestRunId: 'verify',
                ...(pieceStore ? { pieceStore } : {}),
                config: parsedConfig.data,
                credentials,
                now: () => new Date().toISOString(),
              }),
            );
      result = await check();
      if (
        connector.name === 'piece:salesforce' &&
        !result.ok &&
        result.details.status === 401 &&
        snapshot &&
        !options.dryRun
      ) {
        probe = await resolveConnectionSetupCredentials(run, row, runtime.connectorFor, {
          rejectedCredentials: snapshot,
          onSnapshot,
        });
        snapshot = probe.snapshot;
        credentials = runtime.credentialsFor(connector, probe.credentials ?? snapshot ?? {});
        result =
          probe.credentials === null
            ? {
                ok: false,
                message: probe.message ?? 'Reconnect from Settings → Sources.',
                details: probe.busy
                  ? { retryable: true }
                  : probe.missing
                    ? { missing: probe.missing }
                    : {},
              }
            : await check();
      }
    } catch (error) {
      // A thrown HTTP or rate-limit failure may carry request headers or signed URLs.
      result = { ok: false, message: verificationFailure(connector.name, error), details: {} };
    }
  }
  result = safeResult(result, credentials);
  // A worker too busy to try says nothing about the source; the last real answer stands.
  if (!options.dryRun && result.details.retryable !== true)
    await run(async (tx) => {
      // Do not attach a result for old credentials/config to an edited connection,
      // or to a token a refresh has since replaced. Acquire the fences in order:
      // vault, graph, row.
      // An enrichment check that passed can activate the source, which needs the
      // vault fence exclusive.
      if (result.ok && row.kind === 'enrichment')
        await lockWorkspace(tx, 'exclusive', 'connection.activate');
      const currentCredentials = await readCredentialsForUpdate(tx, id, { graph: true });
      const [current] = await tx
        .select()
        .from(schema.connections)
        .where(eq(schema.connections.id, id));
      // A rejected refresh records reauth bookkeeping in config. It is not an
      // endpoint/config replacement and must not hide the reconnect result.
      const currentSettings = { ...current?.config };
      const expectedSettings = { ...row.config };
      delete currentSettings._reauthPriorStatus;
      delete expectedSettings._reauthPriorStatus;
      if (
        snapshot === undefined ||
        !current ||
        current.kind !== row.kind ||
        !isDeepStrictEqual(currentSettings, expectedSettings) ||
        (instanceCredentialRevision !== undefined &&
          !isDeepStrictEqual(current.credentialsEnc, instanceCredentialRevision)) ||
        JSON.stringify(currentCredentials) !== JSON.stringify(snapshot)
      )
        throw new RequestRefusedError(
          'CONFLICT',
          'The connection changed during verification. Retry.',
          'Another change to this connection landed first; verify it again.',
        );
      const recover =
        result.ok && current.kind === 'enrichment' && current.status === 'needs_reauth';
      await tx
        .update(schema.connections)
        .set({
          ...(recover ? { status: 'active' as const, updatedAt: new Date() } : {}),
          // Cards posted since then count as proof, and they use this clock.
          lastVerifyAt: sql`clock_timestamp()`,
          lastVerifyOk: result.ok,
          lastVerifyDetail: result,
          ...(current.kind === 'slack' || current.config.connector === 'teams'
            ? {
                routingScopeGeneration: current.routingScopeGeneration + 1,
                scopeLostAt: scopeLosses(
                  current.lastVerifyDetail,
                  result,
                  current.scopeLostAt,
                  new Date(),
                ),
              }
            : {}),
        })
        .where(eq(schema.connections.id, id));
      if (recover) await connectionActivated(tx, id);
      if (result.ok && connector.name.startsWith('piece:')) await wakeFailedPiece(tx, id);
      if (current.kind === 'slack' || current.config.connector === 'teams')
        await releaseHeldRoutes(tx, id, new Date());
    });
  return result;
}

export const VerifyConnectionsResult = z.object({
  results: z.array(z.object({ id: z.uuid(), result: VerifyResult })),
});
/** Verify every configured source sequentially, continuing after an individual failure. */
export async function verifyConnections(
  run: TenantRun,
  runtime: SetupRuntime,
  options: { dryRun?: boolean } = {},
) {
  const rows = await run((tx) =>
    tx
      .select()
      .from(schema.connections)
      .orderBy(schema.connections.createdAt, schema.connections.id),
  );
  const results = [];
  for (const row of rows) {
    if (isProvenanceConnection(row)) continue;
    try {
      results.push({ id: row.id, result: await verifyConnection(run, row.id, runtime, options) });
    } catch (error) {
      results.push({
        id: row.id,
        result: { ok: false, message: safeFailureReason(error), details: {} },
      });
    }
  }
  return { results };
}
