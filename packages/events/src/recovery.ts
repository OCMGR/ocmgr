/** One explicit recovery implementation for CLI, REST and MCP. */
import { compareInstants } from '@ocmgr/core';
import { readUsageLimit } from '@ocmgr/db';
import {
  eventsDeliverySince,
  markBeforeDeliveryUnpublished,
  recordEventsDeliverySince,
} from './availability.js';
import {
  countPendingEvents,
  eventCounts,
  getEvent,
  isOwnedByLivePublishJob,
  pendingEventIds,
} from './log.js';
import type { EventsClient } from './outpost.js';
import { publishEvent, type TenantRunner } from './publish.js';

/** Why a capped call sent only erasures, and what lifts it. */
export const EVENTS_CAPPED_HINT =
  'This workspace is over its monthly usage cap, so recorded events wait as automatic publication does; member.redacted is still sent. Raise or clear the cap with set_workspace_settings `usage_cap_events` (CLI: `ocmgr workspace settings set --usage-cap-events <n>`) or wait for the month to turn, then publish again.';

/**
 * Explicit recovery honours what automatic publication honours:
 * on a hosted workspace over its usage cap only `member.redacted` goes out,
 * because erasure is owed to a third party; and a row an automatic
 * `events.publish` job still owns is left to that job, so the two cannot both
 * attempt it. `billingMode` `off` — every self-hosted install — reads no cap.
 */
export async function publishRecordedEvents(
  run: TenantRunner,
  workspaceId: string,
  client: EventsClient | null,
  input: {
    event_id?: string | undefined;
    since?: string | undefined;
    limit?: number | undefined;
    dry_run?: boolean | undefined;
  },
  publicUrl?: string,
  billingMode: 'off' | 'polar' = 'off',
  availableSince?: () => Promise<Date | string | undefined>,
) {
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
  const ids =
    input.event_id !== undefined
      ? [input.event_id]
      : await run((tx) =>
          pendingEventIds(tx, input.limit ?? 100, input.since, { erasuresFirst: true }),
        );
  const result = {
    matchedTotal: 0,
    published: 0,
    alreadyPublished: 0,
    failed: 0,
    touched: 0,
    matched: 0,
    unpublished: 0,
    pendingRemaining: 0,
    ownedByJob: 0,
    deferredByCap: 0,
    capped: false,
    configured: client !== null,
    dryRun: input.dry_run ?? false,
    errors: [] as { eventId: string; error: string }[],
  };
  // Usage is a rollup written twice a day, so one read holds for the whole call.
  result.capped =
    billingMode !== 'off' &&
    (await run((tx) => readUsageLimit(tx, billingMode, new Date())))?.state === 'capped';
  for (const eventId of ids) {
    const row = await run((tx) => getEvent(tx, eventId));
    if (row === undefined) continue;
    if (row.unpublishedAt !== null && input.since === undefined) continue;
    if (input.since !== undefined && compareInstants(row.occurredAtIso, input.since) < 0) continue;
    result.matched += 1;
    if (row.unpublishedAt !== null) result.unpublished += 1;
    if (row.publishedAt !== null) {
      result.alreadyPublished += 1;
      continue;
    }
    if (result.capped && row.topic !== 'member.redacted') {
      result.deferredByCap += 1;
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
      : await run((tx) => countPendingEvents(tx, input.since));
  result.pendingRemaining = (await run(eventCounts)).pending;
  const out: typeof result & { hint?: string } = result.capped
    ? { ...result, hint: EVENTS_CAPPED_HINT }
    : result.matched === 0 && input.since === undefined && (await run(eventsDeliverySince)) === null
      ? {
          ...result,
          hint: 'Automatic event delivery has not started. Events stay pending until delivery is activated; earlier history will then become unpublished. Configure delivery and run `ocmgr events delivery start`. To preview older history, run `ocmgr events publish --since <ISO timestamp> --dry-run`.',
        }
      : result;
  return out;
}
