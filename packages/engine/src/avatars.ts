/**
 * Avatar hashing: turn recorded `avatar_url` values into the `avatar_hash` /
 * `avatar_kind` observations the `avatar` signal and `avatar_band` blocking
 * key consume.
 *
 * Runs after ingest and before match. It reaches the network on its own
 * account, so the policy is spelled out rather than left to `fetch`'s
 * defaults: http(s) only, one bounded timeout per attempt, at most
 * {@link DEFAULT_MAX_BYTES} read, at most
 * {@link DEFAULT_MAX_REDIRECTS} hops, at most {@link DEFAULT_CONCURRENCY} in
 * flight, and a minimum gap between two requests to the same host.
 *
 * Three decisions worth knowing before reading the code:
 *
 * 1. **A placeholder avatar gets an `avatar_kind` observation and no hash.**
 *    Not a hash plus a kind. `avatar` is an anchor worth +4.0, and the default
 *    image is shared by everyone who never uploaded one. Writing the hash and
 *    relying on every consumer to check the kind puts a mass-mislink one
 *    forgotten condition away; writing no hash means there is nothing to
 *    compare even if the kind is lost. The database enforces it too
 *    (`avatar_hashes_placeholder_unhashed`). The kind observation still gets
 *    written, because it is what tells the next run not to fetch this identity
 *    again, and what `core.blockingKeys` reads to suppress `avatar_band`.
 *
 * 2. **A refused or expired URL is a result, not a failure.** Slack export
 *    avatars can 403 or 404 years after the export; that is the normal state of
 *    old data, so it is recorded as `unavailable` and the run continues. Only a
 *    network error is retried, and only a few times.
 *
 * 3. **The cache is keyed by URL, so a re-backfill fetches nothing twice** —
 *    including across identities, which matters because Gravatar URLs recur and
 *    a whole workspace can share one default image.
 */
import { type AvatarKind, classifyAvatar, dhash64 } from '@ocmgr/core';
import { lockWorkspace, schema, type TenantDb, type TenantTx } from '@ocmgr/db';
import { isPublicHost, type LookupLike } from '@ocmgr/egress';
import { and, inArray, isNull, sql } from 'drizzle-orm';
import { fetch as undiciFetch } from 'undici';
import {
  avatarUrlDigest,
  avatarUrlDigestSql,
  DEFAULT_CONCURRENCY,
  DEFAULT_HOST_DELAY_MS,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_REDIRECTS,
  DEFAULT_RETRIES,
  DEFAULT_TIMEOUT_MS,
  decodeAvatar,
  type FetchedImage,
  type FetchLike,
  fetchImage,
  NetworkError,
  trimmedAvatarUrlSql,
} from './avatar-image.js';
import { chunk } from './chunk.js';
import { erasedGuard } from './erasedGuard.js';
import { thumbnailDigest } from './image-thumbnail.js';
import { rebuildKeys, recentExcludedDomains } from './keys.js';
import { valueNorm } from './normalise.js';
import { finishIngestRun, startIngestRun } from './runs.js';

export { isPublicHost, isPublicIp, type LookupLike, pinnedDispatcher } from '@ocmgr/egress';
export {
  avatarUrlDigest,
  DEFAULT_CONCURRENCY,
  DEFAULT_HOST_DELAY_MS,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_REDIRECTS,
  DEFAULT_RETRIES,
  DEFAULT_TIMEOUT_MS,
  type DecodedAvatar,
  decodeAvatar,
  type FetchedImage,
  type FetchImageOptions,
  type FetchLike,
  fetchImage,
  MAX_INPUT_PIXELS,
} from './avatar-image.js';

const { avatarHashes, identities, observations } = schema;

/** What the cache row records about one URL. */
export type AvatarStatus = 'hashed' | 'placeholder' | 'unavailable' | 'undecodable';

