#!/usr/bin/env node
/**
 * The release train (ADR 0055): run full CI on main as it stands, and release
 * it to Fly test if it passes. Pull requests merge on `pnpm ci:local`
 * (targeted); this is where everything runs, a few times a day, on whatever
 * has merged since the last train, so merges do not invalidate each other's
 * CI runs.
 *
 *   pnpm release:train                     # one train, now
 *   pnpm release:train --dry-run           # say what a train would do; run nothing
 *   pnpm release:train --retry             # run CI again on a main that failed it
 *   pnpm release:train --no-release        # CI only
 *   pnpm release:train --evidence          # also run the evidence proofs now, due or not
 *   pnpm release:train --no-evidence       # never run them on this train
 *   pnpm release:train --max-wait 60       # wait at most 60 minutes for the CI lock (default 180; 0 skips)
 *   pnpm release:train --install-schedule [--at 09:00,13:00,17:00,21:00]   # macOS launchd
 *   pnpm release:train --uninstall-schedule
 *
 * A train:
 * 1. skips if a previous driver or remote train is still running/queued;
 *    CI prefers $OCMGR_CI_REMOTE, with a priority ticket on that machine.
 *    Unset/unreachable/slow startup falls back here; accepted remote CI is
 *    detached and polled through short calls. Only the CI machine waits
 *    for its queue;
 * 2. resumes a saved accepted candidate after driver restart, or fetches main;
 *    stops if Fly test already runs it;
 * 3. checks main out in its own worktree (`OCMGR_TRAIN_DIR`, default
 *    `~/.ocmgr/release-train`), so nobody's checkout is touched;
 * 4. runs `pnpm ci:local all` remotely (locally on startup failure), skipping
 *    targets already green. It runs nothing if that commit already has every
 *    `local / …` status green. A commit whose CI failed is not run again until
 *    main moves or `--retry` is passed: a failure is fixed forward;
 * 5. runs ocmgr-internal's `scripts/release-local.mjs` on this Mac (the
 *    checkout at `./internal/`, or `OCMGR_INTERNAL_DIR`), which deploys the
 *    commit it tested even if main has moved on since (the newer merges ride
 *    the next train). When
 *    main's CHANGELOG.md lists a version with no tag yet, the train tests the
 *    commit that last updated its notes instead of main. Fix forward by merging
 *    the fix with updated notes for that untagged version; --retry retests the
 *    saved candidate. Green accepted candidates survive restarts unchanged.
 *    Publication (tag, GitHub Release, optional image) gates deployment. A tag
 *    alone is not completion: the Release stays draft until its image succeeds.
 *    Both local and remote trains retain the public and approved internal SHAs,
 *    image repository and completion phase through publication/deploy failures.
 *    Deployment code and Fly configs are archived from the retained internal
 *    revision; the next train resumes the same pair;
 * 6. once every 28 days, runs `pnpm ci:local evidence` locally on the same commit:
 *    the image on both architectures, a backup restored from a bucket and the
 *    self-host compose sequence (scripts/evidence/). It gates nothing;
 *    a failure is a notification and exit status 1. The record
 *    of an attempt is `$OCMGR_EVIDENCE_DIR/last-attempt` (default
 *    ~/.ocmgr/evidence), so a failing proof waits for the next 28 days rather
 *    than costing an hour on every train; `--evidence` runs it again now.
 *
 * Exit status: 0 when there was nothing to do or the train released, 1 when
 * CI or the release failed, 2 for a usage or environment problem. On macOS a
 * notification says how it went.
 *
 * The schedule runs the script from the train's worktree, so it is always
 * main's copy of this file from the previous train, whatever branch the
 * checkout that installed it is on. Install it after this file is on main.
 */
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  acquire,
  ahead,
  describeOwner,
  lockPath,
  lockState,
  PRIORITY,
  takeTicket,
  trainActive,
} from './ci-lock.mjs';
import { remoteLoad, remoteTrainState, runRemote } from './ci-remote.mjs';
import { approvedInternal, runInternal } from './release-internal.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const APP = 'ocmgr-fly-test';
const LABEL = 'com.ocmgr.release-train';
const DEFAULT_TIMES = ['09:00', '13:00', '17:00', '21:00'];
/** The machine-wide lock `pnpm ci:local` takes. */
const LOCK = lockPath();
export const EVIDENCE_EVERY_DAYS = 28;
/** How often a waiting train looks at the lock again. */
const WAIT_MS = Number(process.env.OCMGR_CI_WAIT_MS ?? 5_000);
const RECOVERY_MS = 6 * 60 * 60_000;
/** Polling expired, not a terminal CI result: preserve the accepted candidate. */
export const TRAIN_WAIT_TIMEOUT = 124;

