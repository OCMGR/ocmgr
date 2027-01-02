/**
 * A workspace's logo: the one an owner uploaded, else the one set on the first
 * connected source that has one, else nothing (the app then draws initials).
 *
 * "First" is the order the sources were connected. Each connector that can
 * answer has a `logo()`; the picture is fetched here through the egress policy
 * and stored re-encoded, so no browser ever asks a vendor for it.
 *
 * Nothing here runs on a queue. `/auth/context` answers with what is stored and
 * starts a lookup behind it when the sources have changed or a day has passed,
 * the way a person's own photo is found; `ocmgr workspace refresh-logo` does the
 * same work at a terminal and waits for it.
 */
import { createHash } from 'node:crypto';
import { type Actor, type CommunityLogo, type Connector, RequestRefusedError } from '@ocmgr/core';
import { movementPaused, schema, type TenantDb, type TenantTx } from '@ocmgr/db';
import { egressFetch, ResponseBodyLimitError, readBytesBounded } from '@ocmgr/egress';
import { asc, eq, ne, sql } from 'drizzle-orm';
import { isProvenanceConnection } from './carriers.js';
import { STOPPED_STATUSES } from './connection-status.js';
import { storedConnectorSettings } from './connector-config.js';
import { auditDecision } from './decision-audit.js';
import type { StoredImage } from './entity-images.js';
import { thumbnailDigest, workspaceLogoThumbnail } from './image-thumbnail.js';
import { resolveConnectionCredentials } from './oauth.js';

/** The largest upload accepted; the stored logo is re-encoded far smaller. */
export const MAX_LOGO_UPLOAD_BYTES = 8 * 1024 * 1024;
/** A source's logo is read again after a day, or sooner when one could not be asked. */
export const LOGO_REFRESH_MS = 86_400_000;
const LOGO_RETRY_MS = 6 * 3_600_000;
/** How long one lookup may run before another process may start its own. */
const LOGO_CLAIM_MS = 5 * 60_000;
const CONNECTION_TIMEOUT_MS = 20_000;
/** Every source together, so a lookup ends while its claim still holds. */
const LOOKUP_TIMEOUT_MS = LOGO_CLAIM_MS - 60_000;
const MAX_FETCHED_BYTES = 2 * 1024 * 1024;

export interface WorkspaceLogoView {
  /** Which logo is shown; null means initials. */
  source: 'upload' | 'connection' | null;
  /** The connector whose logo is shown, or would be without the upload. */
  foundFrom: string | null;
}

export interface WorkspaceLogoRuntime {
  connectorFor(row: { kind: string; config: Record<string, unknown> }): Connector | undefined;
  credentialsFor(connector: Connector, stored: Record<string, string>): Record<string, string>;
  /** Tests inject it; the egress policy's fetch otherwise. */
  fetch?: typeof fetch;
  now?: () => Date;
  hosted?: boolean;
}

/** A found logo stops counting the moment its source is disconnected or removed. */
const usable = sql`(wl.source = 'upload' or (wl.image is not null and exists (
  select 1 from connections c where c.id = wl.connection_id and c.status <> 'disconnected')))`;

interface LogoRow extends Record<string, unknown> {
  source: 'upload' | 'connection';
  digest: string;
  connector: string | null;
}

/** What is shown, without the bytes. `digest` versions the image's address. */
export async function workspaceLogo(
  tx: TenantTx,
): Promise<WorkspaceLogoView & { digest: string | null }> {
  const { rows } = await tx.execute<LogoRow>(sql`
    select wl.source, wl.content_digest as digest, wl.connector
    from workspace_logos wl where ${usable}`);
  const found = rows.find((row) => row.source === 'connection');
  const shown = rows.find((row) => row.source === 'upload') ?? found;
  return {
    source: shown?.source ?? null,
    foundFrom: found?.connector ?? null,
    digest: shown?.digest ?? null,
  };
}

/** The same, as the settings surfaces show it. */
export async function workspaceLogoView(tx: TenantTx): Promise<WorkspaceLogoView> {
  const { source, foundFrom } = await workspaceLogo(tx);
  return { source, foundFrom };
}

export async function workspaceLogoImage(tx: TenantTx): Promise<StoredImage | null> {
  const { rows } = await tx.execute<StoredImage>(sql`
    select wl.image, wl.content_digest as digest from workspace_logos wl
    where ${usable} order by (wl.source = 'upload') desc limit 1`);
  return rows[0] ?? null;
}

/** Decode and re-encode an upload, outside any transaction. */
export async function preparedLogo(input: Uint8Array): Promise<Buffer> {
  const image = input.length > MAX_LOGO_UPLOAD_BYTES ? null : await workspaceLogoThumbnail(input);
  if (image === null)
    throw new RequestRefusedError(
      'USAGE',
      input.length > MAX_LOGO_UPLOAD_BYTES
        ? 'That image is over 8 MB. Choose a smaller one.'
        : 'That file is not an image Datum can read. Choose a PNG, JPEG, GIF or WebP of up to 16 megapixels.',
    );
  return image;
}

