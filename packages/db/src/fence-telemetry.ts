import { AsyncLocalStorage } from 'node:async_hooks';
import { metricsEnabled, recordMetric } from '@ocmgr/telemetry';

export type FenceSite =
  | 'inbound.commit'
  | 'inbound.merge'
  | 'backfill.page'
  | 'match.batch'
  | 'profile.derived'
  | 'profile.recompute'
  | 'avatars.hash'
  | 'images.logos'
  | 'segment.refresh'
  | 'sink.deliver'
  | 'redact'
  | 'rotate'
  | 'act.journal'
  | 'activity.tag'
  | 'agent.privacy'
  | 'agent.send.member'
  | 'agent.send.organisation'
  | 'agent.send.receipt'
  | 'agent.send.subscription'
  | 'attendance.record'
  | 'attention.preferences'
  | 'attribution.rebuild'
  | 'attribution.resolve'
  | 'backfill.erased'
  | 'cli.review.merge'
  | 'cli.segment.refresh'
  | 'cluster.bulk.unlink'
  | 'cluster.cache'
  | 'cluster.link'
  | 'cluster.split'
  | 'cluster.unlink'
  | 'connection.activate'
  | 'connection.enrichment'
  | 'connection.manual'
  | 'connection.update'
  | 'credentials.update'
  | 'crm.assertions'
  | 'csv.import'
  | 'csv.import.exclusive'
  | 'custom.fields.archive'
  | 'custom.fields.define'
  | 'custom.fields.set'
  | 'custom.fields.update'
  | 'employer.domains'
  | 'enrichment.auth'
  | 'enrichment.check'
  | 'enrichment.commit'
  | 'enrichment.prepare'
  | 'enrichment.queue'
  | 'gamification.record'
  | 'gateway.auth.save'
  | 'gateway.auth.required'
  | 'gateway.auth.verifier'
  | 'gateway.call.journal'
  | 'gateway.call.replay'
  | 'gateway.call.redact'
  | 'gateway.call.resolve'
  | 'gateway.preview'
  | 'gateway.resolve'
  | 'identity.append'
  | 'ingest'
  | 'instance.grant.revoke'
  | 'judgment.record'
  | 'keys.counts'
  | 'keys.rebaseline'
  | 'keys.rebuild'
  | 'labels.apply'
  | 'labels.delete'
  | 'labels.ensure'
  | 'labels.tag'
  | 'labels.home'
  | 'labels.tags'
  | 'labels.untag'
  | 'labels.update'
  | 'links.archive'
  | 'links.click'
  | 'links.create'
  | 'links.mint.check'
  | 'links.mint.commit'
  | 'links.suspect'
  | 'links.takedown'
  | 'links.update'
  | 'manual.actor'
  | 'manual.connection'
  | 'mcp.once'
  | 'mcp.publish'
  | 'mcp.replay'
  | 'members.bulk.undo'
  | 'members.bulk.unmerge'
  | 'members.merge'
  | 'members.select'
  | 'members.split'
  | 'members.unmerge'
  | 'migration.commit'
  | 'migration.cutover'
  | 'migration.oauth.credentials'
  | 'migration.oauth.finish'
  | 'migration.oauth.save'
  | 'migration.stage'
  | 'migration.start'
  | 'migration.state'
  | 'migration.step'
  | 'nonperson.classify'
  | 'nonperson.clear'
  | 'notes.add'
  | 'notes.delete'
  | 'notes.notify'
  | 'notes.update'
  | 'organisation.alias'
  | 'organisation.dissolve'
  | 'organisation.enrichment'
  | 'organisation.exclusions.add'
  | 'organisation.exclusions.remove'
  | 'organisation.fields'
  | 'organisation.rebuild'
  | 'organisation.sets.create'
  | 'organisation.sets.delete'
  | 'organisation.sets.evaluate'
  | 'organisation.sets.page'
  | 'organisation.sets.refresh'
  | 'organisation.sets.stale'
  | 'organisation.sets.update'
  | 'organisation.tag'
  | 'organisation.tags'
  | 'organisation.untag'
  | 'outbox.reserve'
  | 'piece.poll'
  | 'piece.store'
  | 'presence.record'
  | 'presence.sync'
  | 'quiz.record'
  | 'reports.create'
  | 'reports.delete'
  | 'reports.seed'
  | 'reports.update'
  | 'review.batch'
  | 'review.decide'
  | 'review.merge'
  | 'review.resolve'
  | 'routing.card.claim'
  | 'routing.card.load'
  | 'routing.deliver.prepare'
  | 'routing.deliver.claim'
  | 'routing.deliver.record'
  | 'routing.evaluate'
  | 'routing.held.release'
  | 'routing.held.settle'
  | 'routing.held.skip'
  | 'routing.organisation.check'
  | 'routing.organisation.claim'
  | 'routing.recover'
  | 'routing.relabel'
  | 'routing.reply.sweep'
  | 'routing.rule.delete'
  | 'routing.rule.save'
  | 'routing.rule.update'
  | 'routing.scope'
  | 'routing.skip'
  | 'segment.add'
  | 'segment.close'
  | 'segment.csv'
  | 'segment.open'
  | 'segment.remove'
  | 'segment.rows'
  | 'segment.status'
  | 'sink.hubspot.recover'
  | 'sink.update'
  | 'sink.verify'
  | 'slack.export'
  | 'slack.export.exclusive'
  | 'tone.commit'
  | 'vault.key'
  | 'workspace.settings'
  | 'other';