export function parseArgs(argv) {
  const options = {
    dryRun: false,
    retry: false,
    release: true,
    evidence: 'due',
    at: DEFAULT_TIMES,
    maxWait: 180,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') options.dryRun = true;
    else if (a === '--retry') options.retry = true;
    else if (a === '--no-release') options.release = false;
    else if (a === '--evidence') options.evidence = 'now';
    else if (a === '--no-evidence') options.evidence = 'never';
    else if (a === '--install-schedule') options.install = true;
    else if (a === '--uninstall-schedule') options.uninstall = true;
    else if (a === '--max-wait') {
      const value = argv[++i] ?? '';
      if (!/^\d+$/.test(value)) throw new Usage('--max-wait takes whole minutes, e.g. 180');
      options.maxWait = Number(value);
    } else if (a === '--at') {
      const value = argv[++i] ?? '';
      const times = value.split(',').map((t) => t.trim());
      if (!times.length || times.some((t) => !/^([01]\d|2[0-3]):[0-5]\d$/.test(t)))
        throw new Usage('--at takes comma-separated 24-hour times, e.g. 09:00,13:00,17:00,21:00');
      options.at = times;
    } else throw new Usage(`Unknown option: ${a}`);
  }
  return options;
}

class Usage extends Error {}

/**
 * What a train should do, from what it found. Pure, so the decision is tested
 * apart from git, gh and flyctl.
 *
 * `publish` is set when the candidate is a pending release (a CHANGELOG
 * version with no completed publication; scripts/release-version.mjs): it is
 * tagged and published once CI passes, even when Fly test already runs it. `deploy` is false when
 * Fly test runs it or a newer main already.
 *
 * @param {object} state
 * @param {string} state.candidate   origin/main, or the pending release's commit
 * @param {string|null} state.deployed  the revision Fly test runs, if readable
 * @param {boolean} [state.deployedIsNewer]  Fly test runs a descendant of the candidate
 * @param {{version: string, commit: string}|null} [state.pending]
 * @param {Map<string,string>} state.statuses  context → newest state, for the candidate
 * @param {string[]} state.required  the contexts `ci:local all` posts
 * @param {boolean} state.retry
 */
export function decide({
  candidate,
  deployed,
  deployedIsNewer = false,
  pending = null,
  statuses,
  required,
  retry,
}) {
  const publish = Boolean(pending);
  const deploy = deployed !== candidate && !deployedIsNewer;
  const release = pending ? `v${pending.version} (${short(candidate)})` : short(candidate);
  if (!publish && !deploy)
    return { action: 'none', why: `Fly test already runs ${release}`, publish, deploy };
  const states = required.map((c) => statuses.get(c));
  if (states.every((s) => s === 'success'))
    return { action: 'release', why: `CI already passed on ${release}`, publish, deploy };
  const failed = required.filter((c) => statuses.get(c) === 'failure');
  if (failed.length && !retry)
    return {
      action: 'stop',
      why: `${release} failed ${failed.join(', ')} on an earlier train; fix forward, or pass --retry`,
      publish,
      deploy,
    };
  return { action: 'ci', why: `CI has not passed on ${release} yet`, publish, deploy };
}

/**
 * Whether this train runs the evidence proofs. Pure, for the test.
 * @param {{mode: 'due'|'now'|'never', lastAttempt: Date|null, now: Date}} state
 */
export function evidenceDue({ mode, lastAttempt, now }) {
  if (mode === 'never') return false;
  if (mode === 'now' || !lastAttempt || Number.isNaN(lastAttempt.getTime())) return true;
  return now.getTime() - lastAttempt.getTime() >= EVIDENCE_EVERY_DAYS * 86_400_000;
}

function evidenceDir() {
  return resolve(process.env.OCMGR_EVIDENCE_DIR || join(homedir(), '.ocmgr', 'evidence'));
}

function lastEvidenceAttempt() {
  try {
    return new Date(readFileSync(join(evidenceDir(), 'last-attempt'), 'utf8').trim());
  } catch {
    return null;
  }
}

const short = (sha) => sha.slice(0, 8);

function sh(cmd, args, opts = {}) {
  return spawnSync(cmd, args, { encoding: 'utf8', ...opts });
}
function must(cmd, args, opts = {}) {
  const r = sh(cmd, args, opts);
  if (r.status !== 0)
    throw new Error(
      `${cmd} ${args.slice(0, 3).join(' ')} failed: ${(r.stderr || r.stdout || '').trim()}`,
    );
  return r.stdout.trim();
}

