/**
 * Run `pnpm ci:local` on another machine over SSH: `pnpm ci:local --on <host>`.
 *
 * The other machine is a second workstation (an SSH host name from
 * ~/.ssh/config) that has git, Node, pnpm, Docker, pg_dump 17+, age 1.3+ (it
 * must read post-quantum recipients), and the tools some tests run (jq, zip,
 * GNU time at /usr/bin/time), and a `gh` signed in with a token that may post
 * commit statuses on this repository. On Ubuntu: `apt-get install gh
 * postgresql-client jq zip time`, and age from its GitHub release, since the
 * packaged one is older. It never
 * needs to read the repository from GitHub: this machine pushes the commit,
 * and origin/main for a targeted run, into a bare repository there
 * (~/ocmgr-ci/repo.git), and the run happens in a worktree of its own
 * (~/ocmgr-ci/runs/<sha>), so runs queued for different commits never share a
 * checkout. There, `ci:local` runs as it would here: it takes that machine's
 * lock, posts the same `local / …` statuses, and names the machine in each
 * status description. Worktrees unused for three days are removed, unless the
 * lock or its queue names them.
 *
 * `--on auto` picks between this machine and $OCMGR_CI_REMOTE:
 *   - this machine, whether detached or watched;
 *   - the remote only when this machine is busy and the remote is idle;
 *   - this machine when the remote cannot be reached.
 * Busy includes a live train driver, lock holder or queued ticket. Trains use
 * runRemote directly, with priority on the remote queue and a bounded startup
 * handshake; their driver and Fly deployment stay on the initiating Mac.
 */
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lockState, queue } from './ci-lock.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
/** On the remote, relative to its home directory. */
export const REMOTE_REPO = 'ocmgr-ci/repo.git';
export const REMOTE_RUNS = 'ocmgr-ci/runs';
/** Worktrees idle longer than this are removed when the next run starts. */
const PRUNE_DAYS = 3;

/** Quote one word for a POSIX shell. */
export const shq = (word) => `'${String(word).replaceAll("'", `'\\''`)}'`;

/**
 * The arguments the remote `ci:local` gets: these without `--on <machine>`,
 * and with `--base <ref>` replaced by the commit it names here, because the
 * remote has only the refs this machine pushed.
 */
export function remoteArgs(args, baseSha) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--on') i++;
    else if (args[i] === '--base') {
      out.push('--base', baseSha);
      i++;
    } else out.push(args[i]);
  }
  return out;
}

/**
 * Where `--on auto` sends a run. `local` and `remote` are `{busy, load}`
 * (load: runs holding the lock plus runs queued); `remote` is null when it
 * cannot be reached.
 */
export function chooseMachine({ local, remote }) {
  return local.busy && remote && !remote.busy && !remote.train ? 'remote' : 'local';
}

/** `{busy, load}` from a lock state and a queue length. */
export const loadOf = (state, queued) => {
  const held = state === 'held' ? 1 : 0;
  return { busy: held + queued > 0, load: held + queued };
};

export function localLoad() {
  return loadOf(lockState().state, queue().length);
}

/**
 * The remote's lock and queue, read by this checkout's scripts/ci-lock.mjs run
 * there (it imports only Node built-ins), or null when it cannot be reached.
 */
export function remoteLoad(host, run = spawnSync) {
  const source = `${readFileSync(join(ROOT, 'scripts/ci-lock.mjs'), 'utf8')}
