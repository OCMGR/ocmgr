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
 * Busy includes a live train driver, lock holder or queued ticket.
 */
import { spawn, spawnSync } from 'node:child_process';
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
export function remoteScript({ sha, args, machine }) {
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
  return script;
}

/** The URL the remote's bare repository records as origin, for `gh` to name the repository. */
export function httpsUrl(url) {
  const ssh = /^(?:ssh:\/\/)?git@github\.com[:/](.+?)(?:\.git)?$/.exec(url);
  return ssh ? `https://github.com/${ssh[1]}.git` : url;
}

// Prepare the checkout and return the command to run. Callers that have a
// startup budget pass an absolute deadline covering both Git and SSH.
export function prepareRemote({ host, sha, args, base }, run = spawnSync, deadline) {
  const bounded = () => (deadline ? { timeout: Math.max(1, deadline - Date.now()) } : {});
  const unavailable = (message) => {
    console.error(`ci:local: ${message}`);
    return null;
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

  if (!deadline && base === 'origin/main' && git(['fetch', '-q', 'origin', 'main']).status !== 0)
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

  if (deadline && Date.now() >= deadline) return unavailable('remote startup exceeded 60 s');
  const script = remoteScript({
    sha,
    args: remoteArgs(args, baseSha || base),
    machine: host,
  });
  console.log(`ci:local: running on ${host} in ~/${REMOTE_RUNS}/${sha.slice(0, 12)}…`);
  return script;
}

export function startRemote(host, script, { tty, stdio }, start = spawn) {
  return start(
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
      ...(tty ? ['-tt'] : []),
      host,
      script,
    ],
    { stdio },
  );
}

export async function runRemote(input, { run, start } = {}) {
  const { host, detach } = input;
  const script = prepareRemote(input, run);
  if (!script) return 2;
  const child = startRemote(host, script, { tty: !detach, stdio: 'inherit' }, start);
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
