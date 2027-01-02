/** One explicit recovery implementation for CLI, REST and MCP. */
import { compareInstants, RequestRefusedError } from '@ocmgr/core';
import { movementPaused } from '@ocmgr/db';
import {
  eventsDeliverySince,
  markBeforeDeliveryUnpublished,
  recordEventsDeliverySince,
} from './availability.js';
import {
  countPendingEvents,
  decodePosition,
  getEvent,
  isOwnedByLivePublishJob,
  newestEventPosition,
  pendingEventIds,
  remainingPublications,
} from './log.js';
import type { EventsClient } from './outpost.js';
import { publishEvent, type TenantRunner } from './publish.js';

/** Why a paused call sent only erasures, and what lifts it. */
export const EVENTS_PAUSED_HINT =
  'The subscription on this hosted instance has ended, so recorded events wait as automatic publication does; member.redacted is still sent. Pay or renew, then publish again.';

/**
 * Explicit recovery honours what automatic publication honours:
 * on a hosted instance whose subscription has ended only `member.redacted` goes out,
 * because erasure is owed to a third party; and a row an automatic
 * `events.publish` job still owns is left to that job, so the two cannot both
 * attempt it. A self-hosted instance is never paused.
 */
export async function publishRecordedEvents(
  run: TenantRunner,
  workspaceId: string,
  client: EventsClient | null,
  input: {
    through_position?: string | undefined;
    event_id?: string | undefined;
    since?: string | undefined;
    limit?: number | undefined;
    dry_run?: boolean | undefined;
  },
  publicUrl?: string,
  hosted = false,
  availableSince?: () => Promise<Date | string | undefined>,
  readAvailableSince?: () => Promise<string | undefined>,
) {
  const supplied = input.through_position;
  let bound: { position: string; seq: string } | undefined;
  if (supplied !== undefined) {
    if (input.event_id !== undefined)
      throw new RequestRefusedError(
        'USAGE',
        'Use through_position only for a batch, without event_id.',
      );
    const position = decodePosition(supplied);
    // Retention may already have swept the event that supplied the position.
    bound = { position: supplied, seq: position.seq };
  }
  // Explicit recovery also works without a worker. A dry run never probes or writes.
  // Use the sweep's instance availability for a later workspace too; only the
  // first database registration after a successful probe chooses the shared time.
  if (client !== null && !input.dry_run) {
    if ((await run(eventsDeliverySince)) === null && (await client.health()).ok) {
      const since = await availableSince?.();
      await run((tx) => recordEventsDeliverySince(tx, since));
    }
    await run((tx) => markBeforeDeliveryUnpublished(tx));
  }
  // A later workspace can have eligible events before its first worker sweep.
  // Only read an existing instance registration here. A probe would write it.
  const previewSince =
    input.dry_run &&
    input.since === undefined &&
    client &&
    readAvailableSince &&
    (await run(eventsDeliverySince)) === null
      ? await readAvailableSince()
      : undefined;
  const head = bound ?? (await run(newestEventPosition));
  // An empty snapshot admits nothing, even if a writer commits before the count.
  const throughPosition = head?.position ?? null;
  const throughSeq = head?.seq ?? '-1';
  const ids =
    input.event_id !== undefined
      ? [input.event_id]
      : throughPosition === null
        ? []
        : await run((tx) =>
            pendingEventIds(tx, input.limit ?? 100, input.since, {
              erasuresFirst: true,
              throughSeq,
              previewSince,
            }),
          );
  const result = {
    throughPosition,
    matchedTotal: 0,
    published: 0,
    alreadyPublished: 0,
    failed: 0,
    touched: 0,
    matched: 0,
    unpublished: 0,
    pendingRemaining: 0,
    ownedByJob: 0,
    deferredByPause: 0,
    paused: false,
    configured: client !== null,
    dryRun: input.dry_run ?? false,
    errors: [] as { eventId: string; error: string }[],
  };
  result.paused = await run((tx) => movementPaused(tx, hosted, new Date()));
  for (const eventId of ids) {
    const row = await run((tx) =>
      getEvent(
        tx,
        eventId,
        input.event_id === undefined
          ? { throughSeq }
          : { defaultRecovery: input.since === undefined, previewSince },
      ),
    );
    if (row === undefined) continue;
    if (row.unpublishedAt !== null && input.since === undefined) continue;
    if (input.since !== undefined && compareInstants(row.occurredAtIso, input.since) < 0) continue;
    result.matched += 1;
    if (row.unpublishedAt !== null) result.unpublished += 1;
    if (row.publishedAt !== null) {
      result.alreadyPublished += 1;
      continue;
    }
    if (result.paused && row.topic !== 'member.redacted') {
      result.deferredByPause += 1;
      continue;
    }
    if (await run((tx) => isOwnedByLivePublishJob(tx, eventId))) {
      result.ownedByJob += 1;
      continue;
    }
    if (client === null || input.dry_run) continue;
    const outcome = await publishEvent(run, workspaceId, eventId, client, {
      publicUrl,
      ...(input.since === undefined ? {} : { since: input.since }),
    });
    if (outcome.status === 'published') {
      result.published += 1;
      result.touched += 1;
    } else if (outcome.status === 'already_published') result.alreadyPublished += 1;
    else if (outcome.status === 'failed') {
      result.failed += 1;
      result.touched += 1;
      result.errors.push({ eventId, error: outcome.error });
    }
  }
  // One named event is its own total; a filter's total is every batch it reaches.
  result.matchedTotal =
    input.event_id !== undefined
      ? result.matched
      : throughPosition === null
        ? 0
        : await run((tx) => countPendingEvents(tx, input.since, throughSeq, previewSince));
  result.pendingRemaining = await run(remainingPublications);
  const out: typeof result & { hint?: string } = result.paused
    ? { ...result, hint: EVENTS_PAUSED_HINT }
    : result.matched === 0 &&
        input.since === undefined &&
        previewSince === undefined &&
        (await run(eventsDeliverySince)) === null
      ? {
          ...result,
          hint: 'Automatic event delivery has not started. Events stay pending until delivery is activated; earlier history will then become unpublished. Configure delivery and run `ocmgr events delivery start`. To preview older history, run `ocmgr events publish --since <ISO timestamp> --dry-run`.',
        }
      : result;
  return out;
}
