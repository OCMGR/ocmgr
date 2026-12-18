import type { TenantDb } from '@ocmgr/db';
import { expect, it } from 'vitest';
import { buildWorker, isPiecesPartition } from '../src/worker.js';

// `ocmgr worker --dry-run` reports `consumedQueues`, derived from the jobs each
// partition registers: `sync.*` belongs to the pieces partition, and a core or
// all worker consumes thirty-odd queues.
function queues(partition: 'all' | 'core' | 'pieces') {
  return buildWorker({
    db: {} as TenantDb,
    connectionString: 'postgres://nobody@127.0.0.1:1/none',
    work: true,
    queues: partition,
    env: {},
  }).consumedQueues;
}

it('names the queues each partition actually consumes', () => {
  const pieces = queues('pieces');
  expect(pieces).toEqual(expect.arrayContaining(['piece.poll', 'sync.deliver', 'sync.sweep']));
  expect(pieces.every(isPiecesPartition)).toBe(true);

  const core = queues('core');
  expect(core).toEqual(
    expect.arrayContaining([
      'route.evaluate',
      'match.identity',
      'profile.derived',
      'events.sweep',
      'events.retention',
      'events.outbox',
      'events.publications_backfill',
      'events.held',
      'events.publish_batch',
      'events.publish_drain',
      'events.publish',
      'system.canary',
      'github.redelivery_sweep',
      'github.redelivery_scan',
      'github.redeliver', // Compatibility forwarder for jobs queued before the rollout.
    ]),
  );
  expect(core.some(isPiecesPartition)).toBe(false);
  expect(core).toEqual(expect.arrayContaining(['routine.sweep', 'routine.deliver']));
  expect(core).toEqual(expect.arrayContaining(['crm_clears.sweep', 'crm_clears.rebuild']));

  expect(new Set(queues('all'))).toEqual(new Set([...core, ...pieces]));
});
