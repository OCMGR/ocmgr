/**
 * @ocmgr/db — schema, migrations, the tenant handle and cluster mutations.
 * The system (no-RLS) handle is deliberately not re-exported; see `./system.ts`.
 */
export * from './api-keys.js';
/**
 * Billing (ADR 0018). The reads take a tenant transaction like everything else;
 * `createBillingWriter` takes a pool and keeps the owner-role handle inside
 * this package, so no caller has to import the system module to record a
 * payment. See `./billing.ts`.
 */
export * from './billing.js';
export { readBillingFamily, readBillingWorkspace, readWorkspaceFacts } from './billing-family.js';
export * from './cluster.js';
export { afterTransactionCommit } from './commit-hooks.js';
export {
  DatabaseDeadlineError,
  withDatabaseDeadline,
  withoutDatabaseDeadline,
} from './deadline.js';
export * from './erasure-labels.js';
export * from './erasure-subjects.js';
export { type FenceSite, fenceAcquired, fenceFailed, fenceSavepoint } from './fence-telemetry.js';
export { IN_SET_LIST_MAX, inSet } from './in-set.js';
export * from './job-attempt.js';
export * from './labels.js';
export {
  applyOutpostPassword,
  MIGRATIONS_FOLDER,
  OUTPOST_ROLE,
  reconcileJobIndexes,
  runMigrations,
  waitForAdvisoryLock,
} from './migrate.js';
export * from './pieces.js';
export * from './plan-recovery.js';
export { installPoolFailoverRecovery, isDatabaseFailoverError } from './pool-failover.js';
// Schema-generic and on the caller's own pool; see the file for why only this.
export { poolTransaction } from './pool-transaction.js';
// For a pool another library owns (pg-boss); our own pools are named in `createDb`.
export {
  nameHotStatementsOnPool,
  preparedStatementStats,
  withoutPlanRecoveryMarker,
} from './prepared.js';
// The workspace roles and their type, so callers need not reach into the
// `schema` namespace for a vocabulary that is part of the public contract.
export { ORGANISATION_ROLES, type OrganisationRole } from './schema/auth.js';
export * as schema from './schema/index.js';
export * from './tenant.js';
export { withAuditActorVia } from './tenant.js';
export { unnestRows } from './unnest.js';
export * from './usage.js';
export {
  endWorkspaceMembership,
  joinDemoWorkspace,
  type MembershipEndActor,
  needsWorkspaceFactor,
  recordWorkspaceUserChange,
  type SessionFactorEvidence,
} from './workspace-access.js';
export {
  FenceUpgradeError,
  type GraphFenceMode,
  heldGraphFence,
  lockMatcher,
  lockMembers,
  MembersBusyError,
  requireGraphFence,
  tryLockMatcher,
  tryLockMembers,
  tryLockWorkspace,
} from './workspace-lock.js';