console.log(JSON.stringify({ state: lockState().state, queued: queue().length, train: trainActive() }));`;
  const r = run(
    'ssh',
    ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', host, 'node --input-type=module -'],
    { input: source, encoding: 'utf8', timeout: 10_000 },
  );
  if (r.status !== 0) return null;
  try {
    const { state, queued, train } = JSON.parse(r.stdout.trim().split('\n').at(-1));
    return { ...loadOf(state, queued), busy: train || loadOf(state, queued).busy, train };
  } catch {
    return null;
  }
}

/** The shell script the remote runs: find or make the worktree, then run ci:local there. */
export function remoteScript({
  sha,
  args,
  machine,
  train = false,
  maxWait = 180,
  attempt = randomUUID(),
}) {
  const run = `"$HOME"/${REMOTE_RUNS}/${sha}`;
  const script = [
    'set -e',
    `repo="$HOME"/${REMOTE_REPO}`,
    `runs="$HOME"/${REMOTE_RUNS}`,
    `wt=${run}`,
    'mkdir -p "$runs"',
    `lock="\${TMPDIR:-/tmp}/ocmgr-ci-local.lock"`,
    // A worktree the lock or a queued ticket names is in use, however old.
    'for d in "$runs"/*/; do',
    `  d=\${d%/}`,
    '  [ -d "$d" ] && [ "$d" != "$wt" ] || continue',
    `  [ -n "$(find "$d" -maxdepth 0 -mtime -${PRUNE_DAYS})" ] && continue`,
    '  grep -qsF "$d/" "$lock/owner.json" "$lock.queue"/*.json && continue',
    '  git -C "$repo" worktree remove --force "$d" >/dev/null 2>&1 || rm -rf "$d"',
    `  git -C "$repo" update-ref -d "refs/ci/\${d##*/}" 2>/dev/null || true`,
    'done',
    'git -C "$repo" worktree prune',
    `[ -e "$wt/.git" ] || git -C "$repo" worktree add -q --detach "$wt" ${sha}`,
    'cd "$wt"',
    'touch "$wt"',
    `if [ "$(git rev-parse HEAD)" != ${sha} ]; then echo "ci:local: $wt is not at ${sha.slice(0, 8)}; remove it and rerun" >&2; exit 2; fi`,
    // Nothing may stop to ask a question: git fetching origin without
    // credentials, or corepack offering to download pnpm.
    `exec env OCMGR_CI_MACHINE=${shq(machine)} GIT_TERMINAL_PROMPT=0 COREPACK_ENABLE_DOWNLOAD_PROMPT=0 node scripts/ci-local.mjs ${args.map(shq).join(' ')}`,
  ].join('\n');
  return train ? remoteTrainScript(script, maxWait, sha, attempt) : script;
}

/** The URL the remote's bare repository records as origin, for `gh` to name the repository. */
export function httpsUrl(url) {
  const ssh = /^(?:ssh:\/\/)?git@github\.com[:/](.+?)(?:\.git)?$/.exec(url);
  return ssh ? `https://github.com/${ssh[1]}.git` : url;
}

/**
 * Push the commit (and the refs a targeted run compares against) to `host`
 * and run `ci:local` there. Ordinary runs resolve to their exit code; trains
 * return 0 once go was sent (poll statuses/receipt for completion), null if
 * startup was not acknowledged (safe fallback), or 75 for an overlap. The train's startup
 * budget covers setup, push and ticket acknowledgement, not queued/running CI.
 */
export async function runRemote(
  {
    host,
    sha,
    args,
    base,
    detach,
    train = false,
    maxWait = 180,
    startTimeout = 60_000,
    attempt = randomUUID(),
  },
  { run = spawnSync, start = spawn } = {},
) {
  const deadline = Date.now() + startTimeout;
  const bounded = () => (train ? { timeout: Math.max(1, deadline - Date.now()) } : {});
  const unavailable = (message) => {
    console.error(`ci:local: ${message}`);
    return train ? null : 2;
  };
  const git = (gitArgs, opts = {}) =>
    run('git', gitArgs, {
      cwd: ROOT,
      encoding: 'utf8',
      ...opts,
      ...bounded(),
      env: {
        ...process.env,
        GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || 'ssh -o BatchMode=yes -o ConnectTimeout=8',
      },
    });
  const ssh = (sshArgs, opts = {}) =>
    run('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', host, ...sshArgs], {
      encoding: 'utf8',
      ...opts,
      ...bounded(),
    });

  if (!train && base === 'origin/main' && git(['fetch', '-q', 'origin', 'main']).status !== 0)
    console.error('ci:local: git fetch origin main failed; pushing the local origin/main');
  const baseSha =
    git(['rev-parse', '--verify', '--quiet', `${base}^{commit}`]).stdout?.trim() || '';
  const origin = git(['remote', 'get-url', 'origin']).stdout?.trim() || '';

  const setup = ssh([
    [
      `repo="$HOME"/${REMOTE_REPO}`,
      '[ -d "$repo" ] || git init -q --bare "$repo"',
      origin
        ? `git -C "$repo" config remote.origin.url ${shq(httpsUrl(origin))} && git -C "$repo" config remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'`
        : 'true',
      'command -v node >/dev/null || { echo "node is not on the PATH of a non-interactive shell" >&2; exit 3; }',
    ].join(' && '),
  ]);
  if (setup.status !== 0)
    return unavailable(
      `cannot prepare ${host}: ${(setup.stderr || setup.stdout || '').trim() || setup.error?.message || `ssh exited ${setup.status}`}`,
    );

  const refs = [`${sha}:refs/ci/${sha}`];
  if (baseSha) refs.push(`+${baseSha}:refs/ci/base`);
  if (git(['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main']).status === 0)
    refs.push('+refs/remotes/origin/main:refs/remotes/origin/main');
  console.log(`ci:local: pushing ${sha.slice(0, 8)} to ${host}`);
  const pushed = git(['push', '-q', `${host}:${REMOTE_REPO}`, ...refs], { stdio: 'inherit' });
  if (pushed.status !== 0)
    return unavailable(
      `could not push ${sha.slice(0, 8)} to ${host}: ${pushed.error?.message || `git exited ${pushed.status}`}`,
    );

  if (train && Date.now() >= deadline) return unavailable('remote startup exceeded 60 s');
  const script = remoteScript({
    sha,
    args: remoteArgs(args, baseSha || base),
    machine: host,
    train,
    maxWait,
    attempt,
  });
  console.log(`ci:local: running on ${host} in ~/${REMOTE_RUNS}/${sha.slice(0, 12)}…`);
  // Ordinary foreground runs get a terminal. Trains use pipes for the startup
  // acknowledgement only. The remote supervisor owns a separate session, log,
  // guard and ticket; the Mac polls statuses after launch, without holding SSH.
  const child = start(
    'ssh',
    [
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=8',
      '-o',
      'ServerAliveInterval=15',
      '-o',
      'ServerAliveCountMax=3',
      ...(train || detach ? [] : ['-tt']),
      host,
      script,
    ],
    { stdio: train ? ['pipe', 'pipe', 'inherit'] : 'inherit' },
  );
  if (train) return waitForRemoteTrain(child, Math.max(1, deadline - Date.now()));
  const code = await new Promise((resolve) => {
    child.once('error', () => resolve(1));
    child.once('close', (status) => resolve(status ?? 1));
  });
  if (detach && code === 0)
    console.log(
      `ci:local: the run is on ${host}; read its log there, e.g. ssh ${host} 'tail -f ~/.ocmgr/ci-runs/<log>'`,
    );
  return code;
}

