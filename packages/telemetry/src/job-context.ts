import { AsyncLocalStorage } from 'node:async_hooks';
import { metricsEnabled } from './index.js';

/** Code-owned queue vocabulary. Unknown/custom jobs retain the pool name. */
export const JOB_QUEUES = [
  'analytics.refresh',
  'attribution.sweep',
  'avatars.hash',
  'crm_clears.rebuild',
  'crm_clears.sweep',
  'data_check.run',
  'data_check.sweep',
  'enrich.member',
  'enrichment.sweep',
  'events.held',
  'events.mcp_publish',
  'events.mcp_reconcile',
  'events.mcp_sweep',
  'events.publications_backfill',
  'events.publish',
  'events.publish_batch',
  'events.publish_drain',
  'events.sweep',
  'images.link_icons',
  'images.organisation_logos',
  'inbound.sweep',
  'ingest.backfill_page',
  'ingest.inbound',
  'judgment.shadow',
  'keys.rebuild',
  'links.compact',
  'match.identity',
  'migration.page',
  'migration.sweep',
  'oauth.sweep',
  'organisation_set.refresh',
  'organisation_set.sweep',
  'piece.backfill',
  'piece.canary',
  'piece.inbound',
  'piece.poll',
  'piece.sweep',
  'presence.poll',
  'presence.sweep',
  'profile.derived',
  'profile.recompute',
  'route.deliver',
  'route.evaluate',
  'route.relabel',
  'route.reply_sweep',
  'route.segment_sweep',
  'routine.deliver',
  'routine.sweep',
  'segment.refresh',
  'segment.sweep',
  'sync.backfill_page',
  'sync.deliver',
  'sync.retry',
  'sync.sweep',
  'system.backup',
  'system.canary',
  'statistics.refresh',
  'usage.rollup',
  'usage.sync',
] as const;
const application = new AsyncLocalStorage<string | undefined>();
export function withJobQueue<T>(queue: string, run: () => Promise<T>): Promise<T> {
  if (!metricsEnabled()) return run();
  if (!(JOB_QUEUES as readonly string[]).includes(queue)) return application.run(undefined, run);
  // The vocabulary is ASCII, so this is also PostgreSQL's 63-byte limit.
  return application.run(`ocmgr-jobs:${queue}`.slice(0, 63), run);
}
export function jobApplicationName(): string | undefined {
  return metricsEnabled() ? application.getStore() : undefined;
}
