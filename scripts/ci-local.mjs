#!/usr/bin/env node
/**
 * Run CI on this machine and record the result on the commit. There is no CI
 * on GitHub Actions (ADR 0055): this is the only place it runs.
 *
 *   pnpm ci:local                    # targeted: what a pull request needs
 *   pnpm ci:local all                # check, Zapier and the ordinary shards
 *   pnpm ci:local all live           # what a release needs
 *   pnpm ci:local check zapier unit  # any subset
 *   pnpm ci:local performance        # the benchmark-gated plan suites (monthly, or by hand)
 *   pnpm ci:local search             # random orders and communities, new ones every day (nightly, by the train)
 *   pnpm ci:local evidence           # image, restore and self-host proofs (monthly, by the train)
 *   pnpm ci:local --base <ref>       # targeted, against another ref than origin/main
 *   pnpm ci:local --no-status unit   # run only; post nothing
 *   pnpm ci:local --detach --wait all  # queue behind any run, in the background
 *   pnpm ci:local --on ci-mac all    # run on another machine over SSH (scripts/ci-remote.mjs)
 *   pnpm ci:local --on auto --detach --wait   # here or on $OCMGR_CI_REMOTE, whichever is free
 *   node scripts/ci-local.mjs zapier # also works before installing workspace dependencies
 *
 * Targets:
 *   targeted  install, build, lint, shellcheck, typecheck, audit, then the test projects
 *             scripts/ci-changed.mjs selects for the change against origin/main
 *             (the packages it touches and their dependents), and the Zapier
 *             contract when deploy/zapier changed. Runs live for LIVE_TRIGGERS.
 *             A pull request merges on it.
 *   live      serial host-reporting and attention suites, outside `all`
 *   check     install, build, lint, shellcheck, typecheck, audit
 *   zapier    the Zapier app contract (npm ci, test, validate)
 *   unit, engine, database   the test shards in scripts/ci-shards.json
 *   performance              scripts/ci-performance.json, serially, with
 *             DATABASE_PERFORMANCE_BENCHMARK=1; not part of `all`
 *   search    scripts/ci-search.json: the seeded random tests with new seeds every
 *             day and more time; not part of `all`
 *   evidence  scripts/evidence/: the image on both architectures (sharp, pg_dump,
 *             age, HEALTHCHECK, doctor), a backup restored from a bucket, and
 *             the self-host compose sequence; keeps its records in
 *             $OCMGR_EVIDENCE_DIR (default ~/.ocmgr/evidence); not part of `all`
 *
 * Each result is posted as a `local / <target>` commit status (shards as
 * `local / test (<shard>)`), marked as having run on a workstation.
 * The release train in ocmgr-internal requires RELEASE_TARGETS on main.
 *
 * It refuses a dirty tree (a status must describe a commit), refuses a commit
 * GitHub has not seen unless `--no-status`, runs at low priority, one target at
 * a time, and takes a machine-wide lock so two clones do not run at once (load
 * above ~100 makes vitest time out for everyone).
 *
 * Another machine: `--on <ssh host>` pushes the commit to that host and runs
 * this same script there, in a worktree of its own, under that host's lock;
 * `--on auto` prefers this machine and uses $OCMGR_CI_REMOTE only when this
 * machine is busy and the remote is idle (no train held or queued).
 * scripts/ci-remote.mjs describes host setup and routing. Statuses posted there name the machine (OCMGR_CI_MACHINE).
 *
 * Surviving the session that started it:
 *   --detach  start the run in its own session, logging to
 *             $OCMGR_CI_LOG_DIR (default ~/.ocmgr/ci-runs), and return at
 *             once, exit 0 meaning started rather than passed: the result is
 *             the commit status, and the log's last line is
 *             `ci:local: finished, exit <code>`. A terminal closing or an agent
 *             session restarting cannot signal it; `kill -TERM <pid>` still
 *             stops it cleanly.
 *   --wait    wait for the machine lock instead of refusing, in turn: the run
 *             takes a ticket (scripts/ci-lock.mjs) and tries the lock only
 *             when no earlier ticket is live, so waiting runs go first in,
 *             first out. A release train's tickets come before all others.
 *             Without --wait, a run refuses while others are queued.
 *   The lock records its driver and the process group of its current step
 *   (scripts/ci-lock.mjs), so a lock whose driver and step are both gone is
 *   taken over rather than blocking every later run.
 *   Test runs resume (scripts/ci-resume.mjs): a shard or targeted run that was
 *   interrupted or failed reruns, on the same commit, only the files that had
 *   not passed there, and a failed run reruns its failing files once before
 *   it is called a failure. The status says when either happened.
 */