/** Distinguish startup failure from a CI failure; never retry accepted work locally. */
export function waitForRemoteTrain(child, timeout) {
  return new Promise((resolve) => {
    let accepted = false;
    let expired = false;
    let output = '';
    let finishTimer;
    const timer = setTimeout(() => {
      expired = true;
      child.stdin.destroy();
      child.kill('SIGTERM');
      console.error('ci:local: remote startup timed out before accepting CI');
      resolve(null);
    }, timeout);
    child.stdin.on('error', () => {});
    child.stdout.on('data', (chunk) => {
      process.stdout.write(chunk);
      output = (output + chunk.toString()).slice(-4096);
      if (!accepted && !expired && output.includes('OCMGR_TRAIN_READY\n')) {
        accepted = true;
        clearTimeout(timer);
        // Without this acknowledgement the remote must never start CI, even
        // if the connection timed out while its shell was still starting.
        child.stdin.end('go\n');
        // Once go may have arrived, connection loss is never safe fallback.
        // Bound this SSH call too; the caller polls the durable remote receipt.
        finishTimer = setTimeout(() => {
          child.kill('SIGTERM');
          resolve(0);
        }, 10_000);
      }
    });
    child.once('error', () => {
      clearTimeout(timer);
      clearTimeout(finishTimer);
      resolve(accepted ? 0 : null);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      clearTimeout(finishTimer);
      resolve(accepted ? 0 : code === 75 ? 75 : null);
    });
  });
}

/** Read one attempt's durable receipt and live ownership over a short SSH call. */
export function remoteTrainState(host, sha, attempt, run = spawnSync) {
  const source = `${readFileSync(join(ROOT, 'scripts/ci-lock.mjs'), 'utf8')}
const guard = lockState(lockPath() + '.train');
const held = lockState();
const active = (guard.state === 'held' && guard.owner?.attempt === ${JSON.stringify(attempt)}) ||
  (held.state === 'held' && held.owner?.sha === ${JSON.stringify(sha)} && held.owner?.attempt === ${JSON.stringify(attempt)}) ||
  queue().some(t => t.attempt === ${JSON.stringify(attempt)});
// Read the receipt after ownership: finishing writes it before releasing the guard.
let receipt = null;
try { receipt = JSON.parse(readFileSync(process.env.HOME + '/.ocmgr/ci-runs/train-' + ${JSON.stringify(sha)} + '-' + ${JSON.stringify(attempt)} + '.json', 'utf8')); } catch {}
console.log(JSON.stringify({ receipt, active }));`;
  const r = run(
    'ssh',
    ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', host, 'node --input-type=module -'],
    { input: source, encoding: 'utf8', timeout: 10_000 },
  );
  if (r.status !== 0) return null;
  try {
    return JSON.parse(r.stdout.trim().split('\n').at(-1));
  } catch {
    return null;
  }
}