type Fence = 'vault' | 'graph' | 'matcher';
type Mode = 'shared' | 'exclusive';
interface Held {
  acquired?: number;
  labels: { fence: Fence; mode: Mode; site: FenceSite };
}
const transactions = new AsyncLocalStorage<Map<Fence, Held>>();

/** Wrap BEGIN through COMMIT/ROLLBACK, not just the user transaction callback.
 * Nested Drizzle handles share this context. A fence is reported once even
 * when composed writers acquire it again. No workspace enters metric labels. */
export async function fenceTransaction<T>(run: () => Promise<T>): Promise<T> {
  if (!metricsEnabled()) return run();
  const held = new Map<Fence, Held>();
  return transactions.run(held, async () => {
    try {
      return await run();
    } finally {
      const end = performance.now();
      for (const entry of held.values())
        if (entry.acquired !== undefined)
          recordMetric('datum.db.fence.hold.duration', (end - entry.acquired) / 1000, entry.labels);
    }
  });
}

/** Savepoint rollback releases newly acquired fences. Keep their measurements
 * separate so a later exclusive retry gets its own site and wait/hold, while
 * successful savepoint locks remain measured through the outer COMMIT. */
export async function fenceSavepoint<T>(run: () => Promise<T>): Promise<T> {
  const parent = transactions.getStore();
  if (!parent) return run();
  const held = new Map(parent);
  return transactions.run(held, async () => {
    try {
      const result = await run();
      for (const [fence, entry] of held) parent.set(fence, entry);
      return result;
    } catch (error) {
      const end = performance.now();
      for (const [fence, entry] of held)
        if (entry !== parent.get(fence) && entry.acquired !== undefined)
          recordMetric('datum.db.fence.hold.duration', (end - entry.acquired) / 1000, entry.labels);
      throw error;
    }
  });
}

/** Called only after a successful acquisition statement, with its effective mode. */
export function fenceAcquired(fence: Fence, mode: Mode, site: FenceSite, started: number): void {
  const held = transactions.getStore();
  if (!held) return;
  const previous = held.get(fence);
  if (previous?.acquired !== undefined) return;
  const acquired = performance.now();
  const labels = { fence, mode, site };
  held.set(fence, { acquired, labels });
  if (!previous) recordMetric('datum.db.fence.wait.duration', (acquired - started) / 1000, labels);
}

/** A timed-out/cancelled acquisition still waited, but never held the fence. */
export function fenceFailed(fence: Fence, mode: Mode, site: FenceSite, started: number): void {
  const held = transactions.getStore();
  if (!held || held.has(fence)) return;
  const labels = { fence, mode, site };
  held.set(fence, { labels });
  recordMetric('datum.db.fence.wait.duration', (performance.now() - started) / 1000, labels);
}

/** A try miss never enters the holder map or the blocking-wait histogram. */
export function fenceTryBusy(fence: Fence, mode: Mode, site: FenceSite): void {
  recordMetric('datum.db.fence.try.busy', 1, { fence, mode, site });
}