/** Store an upload from `preparedLogo`, or remove it with null. */
export async function setWorkspaceLogo(
  tx: TenantTx,
  image: Buffer | null,
  actor: Actor = { type: 'system' },
): Promise<void> {
  if (image === null) {
    const removed = await tx.execute(
      sql`delete from workspace_logos where source = 'upload' returning source`,
    );
    if (removed.rows.length === 0) return;
  } else {
    await tx.execute(sql`
      insert into workspace_logos(source, image, content_digest)
      values ('upload', ${image}, ${thumbnailDigest(image)})
      on conflict (workspace_id, source) do update
        set image = excluded.image, content_digest = excluded.content_digest,
            updated_at = clock_timestamp()`);
  }
  await auditDecision(
    tx,
    'settings.logo',
    { setting: 'logo' },
    { actor, after: { uploaded: image !== null } },
  );
}

/**
 * The connections that have a logo to give, oldest first, and a fingerprint of
 * them. Verification is in it because replacing a credential clears it: a new
 * key can belong to another community.
 */
async function logoConnections(tx: TenantTx, runtime: WorkspaceLogoRuntime) {
  const rows = await tx
    .select({
      id: schema.connections.id,
      kind: schema.connections.kind,
      name: schema.connections.name,
      config: schema.connections.config,
      status: schema.connections.status,
      lastVerifyAt: schema.connections.lastVerifyAt,
    })
    .from(schema.connections)
    .where(ne(schema.connections.status, 'disconnected'))
    .orderBy(asc(schema.connections.createdAt), asc(schema.connections.id));
  const connections = rows.flatMap((row) => {
    if (isProvenanceConnection(row)) return [];
    const connector = runtime.connectorFor(row);
    return connector?.logo
      ? [{ ...row, connector, stopped: STOPPED_STATUSES.includes(row.status) }]
      : [];
  });
  const version = createHash('sha256')
    .update(
      JSON.stringify(
        connections.map((c) => [
          c.id,
          c.connector.name,
          c.stopped,
          c.lastVerifyAt,
          storedConnectorSettings(c.config),
        ]),
      ),
    )
    .digest('hex');
  return { connections, version };
}

// A change to an empty source list still needs one cleanup pass. Retry an
// interrupted cleanup if the old image remains, then wait for a new source.
const claimable = (version: string, now: Date, hasSources: boolean) => sql`(
  workspace_logos.source_version is distinct from ${version}
  or ((${hasSources} or workspace_logos.image is not null)
    and workspace_logos.next_check_at <= ${now.toISOString()}::timestamptz))`;

/** Whether the sources should be asked: never asked, changed since, or a day old. */
export async function workspaceLogoDue(
  tx: TenantTx,
  runtime: WorkspaceLogoRuntime,
): Promise<boolean> {
  const now = runtime.now?.() ?? new Date();
  const { connections, version } = await logoConnections(tx, runtime);
  const { rows } = await tx.execute<{ due: boolean }>(sql`
    select ${claimable(version, now, connections.length > 0)} as due from workspace_logos where source = 'connection'`);
  if (!(rows[0]?.due ?? connections.length > 0)) return false;
  return !(await movementPaused(tx, runtime.hosted, now));
}

async function fetchLogo(logo: CommunityLogo, runtime: WorkspaceLogoRuntime, signal: AbortSignal) {
  if ('bytes' in logo) return workspaceLogoThumbnail(logo.bytes);
  const { url, fallbackUrl } = logo;
  const first = fetchPicture(url, logo.maybeIdenticon === true, runtime, signal);
  if (fallbackUrl === undefined) return first;
  // Without a second picture either, the first one's failure is the answer.
  return (
    (await first.catch(() => null)) ??
    (await fetchPicture(fallbackUrl, false, runtime, signal)) ??
    first
  );
}

/**
 * Null only when the picture is gone or is not one Datum can use. Any other
 * refusal, and a page where the picture should be, says nothing about the logo.
 */
async function fetchPicture(
  url: string,
  refuseIdenticon: boolean,
  runtime: WorkspaceLogoRuntime,
  signal: AbortSignal,
) {
  const request = runtime.fetch ?? egressFetch(undefined, undefined, { kind: 'workspace-logo' });
  const response = await request(url, { redirect: 'error', signal });
  const page = /^(?:text\/html|application\/(?:xhtml\+xml|json))\b/i.test(
    response.headers.get('content-type') ?? '',
  );
  if (!response.ok || page) {
    void response.body?.cancel().catch(() => undefined);
    if (response.status === 404 || response.status === 410) return null;
    throw new Error('The logo could not be fetched right now');
  }
  try {
    return await workspaceLogoThumbnail(
      await readBytesBounded(response, { maxBytes: MAX_FETCHED_BYTES, signal }),
      { refuseIdenticon },
    );
  } catch (error) {
    if (error instanceof ResponseBodyLimitError) return null;
    throw error;
  }
}

export interface LogoRefresh extends WorkspaceLogoView {
  /** Sources asked this time; zero when the stored answer was still good. */
  asked: number;
  /** Connectors that could not be asked. Their turn comes again in six hours. */
  failed: string[];
}