import { spawn, spawnSync } from 'node:child_process';
import {
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { arch, constants, homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  acquire,
  ahead,
  describeOwner,
  lockPath,
  lockState,
  PRIORITY,
  takeTicket,
} from './ci-lock.mjs';
import { ledgerPath, readLedger, remainingFiles, sealLedger } from './ci-resume.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SHARDS = Object.keys(JSON.parse(readFileSync(join(ROOT, 'scripts/ci-shards.json'), 'utf8')));
/** What `all` runs. */
export const TARGETS = ['check', 'zapier', ...SHARDS];
/** Release trains require the ordinary checks plus both live suites. */
export const RELEASE_TARGETS = [...TARGETS, 'live'];
/** Individually selectable targets outside `all`. */
export const EXTRA_TARGETS = ['targeted', 'performance', 'search', 'evidence', 'live'];
const DEFAULT = ['targeted'];
/** The first seed of a day's search. Days are far enough apart never to share one. */
export const searchSeeds = (now) => Math.floor(now.getTime() / 86_400_000) * 10_000;
const searchConfig = () => JSON.parse(readFileSync(join(ROOT, 'scripts/ci-search.json'), 'utf8'));
/** Named in each status description; set on another machine by `--on` (scripts/ci-remote.mjs). */
const MACHINE = process.env.OCMGR_CI_MACHINE || 'a workstation';
const SHELLCHECK_IMAGE = 'koalaman/shellcheck:v0.10.0';
const REPORTER = fileURLToPath(new URL('./ci-progress-reporter.mjs', import.meta.url));
/** How often `--wait` looks at the queue and the lock again. Reading them is cheap. */
const WAIT_MS = Number(process.env.OCMGR_CI_WAIT_MS ?? 5_000);
/** Shellchecked with the deploy scripts; absent from the copies some tests make. */
const EVIDENCE_SCRIPTS = (() => {
  try {
    return readdirSync(join(ROOT, 'scripts/evidence'))
      .filter((name) => name.endsWith('.sh'))
      .sort()
      .map((name) => `scripts/evidence/${name}`);
  } catch {
    return [];
  }
})();

class CheckoutChanged extends Error {}
class CleanupUnconfirmed extends Error {}
class Interrupted extends Error {
  constructor(signal) {
    super(`interrupted by ${signal}; no further targets will run`);
    this.exitCode = 128 + constants.signals[signal];
  }
}

/** The commit-status context a target posts, and the hosted deploy requires. */
export const contextFor = (target) =>
  SHARDS.includes(target) ? `local / test (${target})` : `local / ${target}`;

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();

async function main() {
  const args = process.argv.slice(2);
  // A detached run's log records its exit even without commit statuses: end
  // it with one line a person or an agent can look for.
  if (process.env.OCMGR_CI_DETACHED === '1')
    process.on('exit', (code) => console.log(`ci:local: finished, exit ${code}`));
  let post = true;
  let base = 'origin/main';
  let wait = false;
  let detach = false;
  let on = null;
  const chosen = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--no-status') post = false;
    else if (a === '--wait') wait = true;
    else if (a === '--detach') detach = true;
    else if (a === '--on') {
      on = args[++i] ?? '';
      if (!on || on.startsWith('-')) fail('--on requires an SSH host, `auto` or `local`');
    } else if (a === '--base') {
      base = args[++i] ?? '';
      if (!base || base.startsWith('-')) fail('--base requires a git ref');
    } else if (a.startsWith('-')) fail(`Unknown option: ${a}`);
    else if (a !== 'all' && !TARGETS.includes(a) && !EXTRA_TARGETS.includes(a))
      fail(`Unknown CI target: ${a} (targets: all, ${[...EXTRA_TARGETS, ...TARGETS].join(', ')})`);
    else chosen.push(a);
  }
  const known = [...EXTRA_TARGETS, ...TARGETS];
  const targets = chosen.length
    ? known.filter((t) => chosen.includes(t) || (chosen.includes('all') && TARGETS.includes(t)))
    : DEFAULT;

  if (out('git', ['status', '--porcelain']) !== '')
    fail('the working tree is dirty; commit first, so the result describes a commit');
  const sha = out('git', ['rev-parse', 'HEAD']);
  if (!sha) fail('not a git checkout');
  if (on && on !== 'local') {
    const remote = await import('./ci-remote.mjs');
    let host = on;
    if (on === 'auto') {
      host = process.env.OCMGR_CI_REMOTE;
      if (!host) fail('--on auto needs OCMGR_CI_REMOTE, the SSH host of the other machine');
      const local = remote.localLoad();
      const choice = remote.chooseMachine({
        local,
        remote: local.busy ? remote.remoteLoad(host) : null,
        detach,
      });
      console.log(`ci:local: --on auto chose ${choice === 'local' ? 'this machine' : host}`);
      if (choice === 'local') host = null;
    }
    if (host) {
      process.exitCode = await remote.runRemote({ host, sha, args, base, detach });
      return;
    }
  }
  if (detach)
    return detached(
      withoutOn(args).filter((a) => a !== '--detach'),
      sha,
      targets,
    );

  // What `targeted` runs, decided before anything starts so the checks below
  // ask only for the tools it needs.
  let selection;
  if (targets.includes('targeted')) {
    if (base === 'origin/main' && run('git', ['fetch', '-q', 'origin', 'main']).status !== 0)
      console.error('ci:local: git fetch origin main failed; comparing with the local origin/main');
    try {
      selection = (await import('./ci-changed.mjs')).selectChanged({ base, root: ROOT });
    } catch (error) {
      fail(`cannot work out what changed against ${base}: ${error.message}`);
    }
    console.log(
      `ci:local: targeted against ${base} (merge base ${selection.mergeBase.slice(0, 8)}, ${selection.reason}): ${selection.full ? 'every' : selection.projects.length} test project(s)${selection.zapier ? ' and the Zapier contract' : ''}`,
    );
    if (selection.live)
      console.log(`  and the live host-reporting suites (${selection.liveBecause} changed)`);
    for (const project of selection.projects) console.log(`  ${project}`);
  }
  const shardProjects = JSON.parse(readFileSync(join(ROOT, 'scripts/ci-shards.json'), 'utf8'));
  const selects = (shard) =>
    targets.includes(shard) ||
    (selection?.projects.some((p) => shardProjects[shard]?.includes(p)) ?? false);

  let repo = null;
  if (post) {
    repo = out('gh', ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner']);
    if (!repo) fail('gh cannot see this repository; run `gh auth status`, or pass --no-status');
    if (out('gh', ['api', `repos/${repo}/commits/${sha}`, '--jq', '.sha']) !== sha)
      fail(`GitHub has not seen ${sha.slice(0, 8)}; push it first, or pass --no-status`);
  }

  // Only this run's latest intent may be replayed: a later checkout error,
  // for example, supersedes an earlier success even if that success reached GitHub.
  const statuses = new Map();
  const postStatus = async (target, intended) => {
    const delays = [2_000, 5_000, 15_000, 30_000];
    for (let attempt = 0; attempt <= delays.length; attempt++) {
      if (attempt) await new Promise((resolve) => setTimeout(resolve, delays[attempt - 1]));
      const r = await runAsync('gh', [
        'api',
        '-X',
        'POST',
        `repos/${repo}/statuses/${sha}`,
        '-f',
        `state=${intended.state}`,
        '-f',
        `context=${contextFor(target)}`,
        '-f',
        `description=${intended.description}`,
      ]);
      if (r.status === 0) {
        intended.posted = true;
        return;
      }
      if (attempt < delays.length)
        console.error(
          `ci:local: retrying the ${target} status (${intended.state}) in ${delays[attempt] / 1000} s`,
        );
      else console.error(`ci:local: could not post the ${target} status: ${r.stderr.trim()}`);
    }
  };
  const status = async (target, state, description) => {
    if (!post) return;
    const intended = { state, description, posted: false };
    statuses.set(target, intended);
    await postStatus(target, intended);
  };

  const live = targets.includes('live') || selection?.live ? await import('./ci-live.mjs') : null;
  let hosts;
  if (live) {
    let problems;
    try {
      hosts = live.liveHostEnv();
      problems = live.checkLivePrereqs(hosts);
    } catch (error) {
      problems = [
        `OCMGR_LIVE_HOSTS_ENV cannot be read: ${error.message}`,
        ...live.checkLivePrereqs({ values: process.env }),
      ];
    }
    if (problems.length) {
      const description =
        `live prerequisites missing on ${MACHINE}: ${problems.map((p) => p.split(' ')[0]).join(', ')}`.slice(
          0,
          140,
        );
      if (targets.includes('live')) await status('live', 'failure', description);
      if (selection?.live) await status('targeted', 'failure', description);
      fail(`the live suites need:\n  - ${problems.join('\n  - ')}`);
    }
  }
  const shards = targets.filter((t) => SHARDS.includes(t));
  const testing =
    shards.length ||
    selection ||
    live ||
    targets.includes('performance') ||
    targets.includes('search');
  if (
    !live &&
    (testing || targets.includes('evidence')) &&
    run('docker', ['info'], { stdio: 'ignore' }).status !== 0
  )
    fail('Docker is not running (open -a Docker); the database-backed suites need it');
  if (targets.includes('evidence') && out('python3', ['--version']) === null)
    fail('the evidence target needs python3');
  if (selects('database')) {
    const pg = out('pg_dump', ['--version']) ?? '';
    const major = Number(/\b(\d+)\./.exec(pg)?.[1] ?? 0);
    if (major < 17)
      fail('the database shard needs pg_dump 17 or newer (brew install postgresql@17)');
    if (out('age', ['--version']) === null) fail('the database shard needs age (brew install age)');
  }
  // shellcheck from the PATH, else the pinned image (Homebrew builds it from
  // source on older macOS, which takes hours).
  let shellcheck;
  if (targets.includes('check') || selection) {
    if (out('shellcheck', ['--version']) !== null) shellcheck = ['shellcheck'];
    else if (run('docker', ['info'], { stdio: 'ignore' }).status === 0)
      shellcheck = [
        'docker',
        'run',
        '--rm',
        '-v',
        `${ROOT}:/mnt:ro`,
        '-w',
        '/mnt',
        SHELLCHECK_IMAGE,
      ];
    else fail('the check target needs shellcheck (brew install shellcheck) or Docker');
  }
  if ((targets.includes('zapier') || selection?.zapier) && out('npm', ['--version']) === null)
    fail('the zapier target needs npm');

  const lock = lockPath();
  const holder = {
    sha,
    targets,
    cwd: ROOT,
    step: null,
    priority: process.env.OCMGR_CI_PRIORITY,
    attempt: process.env.OCMGR_CI_TRAIN_ATTEMPT,
  };
  // The release train queues ahead of every other run, and hands this run the
  // ticket it waited with (OCMGR_CI_TICKET), so the two never queue apart.
  const priority = process.env.OCMGR_CI_PRIORITY === 'train' ? PRIORITY.train : PRIORITY.run;
  let ticket = process.env.OCMGR_CI_TICKET || null;
  const queued = () => ahead(ticket, priority, lock);
  const attempt = () => (queued().length ? { ok: false, ...lockState(lock) } : acquire(holder));
  let held = attempt();
  if (!held.ok && wait) {
    const mine = ticket ? null : takeTicket({ sha, targets, cwd: ROOT }, priority, lock);
    ticket ??= mine.name;
    console.log(
      `ci:local: waiting for ${lock}${held.state === 'held' ? `, held by ${describeOwner(held.owner)}` : ''}; ${queued().length} queued ahead`,
    );
    try {
      while (!held.ok) {
        await new Promise((resolve) => setTimeout(resolve, WAIT_MS));
        held = attempt();
      }
    } finally {
      mine?.release();
    }
  }
  if (!held.ok)
    fail(
      held.state === 'held'
        ? `another local CI run holds ${lock}: ${describeOwner(held.owner)}. Pass --wait to queue behind it, or remove the directory if none is running`
        : `${queued().length} local CI run(s) are queued for ${lock}. Pass --wait to queue behind them`,
    );
  if (held.reclaimed)
    console.log(`ci:local: took over a stale lock from ${describeOwner(held.reclaimed)}`);
  const release = () => held.release();
  /** Extra words for the current target's status: resumed files, reruns. */
  let notes = [];
  const done = new Set();
  let interrupted;
  let activeStep;
  let forceTimer;
  let cleanupUnconfirmed = false;
  const signalStep = (signal) => {
    if (!activeStep?.pid) return;
    try {
      if (process.platform === 'win32') activeStep.kill(signal);
      else process.kill(-activeStep.pid, signal);
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  };
  const interruptStep = (signal) => {
    interrupted ??= signal;
    signalStep(signal);
    // Give test/container cleanup a chance to finish, then stop only this
    // step's group even when its wrapper or a descendant ignores the signal.
    if (activeStep?.pid && !forceTimer) {
      forceTimer = setTimeout(() => {
        try {
          signalStep('SIGKILL');
        } catch (error) {
          console.error(`ci:local: could not stop CI step group: ${error.message}`);
        }
      }, 5_000);
    }
  };
  const handlers = ['SIGINT', 'SIGTERM', 'SIGHUP'].map((signal) => {
    const handler = () => interruptStep(signal);
    process.on(signal, handler);
    return [signal, handler];
  });

  const assertCheckout = () => {
    if (out('git', ['rev-parse', 'HEAD']) !== sha || out('git', ['status', '--porcelain']) !== '')
      throw new CheckoutChanged(
        'the checkout changed during CI; results cannot certify the captured commit. Commit your changes and rerun.',
      );
  };
  const assertRunning = async () => {
    // Deliver signals queued while a short synchronous git/status command ran
    // before another long-running target is allowed to start.
    // A check-phase immediate can run before libuv dispatches a queued signal;
    // the timer gives its signal watcher a poll turn before handlers disappear.
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (interrupted) throw new Interrupted(interrupted);
  };
  const step = async (cmd, cmdArgs, opts = {}) => {
    await assertRunning();
    assertCheckout();
    await assertRunning();
    activeStep = spawn('nice', ['-n', '15', cmd, ...cmdArgs], {
      cwd: ROOT,
      stdio: 'inherit',
      ...opts,
      // Forward driver-only signals to this step and its descendants, never
      // to the terminal or another review/test process on the machine.
      detached: process.platform !== 'win32',
    });
    // The step's group, so a later run can tell this lock is still in use
    // even if this driver is killed outright.
    if (activeStep.pid) held.update({ step: activeStep.pid });
    const result = await new Promise((resolve) => {
      activeStep.once('error', (error) => resolve({ error }));
      activeStep.once('close', (code, signal) => resolve({ code, signal }));
    });
    if (result.error) {
      activeStep = undefined;
      throw result.error;
    }
    const childSignal =
      result.signal ??
      Object.entries(constants.signals).find(([, number]) => result.code === 128 + number)?.[0];
    if (!interrupted && childSignal) interruptStep(childSignal);
    if (interrupted && process.platform !== 'win32' && activeStep.pid) {
      // A wrapper may exit before Vitest/Postgres cleanup in its descendants.
      // Keep the machine lock until this exact step group has finished too.
      const cleanupDeadline = Date.now() + 10_000;
      const refuseUnconfirmedCleanup = (code) => {
        cleanupUnconfirmed = true;
        throw new CleanupUnconfirmed(
          `could not confirm CI step cleanup${code ? ` (${code})` : ''}; retained lock at ${lock}. Inspect process group ${activeStep.pid} and remove the lock only after it exits.`,
        );
      };
      let deniedProbes = 0;
      for (;;) {
        try {
          process.kill(-activeStep.pid, 0);
          deniedProbes = 0;
        } catch (error) {
          if (error.code === 'ESRCH') break;
          // A group can briefly refuse a probe while its final member exits.
          // Permission failure is uncertainty, never proof of an empty group.
          if (error.code !== 'EPERM') refuseUnconfirmedCleanup(error.code);
          if (++deniedProbes >= 20) refuseUnconfirmedCleanup(error.code);
        }
        if (Date.now() >= cleanupDeadline) refuseUnconfirmedCleanup();
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    clearTimeout(forceTimer);
    forceTimer = undefined;
    activeStep = undefined;
    held.update({ step: null });
    if (interrupted) throw new Interrupted(interrupted);
    // A long-running step can observe edits or a different HEAD. Ignored build
    // outputs are fine; source changes invalidate the certification itself.
    assertCheckout();
    return result.code === 0;
  };

  /**
   * One vitest run over named projects, with the environment a shard gets.
   * With `resume` (the ledger's name), files that already passed on this
   * commit are left out, and a failed run reruns its failing files once.
   */
  const vitest = async (projects, { maxWorkers = '2', filters = [], env = {}, resume } = {}) => {
    const projectArgs = projects.flatMap((name) => ['--project', name]);
    const run = (files, progress) => {
      if (progress) sealLedger(progress);
      return step(
        'pnpm',
        [
          'exec',
          'vitest',
          'run',
          '--maxWorkers',
          maxWorkers,
          ...projectArgs,
          ...(progress ? ['--reporter', 'default', '--reporter', REPORTER] : []),
          ...filters,
          ...files,
        ],
        {
          // The database-backed suites and the backup suites fail rather than skip.
          env: {
            ...process.env,
            OCMGR_REQUIRE_DOCKER: '1',
            OCMGR_HOST_REPORTING_LIVE: '0',
            OCMGR_REQUIRE_BACKUP_TOOLS: '1',
            // undefined drops an inherited value: spawn omits undefined variables.
            OCMGR_CI_PROGRESS: progress,
            ...env,
          },
        },
      );
    };
    if (!resume || filters.length) return run([]);

    const ledger = ledgerPath(sha, resume);
    mkdirSync(dirname(ledger), { recursive: true });
    let found = readLedger(ledger);
    if (found.tainted) {
      console.log(
        'ci:local: an earlier run on this commit reported unhandled errors; running every file',
      );
      rmSync(ledger, { force: true });
      found = readLedger(ledger);
    }
    let files = [];
    if (found.done.size) {
      const listed = listTestFiles(projectArgs);
      if (listed) {
        const remaining = remainingFiles(listed, found, ROOT);
        if (!remaining.length) {
          console.log(
            `ci:local: all ${listed.length} test file(s) already passed on ${sha.slice(0, 8)}`,
          );
          notes.push(`all ${listed.length} files passed earlier`);
          return true;
        }
        console.log(
          `ci:local: resuming: ${listed.length - remaining.length} of ${listed.length} test file(s) already passed on ${sha.slice(0, 8)}; running ${remaining.length}`,
        );
        notes.push(`resumed ${listed.length - remaining.length}/${listed.length} files`);
        files = remaining.map((entry) => entry.file);
      } else console.log('ci:local: could not list test files; running every file');
    }
    if (await run(files, ledger)) return true;

    // A failure in named files may be a flake: rerun those files once. A run
    // with unhandled errors, or none attributed to a file, is a failure.
    found = readLedger(ledger);
    if (found.tainted || !found.failed.size) return false;
    const failed = [...found.failed.values()];
    console.log(
      `ci:local: rerunning ${failed.length} failed test file(s) once:\n${failed.map((f) => `  ${f.project}  ${f.file}`).join('\n')}`,
    );
    const ok = await run(
      failed.map((entry) => entry.file),
      ledger,
    );
    if (ok) {
      console.log(`ci:local: passed on rerun (flaky): ${failed.map((f) => f.file).join(', ')}`);
      notes.push(`${failed.length} flaky file(s) passed on rerun`);
    }
    return ok;
  };

  // An explicit `targeted live` can select the same suites twice. Share
  // that one run between the two statuses, including any failure.
  let liveRun;
  /** The target-specific steps after any shared workspace build. */
  const work = {
    targeted: async () =>
      (await work.check()) &&
      (!selection.zapier || (await work.zapier())) &&
      (await vitest(selection.projects, { resume: 'targeted' })) &&
      (!selection.live || (await work.live())),
    live: () => (liveRun ??= work.runLive()),
    runLive: async () => {
      // The shared pnpm -r build already runs apps/web's vite build.
      const image = live.outpostImage();
      if (
        !(await step('docker', ['image', 'inspect', image], { stdio: 'ignore' })) &&
        !(await step('docker', [
          'build',
          '-t',
          image,
          '-f',
          'deploy/events/Dockerfile.outpost',
          '.',
        ]))
      )
        return false;
      if (
        !(await step('pnpm', [
          '--filter',
          '@ocmgr/web',
          'exec',
          'playwright',
          'install',
          'chromium',
          '--only-shell',
        ]))
      )
        return false;
      // Linux needs Chromium's system libraries, which only root can install.
      // Fail here, in seconds, rather than midway through the first suite.
      if (
        !(await step('pnpm', [
          '--filter',
          '@ocmgr/web',
          'exec',
          'node',
          '-e',
          "require('playwright').chromium.launch().then((b) => b.close(), (e) => { console.error(e.message); process.exit(1); })",
        ]))
      ) {
        console.error(
          'ci:local: Chromium cannot start. On Linux, install its system packages once, as root:\n' +
            '  sudo env "PATH=$PATH" pnpm --filter @ocmgr/web exec playwright install-deps chromium-headless-shell',
        );
        notes.push('Chromium cannot start; see the log');
        return false;
      }
      // No ledger: every run starts both disposable fixtures afresh. Like the
      // shards, a failure reruns once (a few minutes) before it blocks a release.
      notes.unshift('live suites ran');
      const suites = () =>
        vitest([], {
          maxWorkers: '1',
          filters: ['--no-file-parallelism', '--reporter=verbose', ...live.LIVE_TESTS],
          env: { ...hosts.values, OCMGR_HOST_REPORTING_LIVE: '1' },
        });
      if (await suites()) return true;
      console.log('ci:local: rerunning the live suites once');
      if (!(await suites())) return false;
      console.log('ci:local: live suites passed on rerun (flaky)');
      notes.push('live passed on rerun (flaky)');
      return true;
    },
    performance: async () => {
      const { projects, filters } = JSON.parse(
        readFileSync(join(ROOT, 'scripts/ci-performance.json'), 'utf8'),
      );
      // Serially, so a bound measures its query rather than its neighbours.
      return vitest(projects, {
        maxWorkers: '1',
        filters,
        env: { DATABASE_PERFORMANCE_BENCHMARK: '1' },
      });
    },
    search: async () => {
      const { projects, filters, seconds, orders, communities } = searchConfig();
      const seeds = searchSeeds(new Date());
      const range = (count) => `${seeds}-${seeds + count - 1}`;
      console.log(`ci:local: searching from seed ${seeds}`);
      return vitest(projects, {
        filters,
        env: {
          CONCURRENCY_SEEDS: range(orders),
          CONCURRENCY_SECONDS: String(seconds),
          NUMBERS_SEEDS: range(communities),
        },
      });
    },
    check: async () =>
      (await step('pnpm', ['lint'])) &&
      (await step(shellcheck[0], [
        ...shellcheck.slice(1),
        'deploy/droplet/install.sh',
        'deploy/entrypoint.sh',
        'scripts/live-host-prereqs.sh',
        'apps/api/test/host-reporting/certificates.sh',
        ...EVIDENCE_SCRIPTS,
      ])) &&
      (await step('pnpm', ['typecheck'])) &&
      (await step('pnpm', ['audit', '--audit-level', 'high', '--prod'])),
    evidence: async () => {
      // Independent proofs continue after a failure; restore needs the native image.
      const dir = join(
        process.env.OCMGR_EVIDENCE_DIR ?? join(homedir(), '.ocmgr', 'evidence'),
        `${new Date().toISOString().slice(0, 10)}-${sha.slice(0, 8)}`,
      );
      mkdirSync(dir, { recursive: true });
      const native = arch() === 'arm64' ? 'arm64' : 'amd64';
      const others = (process.env.OCMGR_EVIDENCE_ARCHES ?? 'amd64,arm64')
        .split(',')
        .map((a) => a.trim())
        .filter((a) => a && a !== native);
      const env = {
        ...process.env,
        OCMGR_EVIDENCE_OUT: dir,
        OCMGR_EVIDENCE_RUN_ID: `ev${process.pid}`,
      };
      const proof = (script, ...rest) =>
        step('bash', [`scripts/evidence/${script}.sh`, ...rest], { env });
      const results = {};
      results[`image-${native}`] = await proof('image', native);
      results.restore = results[`image-${native}`]
        ? await proof('restore', `ocmgr:evidence-${native}`)
        : false;
      results.selfhost = await proof('selfhost');
      // The other architecture under emulation, last: it is the slow one.
      for (const other of others) results[`image-${other}`] = await proof('image', other);
      writeFileSync(
        join(dir, 'summary.json'),
        `${JSON.stringify({ commit: sha, date: new Date().toISOString(), results }, null, 2)}\n`,
      );
      console.log(`ci:local: evidence kept in ${dir}`);
      return Object.values(results).every(Boolean);
    },
    zapier: async () => {
      const cwd = join(ROOT, 'deploy/zapier');
      return (
        (await step('npm', ['ci', '--ignore-scripts'], { cwd })) &&
        (await step('npm', ['test'], { cwd })) &&
        (await step('npm', ['run', 'validate'], { cwd }))
      );
    },
    // scripts/ci-shards.mjs is the same run by hand, without the ledger.
    shard: (shard) => vitest(shardProjects[shard], { resume: shard }),
  };

  // A search gates nothing, so one that hangs must not keep a release waiting,
  // whether it hangs in its tests or in the install and build before them.
  const minutes = targets.join() === 'search' ? searchConfig().minutes : 0;
  const limit =
    minutes &&
    setTimeout(() => {
      console.error(`ci:local: the search took more than ${minutes} minutes; stopping it`);
      interruptStep('SIGTERM');
    }, minutes * 60_000);

  let failed = 0;
  try {
    assertCheckout();
    for (const t of targets) await status(t, 'pending', `queued on ${MACHINE}`);
    // Zapier installs its own; evidence builds images from the commit itself.
    if (targets.some((target) => target !== 'zapier' && target !== 'evidence')) {
      console.log(`ci:local: ${sha.slice(0, 8)}: install and build`);
      let ready = await step('pnpm', ['install', '--frozen-lockfile']);
      if (ready) {
        // Binary-driving shards use the standalone harness's fingerprint. Only
        // publish it after the full build and both checkout checks have passed.
        const recordBuild = testing
          ? (await import('../packages/db/test/cli-build.ts')).beginCliBuild()
          : undefined;
        ready = await step('pnpm', ['build']);
        if (ready) recordBuild?.();
      }
      if (!ready) {
        for (const t of targets) await status(t, 'error', 'install or build failed');
        failed = targets.length;
        return;
      }
    }
    for (const target of targets) {
      const start = Date.now();
      notes = [];
      console.log(`ci:local: ${target}`);
      const ok = await (SHARDS.includes(target) ? work.shard(target) : work[target]());
      const minutes = ((Date.now() - start) / 60000).toFixed(1);
      if (!ok) failed++;
      done.add(target);
      assertCheckout();
      const scope =
        target === 'targeted'
          ? `, ${selection.full ? 'every' : selection.projects.length} project(s) vs ${selection.mergeBase.slice(0, 8)}`
          : '';
      await status(
        target,
        ok ? 'success' : 'failure',
        // GitHub cuts a status description at 140 characters.
        `${ok ? 'passed' : 'failed'} in ${minutes} min on ${MACHINE}${scope}${notes.map((n) => `; ${n}`).join('')}`.slice(
          0,
          140,
        ),
      );
      // Also deliver a signal queued by the final status command: there may
      // be no next step to yield before removing the handlers and lock.
      await assertRunning();
      console.log(`ci:local: ${target} ${ok ? 'passed' : 'FAILED'} in ${minutes} min`);
    }
  } catch (error) {
    if (error instanceof Interrupted || error instanceof CleanupUnconfirmed) {
      for (const t of targets) if (!done.has(t)) await status(t, 'error', 'interrupted');
      process.exitCode = interrupted ? 128 + constants.signals[interrupted] : 1;
      console.error(`ci:local: ${error.message}`);
      return;
    }
    if (!(error instanceof CheckoutChanged)) {
      for (const t of targets) if (!done.has(t)) await status(t, 'error', 'could not run CI step');
      throw error;
    }
    // Include completed contexts: a later step may reveal drift after an
    // earlier success, and no selected context should retain stale evidence.
    for (const t of targets)
      await status(t, 'error', 'checkout changed during local CI; rerun required');
    failed = targets.length;
    console.error(`ci:local: ${error.message}`);
  } finally {
    clearTimeout(limit);
    // Keep the lock and signal handlers until reconciliation finishes, including
    // early returns for install failures and interruptions. Never infer a result
    // from another run or replace this run's recorded description.
    for (const [target, intended] of statuses) {
      if (intended.posted) continue;
      await postStatus(target, intended);
      if (intended.posted)
        console.log(
          `ci:local: reposted the ${target} status (${intended.state}) after an earlier post failed`,
        );
      else
        console.error(
          `ci:local: the ${target} status never reached GitHub (wanted ${intended.state}); status publication does not change the run's exit code`,
        );
    }
    // Keep both the last-resort kill and the machine gate while cleanup is
    // unconfirmed. A later run must not overlap an uncertain descendant.
    if (!cleanupUnconfirmed) clearTimeout(forceTimer);
    for (const [signal, handler] of handlers) process.off(signal, handler);
    if (!cleanupUnconfirmed) release();
    if (interrupted) process.exitCode = 128 + constants.signals[interrupted];
    else if (failed) process.exitCode = 1;
  }
}

function listTestFiles(projectArgs) {
  const listed = out('pnpm', ['exec', 'vitest', 'list', '--filesOnly', '--json', ...projectArgs]);
  try {
    const files = JSON.parse(listed ?? '');
    return Array.isArray(files) && files.length ? files : null;
  } catch {
    return null;
  }
}

/**
 * Start this same run in its own session and return. Its own session means a
 * signal sent to the terminal, or to the process tree of an agent session
 * that started it, never reaches it; once this process exits it belongs to
 * init.
 */
function detached(args, sha, targets) {
  const dir = process.env.OCMGR_CI_LOG_DIR ?? join(homedir(), '.ocmgr', 'ci-runs');
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const log = join(dir, `${stamp}-${sha.slice(0, 8)}-${targets.join('-')}.log`);
  const fd = openSync(log, 'a');
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), ...args], {
    cwd: ROOT,
    detached: process.platform !== 'win32',
    stdio: ['ignore', fd, fd],
    env: { ...process.env, OCMGR_CI_DETACHED: '1' },
  });
  closeSync(fd);
  child.unref();
  const found = lockState();
  const when =
    found.state !== 'held'
      ? 'starting now'
      : args.includes('--wait')
        ? `queued behind ${describeOwner(found.owner)}`
        : `refusing at once, since ${describeOwner(found.owner)} holds the lock; pass --wait to queue`;
  console.log(`ci:local: detached as pid ${child.pid}, ${when}; log ${log}`);
  // Exit 0 here means started, not passed: say so where an agent reads it.
  console.log(
    `ci:local: this command does not wait for the result. The run posts its ${targets.map((t) => `\`${contextFor(t)}\``).join(', ')} status${targets.length > 1 ? 'es' : ''} when it ends, and its log ends with "ci:local: finished, exit <code>"`,
  );
  console.log(`ci:local: follow with: tail -f ${JSON.stringify(log)}`);
}

/** These arguments without `--on <machine>`: a run already placed must not be placed again. */
function withoutOn(args) {
  return args.filter((a, i) => a !== '--on' && args[i - 1] !== '--on');
}

function fail(message) {
  console.error(`ci:local: ${message}`);
  process.exit(2);
}

function run(cmd, cmdArgs, opts = {}) {
  return spawnSync(cmd, cmdArgs, { cwd: ROOT, encoding: 'utf8', ...opts });
}

function out(cmd, cmdArgs) {
  const r = run(cmd, cmdArgs);
  return r.status === 0 ? r.stdout.trim() : null;
}

/** Status publication must leave the event loop free to receive cancellation. */
function runAsync(cmd, cmdArgs) {
  return new Promise((resolve) => {
    const child = spawn(cmd, cmdArgs, { cwd: ROOT, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = Buffer.alloc(0);
    child.stderr.on('data', (chunk) => {
      // Keep draining even after the diagnostic cap, so gh cannot block on a
      // full pipe. Status errors do not need an unbounded response body.
      const remaining = 64 * 1024 - stderr.length;
      if (remaining > 0) stderr = Buffer.concat([stderr, chunk.subarray(0, remaining)]);
    });
    child.once('error', (error) => resolve({ status: null, stderr: error.message }));
    child.once('close', (status) => resolve({ status, stderr: stderr.toString('utf8') }));
  });
}