export interface HashAvatarsOptions {
  /** Background job may acquire without waiting, or defer before any write. */
  beforeWrite?: (tx: TenantTx) => Promise<boolean>;
  /** Only identities on this connection. */
  connectionId?: string;
  /** Stop after this many identities. */
  limit?: number;
  concurrency?: number;
  maxBytes?: number;
  maxRedirects?: number;
  timeoutMs?: number;
  /** Minimum gap between two requests to the same host. */
  hostDelayMs?: number;
  /** Retries for network errors only; a 4xx or 5xx is never retried. */
  retries?: number;
  /** Injected so tests never reach the network. */
  fetch?: FetchLike;
  /**
   * Injected so tests need no DNS. Every hop's host must resolve to a public
   * address; see {@link isPublicHost} for why that check exists at all.
   */
  lookup?: LookupLike;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  /**
   * Do everything including the fetches, write nothing — neither observations
   * nor cache rows. The counts are real: `--dry-run` reports what would
   * happen. A rollback would not do here: the run spans many
   * transactions because it waits on the network between them.
   */
  dryRun?: boolean;
  log?: (message: string, fields?: Record<string, unknown>) => void;
}

export interface HashAvatarsResult {
  /** Nothing written: the background graph fence was busy. */
  deferred?: true;
  /** Identities whose newest avatar URL has not been hashed yet. */
  candidates: number;
  /** Distinct URLs among them. */
  urls: number;
  /** URLs answered from `avatar_hashes` without a request. */
  cached: number;
  /** URLs actually requested. */
  fetched: number;
  /** Identities that got an `avatar_hash`. */
  hashed: number;
  /** Identities that got an `avatar_kind` and deliberately no hash. */
  placeholders: number;
  unavailable: number;
  undecodable: number;
  /** Observation rows written (two per hashed identity, one per placeholder). */
  observations: number;
  /** Identities whose blocking keys were rebuilt, so `avatar_band` exists for them. */
  keyed: number;
  byKind: Record<string, number>;
  bytes: number;
  dryRun?: boolean;
}

interface Candidate {
  observationId: string;
  identityId: string;
  connectionId: string;
  url: string;
  digest: string;
}

interface Decision {
  thumbnail?: Buffer | undefined;
  status: AvatarStatus;
  hash?: string;
  kind?: AvatarKind;
  width?: number;
  height?: number;
  byteLength?: number;
  detail?: string;
}

// ---------------------------------------------------------------------------
// Scheduling
// ---------------------------------------------------------------------------

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** Fixed-size worker pool that also keeps a minimum gap between same-host requests. */
async function forEachLimited<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let next = 0;
  const runners = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, () =>
    (async () => {
      for (;;) {
        const i = next;
        next += 1;
        const item = items[i];
        if (item === undefined) return;
        await worker(item, i);
      }
    })(),
  );
  await Promise.all(runners);
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------------------
// The step
// ---------------------------------------------------------------------------

/**
 * The newest avatar URL (`latest.value`) is one there is nothing more to do
 * for, though no observation says so: blank once trimmed, or already fetched
 * into `avatar_hashes` as `unavailable` or `undecodable`. Neither outcome
 * writes an observation, and the cache means a re-run would fetch nothing
 * anyway — but left in the candidate list, those identities sort ahead of the
 * rest by id and `--limit N` picks the same dead N on every run.
 *
 * SQL filtering uses the exact same whitespace set as avatarUrlDigest.
 */
const nothingToDo = sql`(
  ${trimmedAvatarUrlSql(sql`latest.value`)} = ''
  or exists (
    select 1 from ${avatarHashes} h
    where h.url_digest = ${avatarUrlDigestSql(sql`latest.value`)}
      and h.status in ('unavailable', 'undecodable')
  )
)`;