function notify(message) {
  console.log(`release:train: ${message}`);
  if (process.platform !== 'darwin') return;
  sh('osascript', [
    '-e',
    `display notification ${JSON.stringify(message)} with title "Datum release train"`,
  ]);
}

function trainDir() {
  return resolve(process.env.OCMGR_TRAIN_DIR || join(homedir(), '.ocmgr', 'release-train'));
}

/** The repository the worktree belongs to: this checkout, or the one the worktree was made from. */
function commonRoot() {
  const common = must('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd: ROOT,
  });
  return dirname(common);
}

/**
 * The private ocmgr-internal checkout that holds the Fly configs and the
 * deploy script (`scripts/release-local.mjs`). Cloned at `./internal/` inside
 * this checkout by default; `OCMGR_INTERNAL_DIR` points elsewhere.
 */
function internalDir() {
  return resolve(process.env.OCMGR_INTERNAL_DIR || join(commonRoot(), 'internal'));
}

function ensureWorktree(dir, sha) {
  if (!existsSync(join(dir, '.git'))) {
    mkdirSync(dirname(dir), { recursive: true });
    must('git', ['worktree', 'add', '--detach', dir, sha], { cwd: commonRoot() });
    return;
  }
  // Only build output and node_modules may be left over; anything tracked is reset.
  must('git', ['reset', '-q', '--hard'], { cwd: dir });
  must('git', ['checkout', '-q', '--detach', sha], { cwd: dir });
  must('git', ['clean', '-q', '-fd'], { cwd: dir });
}

function deployedRevision() {
  const r = sh('flyctl', ['image', 'show', '--app', APP, '--json'], {
    env: { ...process.env, FLY_NO_UPDATE_CHECK: '1' },
  });
  if (r.status !== 0)
    throw new Error(
      `flyctl image show failed; is flyctl signed in? ${(r.stderr || '').trim().split('\n')[0]}`,
    );
  const first = JSON.parse(r.stdout || '[]')?.[0];
  const labels = typeof first?.Labels === 'string' ? JSON.parse(first.Labels) : first?.Labels;
  const revision = labels?.['org.opencontainers.image.revision'];
  return /^[a-f0-9]{40}$/.test(revision ?? '') ? revision : null;
}

/** The pending release on origin/main (scripts/release-version.mjs), or null. */
async function pendingReleaseOf(repo, ref = 'origin/main') {
  const { pendingRelease } = await import(join(ROOT, 'scripts/release-version.mjs'));
  return pendingRelease({ cwd: repo, ref });
}

function statusesOf(sha, cwd) {
  const repo = must('gh', ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], {
    cwd,
    timeout: 15_000,
  });
  const list = JSON.parse(
    must(
      'gh',
      ['api', `repos/${repo}/commits/${sha}/status`, '--jq', '[.statuses[]|{context,state,id}]'],
      { cwd, timeout: 15_000 },
    ) || '[]',
  );
  const states = new Map();
  const ids = new Map();
  for (const s of list) {
    if (states.has(s.context)) continue; // newest first
    states.set(s.context, s.state);
    ids.set(s.context, s.id);
  }
  return { states, ids };
}

/**
 * Wait until the train's ticket is at the head of the queue and nobody holds
 * the lock. A stale lock (its run killed outright) does not hold anything up:
 * ci:local takes it over. False when `maxWait` minutes pass first.
 */
async function waitTurn(ticket, maxWait) {
  const deadline = Date.now() + maxWait * 60_000;
  let said = false;
  for (;;) {
    const held = lockState();
    const before = ahead(ticket.name);
    if (held.state !== 'held' && !before.length) return true;
    if (Date.now() >= deadline) {
      console.log(
        `release:train: ${held.state === 'held' ? `another local CI run holds ${LOCK} (${describeOwner(held.owner)})` : `${before.length} train(s) queued ahead`} after ${maxWait} min; skipping this train`,
      );
      return false;
    }
    if (!said) {
      console.log(
        `release:train: waiting at the head of the CI queue${held.state === 'held' ? ` for ${describeOwner(held.owner)}` : ''} (at most ${maxWait} min)`,
      );
      said = true;
    }
    await new Promise((resolve) => setTimeout(resolve, WAIT_MS));
  }
}

