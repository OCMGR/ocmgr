/**
 * Every transaction-scoped advisory lock names a classid of its own.
 *
 * `pg_advisory_xact_lock(bigint)` is one flat namespace shared with every other
 * advisory lock in the database — pg-boss's maintenance locks, `ocmgr
 * migrate`'s `MIGRATION_LOCK_KEY`, `ocmgr backup`'s `BACKUP_ADVISORY_LOCK` and
 * the test harness's 7201 among them. Migration 0005 says so beside
 * `lock_workspace()`, and `packages/vault/src/vault.ts` says it again beside
 * `lockWorkspace()`, because both of them reserve a classid in the
 * *two*-integer namespace to stay out of it.
 *
 * A third caller taking the one-argument form would serialise against the
 * nightly backup, or a migration, whenever its key happened to hash onto one of
 * those constants — a hang with nothing in any log to explain it, at a rate
 * nobody would ever reproduce.
 *
 * So this reads the source rather than running anything: the rule is about the
 * shape of the call, and the shape is visible without a database. Comments are
 * stripped first, because both of the passages that state the rule spell
 * `pg_advisory_xact_lock(bigint)` while doing so.
 */
import type { Dirent } from 'node:fs';
import { readdirSync } from 'node:fs';
import { extname, join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ROOT, read, workspacePackages } from './workspace.js';

const SKIP_DIRS = new Set(['node_modules', 'dist', 'coverage', 'pieces']);
const EXTENSIONS = new Set(['.ts', '.sql']);

function sources(dir: string, out: string[]): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) sources(full, out);
    else if (EXTENSIONS.has(extname(entry.name)) && !entry.name.endsWith('.d.ts')) {
      out.push(relative(ROOT, full));
    }
  }
}

const files = (() => {
  const out: string[] = [];
  for (const pkg of workspacePackages()) {
    sources(join(ROOT, pkg, 'src'), out);
    sources(join(ROOT, pkg, 'migrations'), out);
  }
  sources(join(ROOT, 'apps', 'api', 'src'), out);
  return [...new Set(out)].sort();
})();

// Block comments, line comments and SQL line comments. Crude, and enough: it
// only has to stop a sentence *about* the rule being read as a call that
// breaks it, which is what both passages stating the rule would otherwise be.
const stripComments = (source: string): string =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/^\s*\/\/.*$/gm, ' ')
    .replace(/^\s*--.*$/gm, ' ');

/**
 * Every advisory transaction lock call, tagged with whether it has a top-level
 * comma — which is all it takes to tell the one-argument form from the two.
 *
 * Blocking and try spellings, in both exclusive and shared mode, because
 * `pg_try_advisory_xact_lock` takes the same two
 * namespaces and is the *worse* one to get wrong: a one-argument `try` that
 * loses to a backup or a migration does not wait for it, it returns false, and
 * a caller that reads false as "somebody else is doing it" skips the work in
 * silence.
 */
const MARKERS = [
  'pg_advisory_xact_lock(',
  'pg_try_advisory_xact_lock(',
  'pg_advisory_xact_lock_shared(',
  'pg_try_advisory_xact_lock_shared(',
];

function xactLockCalls(source: string): { arity: 'one' | 'two'; text: string }[] {
  const out: { arity: 'one' | 'two'; at: number; text: string }[] = [];
  for (const marker of MARKERS) {
    let at = source.indexOf(marker);
    while (at !== -1) {
      // `pg_advisory_xact_lock(` is not a substring of the `try` spelling, so
      // the passes cannot report the same call twice.
      let depth = 0;
      let comma = false;
      let i = at + marker.length - 1;
      for (; i < source.length; i += 1) {
        const c = source[i];
        if (c === '(') depth += 1;
        else if (c === ')') {
          depth -= 1;
          if (depth === 0) break;
        } else if (c === ',' && depth === 1) comma = true;
      }
      out.push({ arity: comma ? 'two' : 'one', at, text: source.slice(at, i + 1) });
      at = source.indexOf(marker, i + 1);
    }
  }
  // Source order, so a file with two locks reads in the order it is written.
  return out.sort((a, b) => a.at - b.at).map(({ arity, text }) => ({ arity, text }));
}