/** A thumbnail-only upgrade must not append the same observations again. */
const needsHash = sql`not exists (
  select 1 from ${observations} o2 where o2.identity_id = latest.identity_id
    and o2.field in ('avatar_hash', 'avatar_kind') and o2.created_at >= latest.created_at
) and not exists (
  select 1 from ${avatarHashes} h where h.url_digest = ${avatarUrlDigestSql(sql`latest.value`)}
    and h.status in ('hashed', 'placeholder')
    and exists (select 1 from observations k where k.identity_id = latest.identity_id
      and k.field = 'avatar_kind' and k.value = h.kind and k.redacted_at is null)
    and (h.status = 'placeholder' or exists (select 1 from observations v where v.identity_id = latest.identity_id
      and v.field = 'avatar_hash' and v.value = h.hash and v.redacted_at is null))
)`;
const needsThumbnail = sql`exists (select 1 from ${avatarHashes} h
  where h.url_digest = ${avatarUrlDigestSql(sql`latest.value`)} and h.kind = 'photo'
    and (h.detail is distinct from 'thumbnail attempted' or h.fetched_at <= now() - interval '30 days'))
  and not exists (select 1 from entity_images ei where ei.identity_id = latest.identity_id
    and ei.source_digest = ${avatarUrlDigestSql(sql`latest.value`)})`;
const needsAvatarWork = sql`((${needsHash}) or (${needsThumbnail})) and not ${nothingToDo}`;
export const AVATAR_THUMBNAIL_BATCH = 200;

/** Identities whose newest avatar URL has not been hashed yet. */
async function loadCandidates(
  tx: TenantTx,
  options: { connectionId?: string; limit?: number; identityIds?: readonly string[] },
): Promise<Candidate[]> {
  const connectionFilter =
    options.connectionId === undefined
      ? sql``
      : sql` and i.connection_id = ${options.connectionId}::uuid`;
  const identityFilter =
    options.identityIds === undefined
      ? sql``
      : sql` and i.id in (${sql.join(
          options.identityIds.map((id) => sql`${id}::uuid`),
          sql`, `,
        )})`;
  // Two steps, and the nesting matters. `distinct on` picks each identity's
  // newest avatar URL; only then is "has this one been hashed?" asked of that
  // row. Asking it in the inner `where` would filter the newest URL out and let
  // an older one survive the `distinct on`, so a re-ingest would re-hash the
  // avatar the person has already replaced.
  //
  // The test is `created_at`, not the presence of a hash: an identity that
  // changed its avatar has a newer `avatar_url` row than its hash, and should
  // be hashed again. Observations are append-only, so the old hash stays and
  // scoring takes the best pair — an avatar that changed still matches the
  // source that has not caught up yet.
  const limit = options.limit === undefined ? sql`` : sql` limit ${options.limit}`;
  const rows = await tx.execute<{
    observation_id: string;
    identity_id: string;
    connection_id: string;
    value: string;
  }>(sql`
    with latest as (
      select distinct on (o.identity_id)
        o.id as observation_id, o.identity_id, i.connection_id, o.value, o.created_at
      from ${observations} o
      join ${identities} i on i.id = o.identity_id
      where o.field = 'avatar_url'
        and o.value is not null
        and o.redacted_at is null${connectionFilter}${identityFilter}
      order by o.identity_id, o.observed_at desc, o.created_at desc, o.id desc
    ), flagged as materialized (
      -- needs_hash once per row: inline, the filter, the column and the
      -- window partition each re-ran its correlated subqueries and digest.
      -- Materialized, or the planner folds it back into work. Aliased
      -- latest below so the shared fragments read the same names.
      -- Drop blank and permanently failed URLs before materialising candidates.
      select latest.*, (${needsHash}) as needs_hash from latest where not ${nothingToDo}
    ), work as (
      select latest.*,
        row_number() over (partition by latest.needs_hash order by latest.identity_id) as batch_row
      from flagged latest
      where latest.needs_hash or ${needsThumbnail}
    )
    select observation_id, identity_id, connection_id, value from work
    where needs_hash or batch_row <= ${options.identityIds ? options.identityIds.length : AVATAR_THUMBNAIL_BATCH}
    order by needs_hash desc, identity_id${limit}
  `);
  return rows.rows
    .map((r) => ({
      observationId: r.observation_id,
      identityId: r.identity_id,
      connectionId: r.connection_id,
      url: r.value.trim(),
      digest: avatarUrlDigest(r.value.trim()),
    }))
    .filter((c) => c.url.length > 0);
}