/** Local CI/evidence takes a priority ticket only when this Mac needs to work. */
async function locally(options, run) {
  const ticket = takeTicket({ targets: ['release:train'], cwd: trainDir() }, PRIORITY.train);
  try {
    if (!(await waitTurn(ticket, options.maxWait))) return 75;
    return await run({ ...process.env, OCMGR_CI_TICKET: ticket.name, OCMGR_CI_PRIORITY: 'train' });
  } finally {
    ticket.release();
  }
}

/**
 * Statuses decide success, including after sleep or loss of SSH. A durable
 * attempt receipt reports queue timeout/setup failure when no status was posted.
 * Polling stops after the queue budget plus six hours, keeping the candidate.
 * Old failure/error statuses on --retry are ignored until their status ID
 * changes (or the new supervisor finishes); polling need not catch every transient pending state.
 */
export async function waitForTrain(
  {
    host,
    candidate,
    attempt,
    required,
    maxWait = 180,
    baseline = new Map(),
    baselineIds = new Map(),
  },
  {
    statuses = () => statusesOf(candidate, commonRoot()),
    probe = remoteTrainState,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log = console.log,
    now = Date.now,
    notification = notify,
  } = {},
) {
  const deadline = now() + maxWait * 60_000 + RECOVERY_MS;
  const oldFailures = new Set(
    required.filter((c) => ['failure', 'error'].includes(baseline.get(c))),
  );
  let delay = 15_000;
  let remoteFinished = false;
  for (;;) {
    if (now() >= deadline) {
      notification(
        `CI wait deadline exceeded on ${host} for ${short(candidate)}; keeping candidate for the next train`,
      );
      return TRAIN_WAIT_TIMEOUT;
    }
    let current;
    try {
      current = await statuses();
    } catch (error) {
      log(`release:train: cannot read statuses yet: ${error.message}; waiting`);
    }
    if (current) {
      const { states, ids = new Map() } = current;
      if (required.every((c) => states.get(c) === 'success')) return 0;
      for (const context of [...oldFailures]) {
        if (
          states.get(context) !== baseline.get(context) ||
          (ids.has(context) &&
            baselineIds.has(context) &&
            ids.get(context) !== baselineIds.get(context))
        )
          oldFailures.delete(context);
      }
      if (required.some((c) => ['failure', 'error'].includes(states.get(c)) && !oldFailures.has(c)))
        return 1;
    }
    // The status read can precede the remote's last status post by a fraction
    // of a second. Only a successful read *after* its receipt can prove a gap.
    if (remoteFinished && current) return 1;
    const state = remoteFinished ? null : await probe(host, candidate, attempt);
    if (state) {
      delay = 15_000;
      if (state.receipt?.phase === 'finished' && state.receipt.code !== 0)
        return state.receipt.code;
      if (state.receipt?.phase === 'finished') {
        remoteFinished = true;
        continue;
      }
      // A reachable machine can prove an interrupted supervisor is gone.
      // Missing receipts can occur briefly between sending go and startup.
      if (state.receipt && state.receipt.phase !== 'finished' && !state.active) return 1;
    } else if (!remoteFinished) {
      log(`release:train: ${host} unreachable; detached CI may still be running; waiting`);
      delay = Math.min(delay * 2, 60_000);
    }
    await sleep(Math.max(0, Math.min(delay, deadline - now())));
  }
}

/** Persist outside the worktree: checkout/clean and a Mac restart must not erase it. */
function candidateFile() {
  return `${trainDir()}.candidate.json`;
}
function savedCandidate() {
  try {
    return JSON.parse(readFileSync(candidateFile(), 'utf8'));
  } catch {
    return null;
  }
}
function rememberCandidate(record) {
  mkdirSync(dirname(candidateFile()), { recursive: true });
  writeFileSync(`${candidateFile()}.tmp`, JSON.stringify(record));
  renameSync(`${candidateFile()}.tmp`, candidateFile());
}
function forgetCandidate() {
  rmSync(candidateFile(), { force: true });
}

/** The runner boundary is injected in tests; null means remote CI never started. */
export async function runTrainCi(
  { host, candidate, targets, maxWait, attempt, required, baseline, baselineIds },
  { remote = runRemote, wait = waitForTrain, local, log = console.log },
) {
  if (host) {
    log(`release:train: CI on ${host} (detached priority queue; polling completion)`);
    const code = await remote({
      host,
      sha: candidate,
      args: targets,
      base: candidate,
      detach: true,
      train: true,
      maxWait,
      attempt,
    });
    if (code === 0)
      return wait({ host, candidate, attempt, required, maxWait, baseline, baselineIds });
    if (code !== null) return code;
    log(
      `release:train: ${host} unavailable or did not accept CI within 60 s; falling back to this Mac`,
    );
  } else log('release:train: no remote selected; falling back to this Mac');
  return local();
}