const calls = files.flatMap((file) =>
  xactLockCalls(stripComments(read(file))).map((call) => ({ file, ...call })),
);

describe('pg_advisory_xact_lock takes a classid of its own', () => {
  it('found every inventoried lock call site', () => {
    // If this drops the check has stopped checking anything — the failure mode
    // of every test whose assertion is "nothing bad was found".
    expect(calls.map((c) => c.file).sort()).toEqual([
      'packages/db/migrations/0005_history_guards_redactor_columns_workspace_lock.sql',
      'packages/db/migrations/0084_analytics_views.sql',
      'packages/db/migrations/0087_analytics_refresh_concurrently.sql',
      'packages/db/migrations/0129_analytics_months_from_days.sql',
      'packages/db/migrations/0161_event_commit_order.sql',
      'packages/db/migrations/0197_organisation_contribution_weeks.sql',
      'packages/db/migrations/0197_organisation_contribution_weeks.sql',
      'packages/db/migrations/0246_lifecycle_contributions.sql',
      'packages/db/migrations/0246_lifecycle_contributions.sql',
      'packages/db/migrations/0258_connector_lifecycle_contributions.sql',
      'packages/db/migrations/0258_connector_lifecycle_contributions.sql',
      'packages/db/migrations/0295_workspace_lock_shared.sql',
      'packages/db/migrations/0295_workspace_lock_shared.sql',
      'packages/db/migrations/0316_analytics_live_rollups.sql',
      'packages/db/migrations/0321_analytics_contribution_rollups.sql',
      'packages/db/migrations/0321_analytics_contribution_rollups.sql',
      'packages/db/migrations/0396_badges_not_contributions.sql',
      'packages/db/migrations/0396_badges_not_contributions.sql',
      'packages/db/migrations/0397_recorded_milestones.sql',
      'packages/db/migrations/0397_recorded_milestones.sql',
      'packages/db/migrations/0400_conversation_reporting.sql',
      'packages/db/migrations/0400_conversation_reporting.sql',
      'packages/db/src/migrate.ts',
      'packages/db/src/system.ts',
      'packages/db/src/system.ts',
      'packages/db/src/usage.ts',
      'packages/db/src/workspace-lock.ts',
      'packages/db/src/workspace-lock.ts',
      'packages/db/src/workspace-lock.ts',
      'packages/db/src/workspace-lock.ts',
      'packages/engine/src/automation-callback.ts',
      'packages/engine/src/credentials.ts',
      'packages/engine/src/credentials.ts',
      'packages/engine/src/email-reveal-audit.ts',
      'packages/engine/src/gateway-transport.ts',
      'packages/engine/src/hookdeck.ts',
      'packages/engine/src/idempotency.ts',
      'packages/engine/src/inbound.ts',
      'packages/engine/src/link-redirect.ts',
      'packages/engine/src/members-list.ts',
      'packages/engine/src/profile-derived.ts',
      'packages/engine/src/sinks/analytics-retarget.ts',
      'packages/engine/src/sinks/bigquery-jobs.ts',
      'packages/engine/src/sinks/delivery.ts',
      'packages/engine/src/sinks/organisation-cleanup.ts',
      'packages/engine/src/sinks/selection.ts',
      'packages/engine/src/workflow.ts',
      'packages/engine/src/workflow.ts',
      'packages/events/src/held.ts',
      'packages/events/src/mcp-subscriptions.ts',
      'packages/events/src/mcp-subscriptions.ts',
      'packages/events/src/routine-store.ts',
      'packages/events/src/routine-store.ts',
      'packages/jobs/src/backfill-fair-share.ts',
      'packages/vault/src/vault.ts',
      'packages/vault/src/vault.ts',
    ]);
  });

  it.each(calls.map((c) => [c.file, c] as const))('%s', (_label, call) => {
    expect(
      call.arity,
      `${call.file} takes the one-argument pg_advisory_xact_lock. That is one flat namespace ` +
        "shared with pg-boss's maintenance locks, `ocmgr migrate`'s and `ocmgr backup`'s, so a " +
        'key that hashed onto one of their constants would serialise against them for reasons ' +
        'nothing could explain. Reserve a classid and use the two-integer form, as migration ' +
        '0005 and packages/vault do.',
    ).toBe('two');
  });

  it('gives each classid to exactly one lock', () => {
    const classids = calls.map(
      (c) =>
        /(?:pg_advisory_xact_lock|pg_try_advisory_xact_lock)(?:_shared)?\(\s*(?:\$\{)?([A-Za-z0-9_.]+)/.exec(
          c.text,
        )?.[1],
    );
    // Distinct spellings, because two locks sharing a classid share 0005's
    // objid space, where a 32-bit `hashtext` collision would couple them. The
    // repeats are not new locks: 0087 and 0129 replace 0084's refresh function
    // body, so the same analytics lock is written down three times in migration
    // history and taken once at runtime. The runner's precondition for 0129
    // (migrate.ts) takes that same lock before populating the
    // daily rollup, as the refresh function does, and 0129 then re-takes it.
    expect(classids).toEqual([
      '20260906',
      '20260916',
      '20260916',
      '20260916',
      // The event log's commit order: one lock per workspace at commit.
      '20261005',
      // Rollup installation and refresh share the same lock.
      '20260916',
      '20260916',
      '20260916',
      // Contribution rollup installation and refresh use the same lock.
      '20260916',
      '20260916',
      // The native connector classifications replace the current rollup under this lock.
      '20260916',
      // Shared and exclusive graph fence retain 0005's namespace.
      '20260906',
      '20260906',
      // Removing dead refresh targets retains the analytics lock.
      '20260916',
      // Installing the contribution day and thread rollups, and the refresh that
      // folds their dirty keys, take the same analytics lock.
      '20260916',
      '20260916',
      // Badges, then recorded milestones, leave the contribution rollups under the same lock.
      '20260916',
      '20260916',
      '20260916',
      '20260916',
      // The migration runner's precondition uses the analytics lock.
      '20260916',
      '20260916',
      '20260916',
      '1868787058',
      // Its second key: a served process holding environment credentials keeps this
      // instance at one workspace, and creation tries it.
      'ENVIRONMENT_CREDENTIALS_LOCK',
      '20260917',
      // Both nonblocking modes use the existing graph namespace.
      '20260906',
      '20260906',
      // ADR 0053: the matcher mutex, independent of graph and vault fences.
      '20261130',
      // Try and blocking matcher acquisition are the same mutex.
      '20261130',
      // One delivery per automation execution number, so a delayed n8n error stays with its run.
      '20261221',
      // One OAuth refresh per connection: the try, and the wait after a failed save.
      '20261106',
      '20261106',
      'EMAIL_REVEAL_LOCK_CLASS',
      // One in-flight writer per act call key, across processes.
      '20261119',
      // ADR 0058: one Prepare at a time rewrites the cell's shared Hookdeck destination.
      '20261211',
      'TOOL_IDEMPOTENCY_LOCK_CLASS',
      // One Slack export page commits at a time per connection.
      'SLACK_EXPORT_PAGE_LOCK_CLASS',
      'RECIPIENT_CLICK_LOCK_CLASS',
      // Hourly member rank refreshes serialize per workspace in their own namespace.
      '20261216',
      // Derived organisation writers serialize independently of shared ingest/matching.
      '20261204',
      // The analytics owner retarget tries the owner's delivery lock without waiting.
      'SINK_DELIVERY_LOCK_CLASS',
      'WAREHOUSE_TABLE_LOCK_CLASS',
      'SINK_DELIVERY_LOCK_CLASS',
      // Team cleanup and event selection intentionally serialize the same live-copy guard.
      'SINK_SWEEP_LOCK_CLASS',
      'SINK_SWEEP_LOCK_CLASS',
      // Serialise workflow revisions for a single subscription.
      '20261219',
      // Two owners' first decisions on one agent address, which has no row to lock yet.
      '20261222',
      // Held destination decisions and remote filter/enable are one serialized operation.
      '20261209',
      '20261016',
      // Principal retirement must serialize with subscription creation.
      '20261017',
      // One automation destination claims a reporting key at a time.
      '20261220',
      // Saving an automation destination revises its workflow under the same
      // per-subscription lock as workflow.ts, not a new one.
      '20261219',
      // Backfill slot selection and claim, per queue.
      '20261214',
      // Shared and exclusive modes intentionally name the same vault fence.
      '20260910',
      '20260910',
    ]);
  });
});
