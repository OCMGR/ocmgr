/**
 * @ocmgr/jobs — the pg-boss catalogue (ADR 0003).
 *
 * One queue technology, one worker type, Postgres only. This package owns the
 * *shape* of a job — how it is defined, how its queue is configured at boot,
 * how a tenant transaction is opened before a handler runs — and knows nothing
 * about what any particular job does. The handlers live beside the use-case
 * they belong to (`@ocmgr/engine`), which is what keeps this package from
 * becoming a second copy of the engine's dependency graph.
 */

export { BackfillMaxShare } from './backfill-fair-share.js';
export { JobDeferredError } from './deferral.js';
export {
  DEAD_LETTER_QUEUE,
  defineJob,
  defineSystemJob,
  type JobContext,
  type JobDefinition,
  type QueueConfig,
  type SystemJobDefinition,
  type TenantJobDefinition,
  type TenantPayload,
  UnprocessablePayloadError,
  type WorkConfig,
} from './define.js';
export { type BatchEnqueue, enqueueBatch } from './enqueue-batch.js';
export { type EnqueueMany, type EnqueueRequest, enqueueRequest } from './enqueue-many.js';
export {
  CANARY_CRON,
  CANARY_QUEUE,
  CANARY_STALE_SECONDS,
  canaryJob,
  Heartbeat,
  LONG_ACTIVE_LIMIT,
  LONG_ACTIVE_SECONDS,
  OLDEST_RUNNABLE_SECONDS,
  PARTITION_CANARIES,
  PIECES_CANARY_QUEUE,
  type WorkerPartition,
} from './health.js';
export { InboundMaxShare } from './inbound-fair-share.js';
export { JobNotifyCoalesceMs } from './notify.js';
export {
  type JobRow,
  type ListJobsOptions,
  listJobs,
  type OpsDb,
  type PurgeOptions,
  previewDeadLetters,
  purgeDeadLetters,
  type QueueSnapshot,
  type QueueStateRow,
  queueCountSnapshot,
  queueInstalled,
  queueMetricSnapshot,
  queueRunnableSnapshot,
  queueSnapshot,
  queueStateCounts,
  type RetryOptions,
  type RetryResult,
  retryDeadLetters,
  workerIsLive,
} from './ops.js';
export {
  createWorker,
  type JobLog,
  releaseBudgetHolds,
  releaseParked,
  type Worker,
  type WorkerOptions,
} from './runner.js';
export * from './usage.js';