export function pendingTargets(targets, contextFor, statuses) {
  return targets.filter((target) => statuses.get(contextFor(target)) !== 'success');
}

async function train(options) {
  if (trainActive()) {
    console.log(
      'release:train: previous train is still running or queued here; skipping this train',
    );
    return 0;
  }
  if (options.dryRun) return trainRun(options);
  // This separate guard serializes drivers without blocking PR CI on this Mac.
  const guard = acquire({ targets: ['release:train'], cwd: trainDir() }, `${LOCK}.train`);
  if (!guard.ok) {
    console.log('release:train: previous driver is still running; skipping this train');
    return 0;
  }
  try {
    return await trainRun(options);
  } finally {
    guard.release();
  }
}

async function trainRun(options) {
  const saved = savedCandidate();
  const host = saved?.host || process.env.OCMGR_CI_REMOTE?.trim();
  if (host && remoteLoad(host)?.train) {
    // Reachability breaks the consecutive-offline count even during an overlap.
    // Persist only while holding the driver guard (dry runs never write).
    if (saved?.unreachableTrains && !options.dryRun)
      rememberCandidate({ ...saved, unreachableTrains: 0 });
    console.log(
      `release:train: previous train is still running or queued on ${host}; skipping this train`,
    );
    return 0;
  }
  const { code, candidate, dir } = await releaseMain(options);
  // Evidence rides a train that went well: a main that fails CI fails it too.
  if (!candidate || code !== 0) return code;
  const due = evidenceDue({
    mode: options.evidence,
    lastAttempt: lastEvidenceAttempt(),
    now: new Date(),
  });
  if (!due) return code;
  if (options.dryRun) {
    console.log(`release:train: would run pnpm ci:local evidence on ${short(candidate)}`);
    return code;
  }
  ensureWorktree(dir, candidate);

  const evidence = await locally(options, (env) => {
    mkdirSync(evidenceDir(), { recursive: true });
    writeFileSync(join(evidenceDir(), 'last-attempt'), `${new Date().toISOString()}\n`);
    console.log(`release:train: pnpm ci:local evidence on ${short(candidate)}`);
    return sh(process.execPath, ['scripts/ci-local.mjs', 'evidence'], {
      cwd: dir,
      stdio: 'inherit',
      env,
    }).status;
  });
  if (evidence === 75) return 0;
  if (evidence !== 0) {
    notify(`evidence failed on ${short(candidate)}; see ${evidenceDir()}`);
    return 1;
  }
  notify(`evidence passed on ${short(candidate)}`);
  return code;
}