/**
 * Ask the sources now if the stored answer is due, or whatever it says with
 * `force`. No transaction is held while a vendor is asked; a claim stops a
 * second process doing the same work.
 */
export async function refreshWorkspaceLogo(
  db: TenantDb,
  workspaceId: string,
  runtime: WorkspaceLogoRuntime,
  options: { force?: boolean; dryRun?: boolean } = {},
): Promise<LogoRefresh> {
  const now = runtime.now ?? (() => new Date());
  const run = <T>(fn: (tx: TenantTx) => Promise<T>) => db.tenant(workspaceId, fn);
  const claim = await run(async (tx) => {
    const at = now();
    if (await movementPaused(tx, runtime.hosted, at)) return null;
    const { connections, version } = await logoConnections(tx, runtime);
    let revision: string | null = null;
    if (!options.dryRun) {
      const until = new Date(at.getTime() + LOGO_CLAIM_MS).toISOString();
      const claimed = await tx.execute<{ revision: string }>(sql`
        insert into workspace_logos(source, source_version, next_check_at)
        values ('connection', ${version}, ${until}::timestamptz)
        on conflict (workspace_id, source) do update
          set source_version = excluded.source_version, next_check_at = excluded.next_check_at
          where ${options.force === true} or ${claimable(version, at, connections.length > 0)}
        returning xmin::text as revision`);
      const [row] = claimed.rows;
      if (!row) return null;
      revision = row.revision;
    }
    const { rows } = await tx.execute<{ id: string }>(sql`
      select wl.connection_id as id from workspace_logos wl
      where wl.source = 'connection' and ${usable}`);
    return { connections, revision, current: rows[0]?.id ?? null };
  });
  if (claim === null) return { ...(await run(workspaceLogoView)), asked: 0, failed: [] };

  const failed: string[] = [];
  let asked = 0;
  let found: { image: Buffer; connectionId: string; connector: string } | null = null;
  let keep = false;
  const deadline = AbortSignal.timeout(LOOKUP_TIMEOUT_MS);
  for (const row of claim.connections) {
    // Read again: somebody can pause a source while an earlier one answers. A
    // paused source is not asked, and the logo it gave before stays.
    const status = await run(async (tx) => {
      const [now] = await tx
        .select({ status: schema.connections.status })
        .from(schema.connections)
        .where(eq(schema.connections.id, row.id));
      return now?.status ?? 'disconnected';
    });
    if (STOPPED_STATUSES.includes(status)) {
      if (row.id !== claim.current || status === 'disconnected') continue;
      keep = true;
      break;
    }
    asked++;
    try {
      const { connector } = row;
      const signal = AbortSignal.any([deadline, AbortSignal.timeout(CONNECTION_TIMEOUT_MS)]);
      signal.throwIfAborted();
      const stored = await resolveConnectionCredentials(run, row, runtime.connectorFor, {
        dryRun: options.dryRun === true,
      });
      const logo = await connector.logo?.({
        connectionId: row.id,
        ingestRunId: 'logo',
        config: connector.configSchema.parse(storedConnectorSettings(row.config)),
        credentials: runtime.credentialsFor(connector, stored),
        now: () => now().toISOString(),
        deferRateLimits: true,
        signal,
      });
      const image = logo ? await fetchLogo(logo, runtime, signal) : null;
      if (image === null) continue;
      found = { image, connectionId: row.id, connector: connector.name };
      break;
    } catch {
      // The reason may carry a credential or a signed address; the kind is enough.
      failed.push(row.connector.name);
      // An outage is not "the logo was removed": stay with the one already shown.
      if (row.id === claim.current) {
        keep = true;
        break;
      }
    }
  }
  if (options.dryRun) {
    const view = await run(workspaceLogoView);
    const foundFrom = keep ? view.foundFrom : (found?.connector ?? null);
    const source = view.source === 'upload' ? 'upload' : foundFrom ? 'connection' : null;
    return { source, foundFrom, asked, failed };
  }
  return run(async (tx) => {
    const next = new Date(now().getTime() + (failed.length ? LOGO_RETRY_MS : LOGO_REFRESH_MS));
    // Forced lookups can share both the source fingerprint and the millisecond
    // deadline. Only the lookup holding the latest row version may finish it.
    const mine = sql`source = 'connection' and xmin::text = ${claim.revision}`;
    if (keep)
      await tx.execute(
        sql`update workspace_logos set next_check_at = ${next.toISOString()}::timestamptz where ${mine}`,
      );
    else
      await tx.execute(sql`
        update workspace_logos set image = ${found?.image ?? null},
          content_digest = ${found ? thumbnailDigest(found.image) : null},
          connection_id = ${found?.connectionId ?? null}::uuid,
          connector = ${found?.connector ?? null},
          next_check_at = ${next.toISOString()}::timestamptz, updated_at = clock_timestamp()
        where ${mine}`);
    return { ...(await workspaceLogoView(tx)), asked, failed };
  });
}
