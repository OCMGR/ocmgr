import type { BackfillPage } from '@ocmgr/core';
import { withoutNul } from './without-nul.js';

/** Soft row bound: one identity and all its activity are indivisible. */
export const BACKFILL_COMMIT_ROWS = 1_000;

type Rows = Pick<BackfillPage, 'fragments' | 'activities'>;

/** Identity groups retain source order; activity-only groups follow them. */
export function backfillBatches(page: BackfillPage, limit = BACKFILL_COMMIT_ROWS): Rows[] {
  if (page.fragments.length + page.activities.length <= limit) return [page];
  // A route can evaluate immediately after each commit. Keep activity with the
  // page-wide facts that classify its actor, thread or event before routing.
  if (
    page.activities.length &&
    (page.labels?.length ||
      page.threads?.length ||
      page.crmAssertions?.length ||
      page.events?.length ||
      page.eventRosters?.length ||
      page.presence?.length ||
      page.attendance?.length ||
      page.quizResults?.length ||
      page.gamification?.length ||
      page.nonPersonAccounts?.bots.length ||
      page.nonPersonAccounts?.people.length)
  )
    return [page];

  const identities = new Map<string, Rows>();
  const actors = new Map<string, Rows>();
  for (const fragment of page.fragments) {
    const id = withoutNul(fragment.externalId);
    let group = identities.get(id);
    if (!group) {
      group = { fragments: [], activities: [] };
      identities.set(id, group);
    }
    group.fragments.push(fragment);
  }
  const activityActors = new Map<string, string>();
  for (const activity of page.activities) {
    const id = withoutNul(activity.identityExternalId);
    // Ingest takes the first occurrence of an event ID. Regrouping different
    // actors could otherwise change both the winning activity and its owner.
    const eventId = withoutNul(activity.externalId);
    if (activityActors.has(eventId) && activityActors.get(eventId) !== id) return [page];
    activityActors.set(eventId, id);
    let group = identities.get(id) ?? actors.get(id);
    if (!group) {
      group = { fragments: [], activities: [] };
      actors.set(id, group);
    }
    group.activities.push(activity);
  }
  const batches: Rows[] = [];
  // Activity-only groups must not share an identity batch, even if it has room.
  for (const groups of [identities, actors]) {
    let batch: Rows = { fragments: [], activities: [] };
    for (const group of groups.values()) {
      const size = batch.fragments.length + batch.activities.length;
      if (size && size + group.fragments.length + group.activities.length > limit) {
        batches.push(batch);
        batch = { fragments: [], activities: [] };
      }
      for (const fragment of group.fragments) batch.fragments.push(fragment);
      for (const activity of group.activities) batch.activities.push(activity);
    }
    if (batch.fragments.length || batch.activities.length) batches.push(batch);
  }
  return batches;
}