/** Steps 2–5: the release itself. Returns the exit code, and the commit when it got that far. */
async function releaseMain(options) {
  const repo = commonRoot();
  let candidate;
  const dir = trainDir();
  const done = (code) => ({ code, candidate, dir });
  must('git', ['fetch', '-q', 'origin', 'main'], { cwd: repo });
  // A note update explicitly supersedes an untagged candidate with its fix.
  // A tag freezes the candidate until publication completes.
  const pendingVersion = await pendingReleaseOf(repo);
  const freshCandidate = () => {
    const main = must('git', ['rev-parse', 'origin/main'], { cwd: repo });
    if (!pendingVersion || pendingVersion.commit === main) return main;
    console.log(
      `release:train: v${pendingVersion.version} is pending at ${short(pendingVersion.commit)}; main ${short(main)} rides the next train`,
    );
    return pendingVersion.commit;
  };
  const isAncestor = (older, newer) =>
    sh('git', ['merge-base', '--is-ancestor', older, newer], { cwd: repo }).status === 0;
  let saved = savedCandidate();
  let forceLocal = false;
  candidate = saved?.candidate || freshCandidate();
  const deployed = deployedRevision();
  // A record with nothing left to publish (an ordinary deploy that failed, or a
  // release already published) is overtaken like any other: retrying it would
  // hit the deploy's rollback guard on every train. One that still owes a
  // publication is kept, and publishes without deploying.
  const owesPublication = Boolean(saved?.release && !saved.publicationComplete);
  if (
    saved &&
    !owesPublication &&
    deployed &&
    deployed !== candidate &&
    isAncestor(candidate, deployed)
  ) {
    // A manual or newer release overtook the retained candidate. Retrying
    // that SHA would hit the deploy's rollback guard on every future train.
    console.log(
      `release:train: Fly test already passed retained ${short(candidate)}; checking current main`,
    );
    if (!options.dryRun) forgetCandidate();
    saved = null;
    candidate = freshCandidate();
  }
  // The contexts `ci:local all` posts, which the deploy requires.
  const { TARGETS, contextFor } = await import(join(ROOT, 'scripts/ci-local.mjs'));
  const required = TARGETS.map(contextFor);
  let state =
    saved?.host && !('publicationComplete' in saved)
      ? remoteTrainState(saved.host, candidate, saved.attempt)
      : null;
  let { states: statuses, ids: baselineIds } = statusesOf(candidate, repo);
  if (saved && state) {
    if (saved.unreachableTrains && !options.dryRun)
      rememberCandidate({ ...saved, unreachableTrains: 0 });
    if (state.active) {
      console.log('release:train: previous detached train is running; skipping this train');
      return { code: 0 };
    }
  }
  // A terminal failed remote attempt may be superseded by a reviewed notes
  // update on main, including on the first scheduled run after driver restart.
  if (
    saved &&
    !('publicationComplete' in saved) &&
    !options.retry &&
    pendingVersion &&
    state &&
    !state.active &&
    state.receipt?.phase === 'finished' &&
    !required.every((c) => statuses.get(c) === 'success') &&
    freshCandidate() !== candidate
  ) {
    if (!options.dryRun) forgetCandidate();
    saved = null;
    state = null;
    candidate = freshCandidate();
    ({ states: statuses, ids: baselineIds } = statusesOf(candidate, repo));
  }
  // Allow brief outages, but do not let an unreachable accepted run block forever.
  if (
    saved &&
    !('publicationComplete' in saved) &&
    !required.every((c) => statuses.get(c) === 'success')
  ) {
    if (!state) {
      const createdAt = saved.createdAt ?? Date.now();
      const unreachableTrains = (saved.unreachableTrains ?? 0) + 1;
      if (Date.now() - createdAt < RECOVERY_MS && unreachableTrains < 2) {
        if (!options.dryRun) rememberCandidate({ ...saved, createdAt, unreachableTrains });
        console.log(
          'release:train: previous detached train cannot be reached; skipping this train',
        );
        return { code: 0 };
      }
      notify(
        `CI host ${saved.host} remains unreachable for ${short(candidate)}; forgetting candidate and falling back to this Mac on current main`,
      );
      if (!options.dryRun) forgetCandidate();
      saved = null;
      forceLocal = true;
      candidate = freshCandidate();
      ({ states: statuses, ids: baselineIds } = statusesOf(candidate, repo));
    } else {
      // Its receipt proves it ended, so a retry may safely reserve a new attempt.
      if (state.receipt?.phase === 'finished' && state.receipt.code === 75) {
        if (!options.dryRun) forgetCandidate();
        return { code: 0 };
      }
      if (state.receipt?.phase === 'finished' && state.receipt.code === 0) {
        notify(
          `CI failed on main ${short(candidate)}: detached CI exited 0 but required statuses are not all green (pass --retry to resume)`,
        );
        if (!options.dryRun) forgetCandidate();
        if (!options.retry) return done(1);
      }
      if (state.receipt && !options.retry) {
        notify(`CI failed on main ${short(candidate)}; nothing released (pass --retry to resume)`);
        if (!options.dryRun) forgetCandidate();
        return done(1);
      }
    }
  } else if (
    !saved &&
    required.some((c) => statuses.get(c) === 'pending') &&
    (!options.retry ||
      (process.env.OCMGR_CI_REMOTE?.trim() && !remoteLoad(process.env.OCMGR_CI_REMOTE.trim())))
  ) {
    console.log('release:train: CI statuses are pending; skipping overlapping train');
    return { code: 0 };
  }
  // Saved accepted CI still publishes its own version after newer notes merge.
  const version =
    saved?.release ??
    (pendingVersion?.commit === candidate
      ? pendingVersion
      : saved
        ? await pendingReleaseOf(repo, candidate).then((p) => (p?.commit === candidate ? p : null))
        : null);
  const deployedIsNewer = Boolean(
    version && deployed && deployed !== candidate && isAncestor(candidate, deployed),
  );
  const decision = decide({
    candidate,
    deployed,
    deployedIsNewer,
    pending: saved?.publicationComplete ? null : version,
    statuses,
    required,
    retry: options.retry,
  });
  console.log(
    `release:train: main ${short(candidate)}, Fly test ${deployed ? short(deployed) : 'unknown'}: ${decision.why}`,
  );
  if (decision.action === 'none') {
    if (!options.dryRun) forgetCandidate();
    return done(0);
  }
  if (decision.action === 'stop') {
    notify(decision.why);
    if (!options.dryRun && !saved?.release) forgetCandidate();
    return done(1);
  }
  if (options.dryRun) {
    const ciHost = forceLocal ? 'this Mac' : process.env.OCMGR_CI_REMOTE || 'this Mac';
    const steps = [
      decision.action === 'ci' && `run pnpm ci:local all on ${ciHost} (local fallback)`,
      options.release && decision.publish && `publish v${version.version}`,
      options.release && decision.deploy && 'release',
    ].filter(Boolean);
    console.log(`release:train: would ${steps.join(', then ') || 'stop'} in ${dir}`);
    return done(0);
  }
  ensureWorktree(dir, candidate);
  const node = process.execPath;
  if (decision.action === 'ci') {
    const pending = pendingTargets(TARGETS, contextFor, statuses);
    const targets = pending.length === TARGETS.length ? ['all'] : pending;
    const host = forceLocal ? undefined : saved?.host || process.env.OCMGR_CI_REMOTE?.trim();
    const attempt = randomUUID();
    if (host)
      rememberCandidate({ host, candidate, attempt, createdAt: Date.now(), unreachableTrains: 0 });
    const ci = await runTrainCi(
      {
        host,
        candidate,
        targets,
        maxWait: options.maxWait,
        attempt,
        required,
        baseline: statuses,
        baselineIds,
      },
      {
        local: () => {
          forgetCandidate();
          return locally(
            options,
            (env) =>
              sh(node, ['scripts/ci-local.mjs', ...targets], { cwd: dir, stdio: 'inherit', env })
                .status ?? 1,
          );
        },
      },
    );
    if (ci === TRAIN_WAIT_TIMEOUT) return done(1);
    if (ci !== 0) forgetCandidate();
    if (ci === 75) return { code: 0 }; // overlap or queue timeout: no deploy/evidence
    if (ci !== 0) {
      notify(`CI failed on main ${short(candidate)}; nothing released`);
      return done(1);
    }
  }
  if (pendingTargets(TARGETS, contextFor, statusesOf(candidate, repo).states).length) {
    notify(`CI statuses are not all green on ${short(candidate)}; nothing released`);
    if (!saved?.release) forgetCandidate();
    return done(1);
  }
  if (!options.release) {
    if (!saved?.release) forgetCandidate();
    notify(`CI passed on main ${short(candidate)}; not released (--no-release)`);
    return done(0);
  }
  // Persist before any publication side effect, for local CI as well as remote.
  // Do not retain remote receipt semantics once CI is complete.
  const releaseRecord = {
    candidate,
    release: version,
    image: saved?.image ?? process.env.OCMGR_RELEASE_IMAGE ?? '',
    publicationComplete: saved?.publicationComplete ?? false,
    internalSha: saved?.internalSha,
  };
  rememberCandidate(releaseRecord);
  if (decision.deploy) {
    releaseRecord.internalSha = approvedInternal(internalDir(), releaseRecord.internalSha);
    rememberCandidate(releaseRecord);
  }
  // Remote CI did not install the local dependencies used by Fly's helpers.
  if (sh('pnpm', ['install', '--frozen-lockfile'], { cwd: dir, stdio: 'inherit' }).status !== 0)
    return done(1);
  if (decision.publish) {
    console.log(`release:train: pnpm release:publish v${version.version} on ${short(candidate)}`);
    const published = sh(node, ['scripts/release-version.mjs', 'publish', '--commit', candidate], {
      cwd: dir,
      stdio: 'inherit',
      env: { ...process.env, OCMGR_RELEASE_IMAGE: releaseRecord.image },
    });
    if (published.status !== 0) {
      notify(`publishing v${version.version} failed; next train or --retry will resume it`);
      return done(1);
    }
    rememberCandidate({ ...releaseRecord, publicationComplete: true });
  }
  if (!decision.deploy) {
    forgetCandidate();
    notify(`published v${version.version}; Fly test already runs it or a newer main`);
    return done(0);
  }
  console.log(`release:train: release-local (ocmgr-internal) on ${short(candidate)}`);
  const release = runInternal({
    publicRoot: dir,
    internalDir: internalDir(),
    internalSha: releaseRecord.internalSha,
  });
  if (release !== 0) {
    notify(`release of ${short(candidate)} failed; see the train log`);
    return done(1);
  }
  forgetCandidate();
  notify(`released ${version ? `v${version.version}` : `main ${short(candidate)}`} to Fly test`);
  return done(0);
}