async function loadCache(tx: TenantTx, digests: readonly string[]): Promise<Map<string, Decision>> {
  const out = new Map<string, Decision>();
  for (const slice of chunk(digests)) {
    const rows = await tx.select().from(avatarHashes).where(inArray(avatarHashes.urlDigest, slice));
    for (const r of rows) {
      out.set(r.urlDigest, {
        status: r.status as AvatarStatus,
        ...(r.hash !== null ? { hash: r.hash } : {}),
        ...(r.kind !== null ? { kind: r.kind as AvatarKind } : {}),
        ...(r.width !== null ? { width: r.width } : {}),
        ...(r.height !== null ? { height: r.height } : {}),
        ...(r.byteLength !== null ? { byteLength: r.byteLength } : {}),
        ...(r.detail !== null ? { detail: r.detail } : {}),
      });
    }
  }
  return out;
}

/** One URL, start to finish: fetch, decode, classify, hash. */
async function resolveUrl(
  url: string,
  options: Required<
    Pick<HashAvatarsOptions, 'maxBytes' | 'maxRedirects' | 'timeoutMs' | 'retries'>
  > & { fetch: FetchLike; lookup?: LookupLike; sleep: (ms: number) => Promise<void> },
): Promise<Decision> {
  let fetched: FetchedImage | { unavailable: string } | undefined;
  for (let attempt = 0; ; attempt += 1) {
    try {
      fetched = await fetchImage(url, {
        fetch: options.fetch,
        ...(options.lookup !== undefined ? { lookup: options.lookup } : {}),
        maxBytes: options.maxBytes,
        maxRedirects: options.maxRedirects,
        timeoutMs: options.timeoutMs,
      });
      break;
    } catch (err) {
      if (!(err instanceof NetworkError) || attempt >= options.retries) {
        return {
          status: 'unavailable',
          detail: `network: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      await options.sleep(250 * 2 ** attempt);
    }
  }
  if ('unavailable' in fetched) return { status: 'unavailable', detail: fetched.unavailable };

  const decoded = await decodeAvatar(fetched.bytes);
  if (decoded === null) {
    return {
      status: 'undecodable',
      byteLength: fetched.bytes.byteLength,
      detail: 'not a decodable image',
    };
  }
  const kind = classifyAvatar({
    url,
    ...(fetched.finalUrl !== url ? { finalUrl: fetched.finalUrl } : {}),
    rgb: decoded.rgb,
  });
  const dimensions = {
    width: decoded.width,
    height: decoded.height,
    byteLength: fetched.bytes.byteLength,
  };
  if (kind !== 'photo') return { status: 'placeholder', kind, ...dimensions };
  const thumbnail = decoded.thumbnail;
  return {
    status: 'hashed',
    kind,
    hash: dhash64(decoded.gray),
    thumbnail: thumbnail ?? undefined,
    detail: thumbnail ? 'thumbnail stored' : 'thumbnail attempted',
    ...dimensions,
  };
}

/**
 * Hash every avatar in the workspace that has not been hashed yet.
 *
 * Takes a `TenantDb` rather than a `TenantTx`: the run waits on the network,
 * and a transaction held open across those waits would pin a pooled connection
 * for the length of the whole backfill.
 */
export async function hashAvatars(
  db: TenantDb,
  workspaceId: string,
  options: HashAvatarsOptions = {},
): Promise<HashAvatarsResult> {
  const fetchImpl = options.fetch ?? undiciFetch;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? (() => new Date());
  const log = options.log ?? (() => undefined);
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
  const hostDelayMs = options.hostDelayMs ?? DEFAULT_HOST_DELAY_MS;
  const dryRun = options.dryRun === true;

  const candidates = await db.tenant(workspaceId, (tx) =>
    loadCandidates(tx, {
      ...(options.connectionId !== undefined ? { connectionId: options.connectionId } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
    }),
  );
  const result: HashAvatarsResult = {
    candidates: candidates.length,
    urls: 0,
    cached: 0,
    fetched: 0,
    hashed: 0,
    placeholders: 0,
    unavailable: 0,
    undecodable: 0,
    observations: 0,
    keyed: 0,
    byKind: {},
    bytes: 0,
    ...(dryRun ? { dryRun: true } : {}),
  };
  if (candidates.length === 0) return result;

  const byDigest = new Map<string, string>();
  for (const c of candidates) byDigest.set(c.digest, c.url);
  result.urls = byDigest.size;

  const cached = await db.tenant(workspaceId, (tx) => loadCache(tx, [...byDigest.keys()]));
  // Reuse an existing private thumbnail for the same URL, including across accounts.
  // Hash-only cache entries need one download to populate the thumbnail store.
  await db.tenant(workspaceId, async (tx) => {
    for (const slice of chunk([...cached.keys()])) {
      const images = await tx.execute<{ sourceDigest: string; image: Buffer }>(sql`
        select distinct on (source_digest) source_digest as "sourceDigest", image
        from entity_images where source_digest = any(${sql.param(slice)}::text[])
          and identity_id is not null and kind = 'photo' and image is not null
        order by source_digest, identity_id`);
      for (const image of images.rows) {
        const decision = cached.get(image.sourceDigest);
        if (decision?.kind === 'photo') decision.thumbnail = image.image;
      }
    }
  });
  let thumbnailFetches = 0;
  const todo = [...byDigest.entries()].filter(([digest]) => {
    const decision = cached.get(digest);
    if (!decision) return true;
    return (
      decision.kind === 'photo' &&
      !decision.thumbnail &&
      thumbnailFetches++ < AVATAR_THUMBNAIL_BATCH
    );
  });
  result.cached = byDigest.size - todo.length;
  log(`avatars: ${candidates.length} identities, ${todo.length} urls to fetch`, {
    cached: cached.size,
  });

  const decisions = new Map<string, Decision>(cached);
  const hostReadyAt = new Map<string, number>();
  await forEachLimited(todo, concurrency, async ([digest, url]) => {
    if (hostDelayMs > 0) {
      // The injected clock, not Date.now(): spacing is measured on the same
      // clock `sleep` advances, so a test's fake sleep cannot race real time.
      const host = hostOf(url);
      const ready = hostReadyAt.get(host) ?? 0;
      const at = now().getTime();
      const wait = ready - at;
      hostReadyAt.set(host, Math.max(ready, at) + hostDelayMs);
      if (wait > 0) await sleep(wait);
    }
    const decision = await resolveUrl(url, {
      fetch: fetchImpl,
      ...(options.lookup !== undefined ? { lookup: options.lookup } : {}),
      sleep,
      maxBytes: options.maxBytes ?? DEFAULT_MAX_BYTES,
      maxRedirects: options.maxRedirects ?? DEFAULT_MAX_REDIRECTS,
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      retries: options.retries ?? DEFAULT_RETRIES,
    });
    const previous = cached.get(digest);
    // Expired URLs and transient failures cannot erase a known hash. This
    // download only fills a missing thumbnail; it cannot revise matching facts.
    decisions.set(
      digest,
      previous?.status === 'hashed'
        ? {
            ...previous,
            thumbnail: decision.thumbnail,
            detail: decision.thumbnail ? 'thumbnail stored' : 'thumbnail attempted',
          }
        : decision,
    );
    result.fetched += 1;
    result.bytes += decision.byteLength ?? 0;
  });

  // -- write ----------------------------------------------------------------
  const at = now();
  const observationRows = (selected: readonly Candidate[]) => {
    const rows: Array<{
      identityId: string;
      connectionId: string;
      field: 'avatar_hash' | 'avatar_kind';
      value: string;
    }> = [];
    for (const c of selected) {
      const d = decisions.get(c.digest);
      if (d === undefined) continue;
      if (d.status === 'unavailable') {
        result.unavailable += 1;
        continue;
      }
      if (d.status === 'undecodable') {
        result.undecodable += 1;
        continue;
      }
      const kind = d.kind ?? 'photo';
      result.byKind[kind] = (result.byKind[kind] ?? 0) + 1;
      if (d.status === 'hashed' && d.hash !== undefined) {
        result.hashed += 1;
        rows.push({ ...c, field: 'avatar_hash', value: d.hash });
        rows.push({ ...c, field: 'avatar_kind', value: kind });
      } else {
        // Deliberately no `avatar_hash`: see the note at the top of the file.
        result.placeholders += 1;
        rows.push({ ...c, field: 'avatar_kind', value: kind });
      }
    }
    result.observations = rows.length;
    return rows;
  };
  const newObservations = async (tx: TenantTx, selected: readonly Candidate[]) => {
    const proposed = observationRows(selected);
    const existing = new Set<string>();
    for (const slice of chunk(selected.map((c) => c.identityId))) {
      const prior = await tx
        .select({
          identityId: observations.identityId,
          field: observations.field,
          value: observations.value,
        })
        .from(observations)
        .where(
          and(
            inArray(observations.identityId, slice),
            inArray(observations.field, ['avatar_hash', 'avatar_kind']),
            isNull(observations.redactedAt),
          ),
        );
      for (const row of prior) existing.add(JSON.stringify([row.identityId, row.field, row.value]));
    }
    const rows = proposed.filter(
      (r) => !existing.has(JSON.stringify([r.identityId, r.field, r.value])),
    );
    result.observations = rows.length;
    return rows;
  };
  if (dryRun) {
    await db.tenant(workspaceId, (tx) => newObservations(tx, candidates));
    return result;
  }

  const newCacheRows = todo
    .map(([digest]) => ({ digest, decision: decisions.get(digest) }))
    .filter((r): r is { digest: string; decision: Decision } => r.decision !== undefined)
    .map(({ digest, decision }) => ({
      urlDigest: digest,
      status: decision.status,
      hash: decision.hash ?? null,
      kind: decision.kind ?? null,
      width: decision.width ?? null,
      height: decision.height ?? null,
      byteLength: decision.byteLength ?? null,
      detail: decision.detail ?? null,
      fetchedAt: at,
    }));

  await db.tenant(workspaceId, async (tx) => {
    // Network I/O holds no graph lock. Erasure, a new avatar observation, or
    // another hashing run may have committed meanwhile; only the exact source
    // observation still awaiting a hash can authorize these derived writes.
    if (options.beforeWrite && !(await options.beforeWrite(tx))) {
      result.deferred = true;
      return;
    }
    await lockWorkspace(tx, 'exclusive', 'avatars.hash');
    const current = new Map<string, string>();
    for (const slice of chunk(candidates.map((candidate) => candidate.identityId))) {
      for (const candidate of await loadCandidates(tx, { identityIds: slice }))
        current.set(candidate.identityId, candidate.observationId);
    }
    const accounts = [];
    for (const slice of chunk(candidates.map((c) => c.identityId)))
      accounts.push(
        ...(await tx
          .select({ id: identities.id, memberId: identities.memberId })
          .from(identities)
          .where(inArray(identities.id, slice))),
      );
    const erased = await erasedGuard(
      tx,
      accounts.map((a) => a.memberId),
      'drop',
    );
    const erasedIds = new Set(accounts.filter((a) => erased.has(a.memberId)).map((a) => a.id));
    const valid = candidates.filter(
      (candidate) =>
        !erasedIds.has(candidate.identityId) &&
        current.get(candidate.identityId) === candidate.observationId,
    );
    for (const candidate of valid) {
      const decision = decisions.get(candidate.digest);
      if (decision?.thumbnail && decision.kind === 'photo') {
        await tx
          .insert(schema.entityImages)
          .values({
            identityId: candidate.identityId,
            sourceDigest: candidate.digest,
            sourceVersion: candidate.digest,
            image: decision.thumbnail,
            contentDigest: thumbnailDigest(decision.thumbnail),
            kind: 'photo',
            fetchedAt: at,
            updatedAt: at,
          })
          .onConflictDoUpdate({
            target: [schema.entityImages.workspaceId, schema.entityImages.identityId],
            set: {
              sourceDigest: candidate.digest,
              sourceVersion: candidate.digest,
              image: decision.thumbnail,
              contentDigest: thumbnailDigest(decision.thumbnail),
              fetchedAt: at,
              updatedAt: at,
            },
          });
      } else {
        await tx.execute(
          sql`delete from entity_images where identity_id = ${candidate.identityId}::uuid`,
        );
      }
    }
    const rows = await newObservations(tx, valid);
    const validDigests = new Set(valid.map((candidate) => candidate.digest));
    // Existing URL cache entries are shared and keep their existing retention
    // policy. Do not add a fetched digest whose only source input was erased
    // or superseded while the request was in flight.

    for (const slice of chunk(newCacheRows.filter((row) => validDigests.has(row.urlDigest)))) {
      await tx
        .insert(avatarHashes)
        .values(slice)
        .onConflictDoUpdate({
          target: [avatarHashes.workspaceId, avatarHashes.urlDigest],
          set: {
            status: sql`excluded.status`,
            hash: sql`excluded.hash`,
            kind: sql`excluded.kind`,
            width: sql`excluded.width`,
            height: sql`excluded.height`,
            byteLength: sql`excluded.byte_length`,
            detail: sql`excluded.detail`,
            fetchedAt: sql`excluded.fetched_at`,
          },
          setWhere: sql`${avatarHashes.status} <> 'hashed' or excluded.status = 'hashed'`,
        });
    }

    // Observations need an ingest run, and a run belongs to a connection; the
    // avatar came from that connection's profile data, so that is where the
    // bookkeeping belongs. One run per connection touched.
    const runs = new Map<string, string>();
    for (const r of rows) {
      if (runs.has(r.connectionId)) continue;
      runs.set(r.connectionId, await startIngestRun(tx, r.connectionId, 'backfill'));
    }
    const toInsert = rows.map((r) => ({
      identityId: r.identityId,
      field: r.field,
      value: r.value,
      valueNorm: valueNorm(r.field, r.value),
      verified: false,
      observedAt: at,
      ingestRunId: runs.get(r.connectionId) as string,
    }));
    for (const slice of chunk(toInsert)) await tx.insert(observations).values(slice);
    for (const [connectionId, runId] of runs) {
      const mine = rows.filter((r) => r.connectionId === connectionId);
      await finishIngestRun(tx, runId, {
        status: 'succeeded',
        counts: {
          avatarObservations: mine.length,
          avatarHashes: mine.filter((r) => r.field === 'avatar_hash').length,
        },
      });
    }

    // Blocking keys are derived from observations and are only rebuilt when
    // something writes observations — `runBackfill` does it per page. Without
    // the same call here the hashes would sit in the database with no
    // `avatar_band` key over them, leaving the signal unused: `matchIdentities`
    // reads `identity_keys`, never observations.
    const touched = [...new Set(rows.map((r) => r.identityId))];
    if (touched.length > 0) {
      // Reuse the delivery paths' minute-old answer to avoid repeating the
      // whole-workspace aggregate for each connection (ADR 0053).
      const excluded = await recentExcludedDomains(tx);
      const rebuilt = await rebuildKeys(tx, touched, { excludedDomains: excluded });
      result.keyed = rebuilt.identities;
    }
  });

  log(
    `avatars: ${result.hashed} hashed, ${result.placeholders} placeholder, ` +
      `${result.unavailable} unavailable, ${result.undecodable} undecodable`,
  );
  return result;
}

/** Identities whose newest avatar URL has not been hashed — what `hashAvatars` would work on. */
export async function pendingAvatarCount(tx: TenantTx, connectionId?: string): Promise<number> {
  const rows = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n from (
      select distinct on (o.identity_id) o.identity_id, o.value, o.created_at
      from ${observations} o
      join ${identities} i on i.id = o.identity_id
      where o.field = 'avatar_url' and o.value is not null and o.redacted_at is null
        ${connectionId === undefined ? sql`` : sql` and i.connection_id = ${connectionId}::uuid`}
      order by o.identity_id, o.observed_at desc, o.created_at desc, o.id desc
    ) latest
    where ${needsAvatarWork}
  `);
  return rows.rows[0]?.n ?? 0;
}