/**
 * The detached supervisor owns the guard and priority ticket before READY.
 * IPC carries only READY/go/accepted: losing it before go cancels startup;
 * losing it after go never signals CI. All output goes to a remote log.
 */
function remoteTrainScript(script, maxWait, sha, attempt) {
  const source = `${readFileSync(join(ROOT, 'scripts/ci-lock.mjs'), 'utf8')}
const { spawn } = await import('node:child_process');
const receiptFile = process.env.HOME + '/.ocmgr/ci-runs/train-${sha}-${attempt}.json';
const record = phase => {
  writeFileSync(receiptFile + '.tmp', JSON.stringify({ sha: ${JSON.stringify(sha)}, attempt: ${JSON.stringify(attempt)}, ...phase }));
  renameSync(receiptFile + '.tmp', receiptFile);
};
// Listen immediately: a wrapper that dies before READY cannot orphan a waiter.
const go = new Promise(resolve => {
  const timer = setTimeout(() => resolve(false), 60_000);
  process.once('message', message => { clearTimeout(timer); resolve(message === 'go'); });
  process.once('disconnect', () => { clearTimeout(timer); resolve(false); });
});
if (trainActive()) process.exit(75);
const guard = acquire({ targets: ['release:train'], sha: ${JSON.stringify(sha)}, attempt: ${JSON.stringify(attempt)} }, lockPath() + '.train');
if (!guard.ok) process.exit(75);
let ticket;
let code = 2;
try {
  ticket = takeTicket({ targets: ['release:train'], sha: ${JSON.stringify(sha)}, attempt: ${JSON.stringify(attempt)}, cwd: process.env.HOME + '/${REMOTE_RUNS}/${sha}/' }, PRIORITY.train);
  record({ phase: 'ready' });
  process.send('ready', () => {});
  if (await go) {
    record({ phase: 'queued' });
    if (process.connected) process.send('accepted', () => { if (process.connected) process.disconnect(); });
    const deadline = Date.now() + ${maxWait} * 60_000;
    code = 75;
    while (lockState().state === 'held' || ahead(ticket.name).length) {
      if (Date.now() >= deadline) break;
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    if (lockState().state !== 'held' && !ahead(ticket.name).length) {
      record({ phase: 'running' });
      const child = spawn('sh', ['-c', ${JSON.stringify(script)}], {
        stdio: 'inherit', detached: true,
        env: { ...process.env, OCMGR_CI_TICKET: ticket.name, OCMGR_CI_PRIORITY: 'train', OCMGR_CI_TRAIN_ATTEMPT: ${JSON.stringify(attempt)} },
      });
      if (child.pid) guard.update({ step: child.pid });
      code = await new Promise(resolve => {
        child.once('error', () => resolve(2));
        child.once('close', code => resolve(code ?? 1));
      });
    } else console.log('release:train: remote CI queue wait exceeded ${maxWait} min; skipping');
  }
} finally {
  record({ phase: 'finished', code });
  ticket?.release();
  guard.release();
}
process.exit(code);
`;
  const wrapper = `
const { spawn } = await import('node:child_process');
const { mkdirSync, openSync, closeSync } = await import('node:fs');
const dir = process.env.HOME + '/.ocmgr/ci-runs';
mkdirSync(dir, { recursive: true });
const log = dir + '/train-${sha}-${attempt}.log';
const fd = openSync(log, 'a');
const child = spawn(process.execPath, ['--input-type=module', '-e', ${JSON.stringify(source)}], {
  detached: true, stdio: ['ignore', fd, fd, 'ipc'],
});
closeSync(fd);
let sent = false;
process.stdin.setEncoding('utf8');
let input = '';
process.stdin.on('data', chunk => {
  input += chunk;
  if (!sent && input.includes('\\n')) {
    sent = input === 'go\\n';
    if (sent && child.connected) child.send('go', () => {});
    else process.exit(2);
  }
});
process.stdin.on('end', () => { if (!sent && child.connected) child.disconnect(); });
child.on('message', message => {
  if (message === 'ready') console.log('OCMGR_TRAIN_READY');
  if (message === 'accepted') {
    console.log('release:train: detached remote CI; log ' + log);
    child.unref();
    process.exit(0);
  }
});
child.once('error', () => process.exit(2));
child.once('exit', code => {
  if (code === 75) console.log('release:train: previous train is running or queued; skipping');
  process.exit(code ?? 2);
});
`;
  return `exec node --input-type=module -e ${shq(wrapper)}`;
}