/**
 * The launchd job, as a property list. Pure, for the test.
 *
 * `ProcessType` is `Interactive` because launchd throttles a job that names no
 * type: its CPU and, worse, its disk I/O yield to everything else on the Mac.
 * Every process CI starts inherits that, so checks that read many files can
 * hit test timeouts while CPU-bound suites run at their usual speed. The
 * train is CI the owner is waiting for, not housekeeping, so it runs with
 * the limits of an app: none.
 */
export function launchdPlist({
  node,
  script,
  workingDirectory,
  path,
  times,
  log,
  remote,
  image,
  internal,
}) {
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const intervals = times
    .map((t) => {
      const [hour, minute] = t.split(':').map(Number);
      return `      <dict><key>Hour</key><integer>${hour}</integer><key>Minute</key><integer>${minute}</integer></dict>`;
    })
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key><string>${LABEL}</string>
    <key>ProgramArguments</key>
    <array>
      <string>${esc(node)}</string>
      <string>${esc(script)}</string>
    </array>
    <key>WorkingDirectory</key><string>${esc(workingDirectory)}</string>
    <key>EnvironmentVariables</key>
    <dict>
      <key>PATH</key><string>${esc(path)}</string>
      <key>OCMGR_TRAIN_DIR</key><string>${esc(workingDirectory)}</string>
${internal ? `      <key>OCMGR_INTERNAL_DIR</key><string>${esc(internal)}</string>` : ''}
${remote ? `      <key>OCMGR_CI_REMOTE</key><string>${esc(remote)}</string>` : ''}${
  image ? `\n      <key>OCMGR_RELEASE_IMAGE</key><string>${esc(image)}</string>` : ''
}
    </dict>
    <key>StartCalendarInterval</key>
    <array>
${intervals}
    </array>
    <key>StandardOutPath</key><string>${esc(log)}</string>
    <key>StandardErrorPath</key><string>${esc(log)}</string>
    <key>ProcessType</key><string>Interactive</string>
    <key>LowPriorityIO</key><false/>
    <key>LowPriorityBackgroundIO</key><false/>
  </dict>
</plist>
`;
}

export function schedule(options, { home = homedir(), platform = process.platform } = {}) {
  if (platform !== 'darwin')
    throw new Usage('--install-schedule and --uninstall-schedule use launchd, which is macOS only');
  const plist = join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`);
  const domain = `gui/${process.getuid()}`;
  sh('launchctl', ['bootout', domain, plist]);
  if (options.uninstall) {
    rmSync(plist, { force: true });
    console.log(`release:train: removed ${plist}`);
    return 0;
  }
  const repo = commonRoot();
  must('git', ['fetch', '-q', 'origin', 'main'], { cwd: repo });
  const dir = trainDir();
  ensureWorktree(dir, must('git', ['rev-parse', 'origin/main'], { cwd: repo }));
  const script = join(dir, 'scripts', 'release-train.mjs');
  if (!existsSync(script))
    throw new Usage('origin/main has no scripts/release-train.mjs yet; install after it merges');
  const log = join(home, 'Library', 'Logs', 'ocmgr-release-train.log');
  mkdirSync(dirname(plist), { recursive: true });
  writeFileSync(
    plist,
    launchdPlist({
      node: process.execPath,
      script,
      workingDirectory: dir,
      internal: internalDir(),
      // The PATH this shell has: Homebrew's pnpm, gh, flyctl, docker, pg_dump and age.
      path: process.env.PATH ?? '/usr/bin:/bin',
      times: options.at,
      remote: process.env.OCMGR_CI_REMOTE,
      log,
      // Where a published release's image goes (scripts/release-version.mjs).
      image: process.env.OCMGR_RELEASE_IMAGE,
    }),
  );
  must('launchctl', ['bootstrap', domain, plist]);
  console.log(
    `release:train: scheduled at ${options.at.join(', ')} (local time) from ${script}; log ${log}`,
  );
  console.log(
    'release:train: the Mac must be awake with Docker running; a train missed while asleep runs on wake',
  );
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseArgs(process.argv.slice(2));
    process.exitCode =
      options.install || options.uninstall ? schedule(options) : await train(options);
  } catch (error) {
    console.error(`release:train: ${error.message}`);
    if (!(error instanceof Usage)) notify(`train stopped: ${error.message.slice(0, 120)}`);
    process.exitCode = 2;
  }
}
