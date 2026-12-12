import { type ChildProcessWithoutNullStreams, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  chooseMachine,
  httpsUrl,
  loadOf,
  REMOTE_RUNS,
  remoteArgs,
  remoteLoad,
  remoteScript,
  remoteTrainState,
  runRemote as runRemoteCommand,
  shq,
  waitForRemoteTrain,
} from '../scripts/ci-remote.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

describe('pnpm ci:local --on (scripts/ci-remote.mjs)', () => {
  it('drops --on and pins --base to the commit it names here', () => {
    expect(remoteArgs(['--on', 'ci-mac', '--detach', 'all'], 'abc')).toEqual(['--detach', 'all']);
    expect(remoteArgs(['--base', 'origin/release', '--on', 'auto'], 'f00d')).toEqual([
      '--base',
      'f00d',
    ]);
  });

  it('prefers this Mac for both detached and foreground PR runs', () => {
    const idle = loadOf('free', 0);
    const busy = loadOf('held', 0);
    expect(idle).toEqual({ busy: false, load: 0 });
    expect(loadOf('held', 2)).toEqual({ busy: true, load: 3 });
    for (const detach of [true, false]) {
      expect(chooseMachine({ local: idle, remote: idle, detach })).toBe('local');
      expect(chooseMachine({ local: idle, remote: busy, detach })).toBe('local');
      expect(chooseMachine({ local: busy, remote: idle, detach })).toBe('remote');
      expect(chooseMachine({ local: loadOf('held', 5), remote: busy, detach })).toBe('local');
      expect(chooseMachine({ local: busy, remote: loadOf('free', 1), detach })).toBe('local');
      expect(chooseMachine({ local: busy, remote: { ...idle, train: true }, detach })).toBe(
        'local',
      );
      expect(chooseMachine({ local: busy, remote: null, detach })).toBe('local');
    }
  });

  it('bounds startup, rejects late readiness and treats SSH loss after go as accepted', async () => {
    vi.useFakeTimers();
    const child = () =>
      Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        kill: vi.fn(),
      });
    try {
      const slow = child();
      const timeout = waitForRemoteTrain(slow as unknown as ChildProcessWithoutNullStreams, 60_000);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await timeout).toBeNull();
      expect(slow.kill).toHaveBeenCalledWith('SIGTERM');
      slow.stdout.write('OCMGR_TRAIN_READY\n');
      expect(slow.stdin.read()).toBeNull(); // never sent go after timeout

      const accepted = child();
      const run = waitForRemoteTrain(accepted as unknown as ChildProcessWithoutNullStreams, 60_000);
      accepted.stdout.write('OCMGR_TRAIN_');
      accepted.stdout.write('READY\n');
      expect(accepted.stdin.read().toString()).toBe('go\n');
      await vi.advanceTimersByTimeAsync(4 * 60 * 60_000);
      expect(accepted.kill).toHaveBeenCalledWith('SIGTERM');
      accepted.emit('close', 1);
      expect(await run).toBe(0); // launch accepted; statuses/receipt decide the CI result
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds setup and push at the injected runner boundary, returning unavailable before CI', async () => {
    for (const phase of ['setup', 'push']) {
      const calls: string[] = [];
      const run = ((cmd: string, args: string[], options: { timeout?: number }) => {
        expect(options.timeout).toBeGreaterThan(0);
        expect(options.timeout).toBeLessThanOrEqual(60_000);
        calls.push(`${cmd} ${args[0]}`);
        if ((phase === 'setup' && cmd === 'ssh') || (phase === 'push' && args[0] === 'push'))
          return {
            status: null,
            stdout: '',
            stderr: 'startup timed out',
            error: new Error('ETIMEDOUT'),
          };
        return { status: 0, stdout: 'a'.repeat(40), stderr: '' };
      }) as typeof spawnSync;
      const start = vi.fn(() => {
        throw new Error('must not start SSH CI');
      });
      expect(
        await runRemoteCommand(
          {
            host: 'ci-mac',
            sha: 'a'.repeat(40),
            args: ['all'],
            base: 'a'.repeat(40),
            detach: false,
            train: true,
          },
          { run, start },
        ),
      ).toBeNull();
      expect(calls.some((call) => call.startsWith('ssh '))).toBe(true);
      expect(start).not.toHaveBeenCalled();
    }
  });

  it('treats an unreachable remote probe as unavailable within a short timeout', () => {
    const probe = ((cmd: string, _args: string[], opts: { timeout: number }) => {
      expect(cmd).toBe('ssh');
      expect(opts.timeout).toBe(10_000);
      return { status: 255, stdout: '', stderr: 'unreachable' };
    }) as typeof spawnSync;
    expect(remoteLoad('offline', probe)).toBeNull();
    expect(remoteTrainState('offline', 'a'.repeat(40), 'attempt', probe)).toBeNull();
  });

  it('records an https origin there and quotes every word it sends', () => {
    expect(httpsUrl('git@github.com:OCMGR/ocmgr.git')).toBe('https://github.com/OCMGR/ocmgr.git');
    expect(httpsUrl('ssh://git@github.com/OCMGR/ocmgr')).toBe('https://github.com/OCMGR/ocmgr.git');
    expect(httpsUrl('https://github.com/OCMGR/ocmgr.git')).toBe(
      'https://github.com/OCMGR/ocmgr.git',
    );
    expect(spawnSync('sh', ['-c', `printf %s ${shq("it's; $(rm -rf /)")}`]).stdout.toString()).toBe(
      "it's; $(rm -rf /)",
    );
  });
});

/**
 * The whole path against a stand-in `ssh` that runs each command in a
 * temporary home on this machine: the push into the bare repository, the
 * worktree for the commit, pruning, and the arguments the remote run gets.
 */
describe('a remote run, end to end over a stand-in ssh', { timeout: 30_000 }, () => {
  let dir: string;
  let checkout: string;
  let home: string;
  let env: NodeJS.ProcessEnv;
  const git = (cwd: string, ...args: string[]) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8', env });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'ocmgr-ci-remote-')));
    checkout = join(dir, 'checkout');
    home = join(dir, 'home');
    for (const folder of ['bin', 'tmp', 'home', 'origin.git', 'checkout/scripts'])
      mkdirSync(join(dir, folder), { recursive: true });
    env = {
      ...process.env,
      PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
      TMPDIR: join(dir, 'tmp'),
      FAKE_HOME: home,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    };
    // ssh [-tt] [-o opt]... host command...: run the command in the fake home.
    writeFileSync(
      join(dir, 'bin/ssh'),
      [
        '#!/bin/bash',
        'while [ $# -gt 0 ]; do case "$1" in -o) shift 2 ;; -*) shift ;; *) break ;; esac; done',
        'shift',
        'cd "$FAKE_HOME" && HOME="$FAKE_HOME" exec bash -c "$*"',
      ].join('\n'),
      { mode: 0o755 },
    );

    git(join(dir, 'origin.git'), 'init', '-q', '--bare', '-b', 'main');
    git(checkout, 'init', '-q', '-b', 'main');
    git(checkout, 'config', 'user.email', 'ci@example.com');
    git(checkout, 'config', 'user.name', 'CI');
    git(checkout, 'config', 'commit.gpgsign', 'false');
    git(checkout, 'remote', 'add', 'origin', join(dir, 'origin.git'));
    for (const name of ['ci-remote.mjs', 'ci-lock.mjs'])
      copyFileSync(join(root, 'scripts', name), join(checkout, 'scripts', name));
    // The remote ci:local: says where it ran, with what.
    writeFileSync(
      join(checkout, 'scripts/ci-local.mjs'),
      `import { writeFileSync } from 'node:fs';
writeFileSync(process.env.HOME + '/ran.json', JSON.stringify({
  cwd: process.cwd(), args: process.argv.slice(2), machine: process.env.OCMGR_CI_MACHINE,
  prompt: process.env.GIT_TERMINAL_PROMPT,
  priority: process.env.OCMGR_CI_PRIORITY, ticket: process.env.OCMGR_CI_TICKET,
  queue: (await import('./ci-lock.mjs')).queue(),
}));
`,
    );
    git(checkout, 'add', '.');
    git(checkout, 'commit', '-q', '-m', 'base');
    git(checkout, 'push', '-q', 'origin', 'main');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const runRemote = (opts: Record<string, unknown>) =>
    spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const m = await import(${JSON.stringify(join(checkout, 'scripts/ci-remote.mjs'))});
process.exitCode = await m.runRemote(${JSON.stringify(opts)});`,
      ],
      { cwd: checkout, encoding: 'utf8', env },
    );

  const receipt = (sha: string, attempt: string) => {
    try {
      return JSON.parse(
        readFileSync(join(home, '.ocmgr/ci-runs', `train-${sha}-${attempt}.json`), 'utf8'),
      );
    } catch {
      return null;
    }
  };

  it('SSH drops mid-train but the detached CI, guard and ticket survive', async () => {
    // The SSH stand-in lets go reach the supervisor, then drops with CI blocked
    // on a test barrier. No real SSH or CI workload is involved.
    writeFileSync(
      join(dir, 'bin/ssh'),
      `#!/bin/bash
while [ $# -gt 0 ]; do case "$1" in -o) shift 2 ;; -*) shift ;; *) break ;; esac; done
shift
cd "$FAKE_HOME"
HOME="$FAKE_HOME" bash -c "$*"
code=$?
if [[ "$*" == *OCMGR_TRAIN_READY* && $code == 0 ]]; then exit 255; fi
exit "$code"
`,
      { mode: 0o755 },
    );
    writeFileSync(
      join(checkout, 'scripts/ci-local.mjs'),
      `
import { existsSync, writeFileSync } from 'node:fs';
import { acquire } from './ci-lock.mjs';
const held = acquire({ sha: process.argv[1].split('/').at(-3), attempt: process.env.OCMGR_CI_TRAIN_ATTEMPT });
if (!held.ok) process.exit(1);
writeFileSync(process.env.HOME + '/running', String(process.pid));
while (!existsSync(process.env.HOME + '/finish')) await new Promise(r => setTimeout(r, 20));
held.release();
writeFileSync(process.env.HOME + '/passed', 'yes');
`,
    );
    git(checkout, 'add', '.');
    git(checkout, 'commit', '-q', '-m', 'barrier');
    const sha = git(checkout, 'rev-parse', 'HEAD');
    const opts = {
      host: 'ci-mac',
      sha,
      args: ['all'],
      base: sha,
      detach: true,
      train: true,
      attempt: 'drop',
    };
    try {
      const launch = runRemote(opts);
      expect(launch.status).toBe(0); // SSH 255 after go is accepted, never fallback
      await expect.poll(() => existsSync(join(home, 'running')), { timeout: 10_000 }).toBe(true);
      const lock = join(env.TMPDIR as string, 'ocmgr-ci-local.lock');
      const owner = JSON.parse(readFileSync(join(`${lock}.train`, 'owner.json'), 'utf8'));
      expect(owner).toMatchObject({ sha, attempt: 'drop' });
      expect(JSON.parse(readFileSync(join(lock, 'owner.json'), 'utf8'))).toMatchObject({
        sha,
        attempt: 'drop',
      });
      const probe = ((
        cmd: string,
        args: string[],
        options: { input: string; encoding: 'utf8'; timeout: number },
      ) => spawnSync(cmd, args, { ...options, env })) as typeof spawnSync;
      expect(remoteTrainState('ci-mac', sha, 'drop', probe)).toMatchObject({
        active: true,
        receipt: { phase: 'running' },
      });
      expect(remoteTrainState('ci-mac', sha, 'another-attempt', probe)).toEqual({
        active: false,
        receipt: null,
      });
      expect(() => process.kill(-owner.pid, 0)).not.toThrow();
      expect(() => process.kill(owner.pid, 0)).not.toThrow();
      expect(runRemote({ ...opts, attempt: 'overlap' }).status).toBe(75);
      expect(receipt(sha, 'drop')).toMatchObject({ phase: 'running' });
      writeFileSync(join(home, 'finish'), 'go');
      await expect
        .poll(() => receipt(sha, 'drop'), { timeout: 10_000 })
        .toMatchObject({ phase: 'finished', code: 0 });
      expect(readFileSync(join(home, 'passed'), 'utf8')).toBe('yes');
      await expect.poll(() => existsSync(`${lock}.train`)).toBe(false);
    } finally {
      writeFileSync(join(home, 'finish'), 'go');
      await expect.poll(() => receipt(sha, 'drop')?.phase, { timeout: 10_000 }).toBe('finished');
    }
  });

  it('pushes the commit, runs ci:local in its own worktree, and prunes idle ones', () => {
    writeFileSync(join(checkout, 'change.txt'), 'x');
    git(checkout, 'add', '.');
    git(checkout, 'commit', '-q', '-m', 'change');
    const sha = git(checkout, 'rev-parse', 'HEAD');
    const base = git(checkout, 'rev-parse', 'origin/main');

    // Two idle worktrees from earlier runs; the lock names one of them.
    const runs = join(home, REMOTE_RUNS);
    const old = (name: string) => {
      mkdirSync(join(runs, name), { recursive: true });
      const days = (Date.now() - 5 * 86_400_000) / 1000;
      utimesSync(join(runs, name), days, days);
    };
    old('a'.repeat(40));
    old('b'.repeat(40));
    const lock = join(dir, 'tmp', 'ocmgr-ci-local.lock');
    mkdirSync(lock);
    writeFileSync(
      join(lock, 'owner.json'),
      JSON.stringify({ pid: process.pid, cwd: `${join(runs, 'b'.repeat(40))}/` }),
    );

    const r = runRemote({
      host: 'ci-mac',
      sha,
      args: ['--on', 'ci-mac', '--base', 'origin/main', '--no-status', 'unit'],
      base: 'origin/main',
      detach: false,
    });
    expect(r.stderr).not.toMatch(/error|fatal/i);
    expect(r.status).toBe(0);

    const ran = JSON.parse(readFileSync(join(home, 'ran.json'), 'utf8'));
    expect(ran.cwd).toBe(join(runs, sha));
    expect(ran.args).toEqual(['--base', base, '--no-status', 'unit']);
    expect(ran.machine).toBe('ci-mac');
    expect(ran.prompt).toBe('0');
    const bare = join(home, 'ocmgr-ci/repo.git');
    expect(git(bare, 'rev-parse', `refs/ci/${sha}`)).toBe(sha);
    expect(git(bare, 'rev-parse', 'refs/remotes/origin/main')).toBe(base);
    expect(git(bare, 'config', 'remote.origin.url')).toBe(join(dir, 'origin.git'));

    expect(existsSync(join(runs, 'a'.repeat(40)))).toBe(false);
    expect(existsSync(join(runs, 'b'.repeat(40)))).toBe(true);

    // The same commit again reuses its worktree.
    rmSync(join(home, 'ran.json'));
    expect(
      runRemote({ host: 'ci-mac', sha, args: ['unit'], base: 'origin/main', detach: false }).status,
    ).toBe(0);
    expect(JSON.parse(readFileSync(join(home, 'ran.json'), 'utf8')).cwd).toBe(join(runs, sha));
  });

  it('gives a train a remote priority ticket and reuses its worktree on retry', async () => {
    const sha = git(checkout, 'rev-parse', 'HEAD');
    const queueDir = join(env.TMPDIR as string, 'ocmgr-ci-local.lock.queue');
    mkdirSync(queueDir);
    const ordinary = `1-000000000000001-${process.pid}-00000000-0000-0000-0000-000000000000.json`;
    writeFileSync(join(queueDir, ordinary), JSON.stringify({ pid: process.pid }));
    const opts = {
      host: 'ci-mac',
      sha,
      args: ['unit'],
      base: sha,
      detach: true,
      train: true,
      attempt: 'first',
    };
    const first = runRemote(opts);
    expect(first.stderr).not.toMatch(/SyntaxError|fatal/i);
    expect(first.status).toBe(0);
    await expect
      .poll(() => receipt(sha, opts.attempt)?.phase, { timeout: 10_000 })
      .toBe('finished');
    await expect
      .poll(() => existsSync(join(env.TMPDIR as string, 'ocmgr-ci-local.lock.train')), {
        timeout: 10_000,
      })
      .toBe(false);
    const ran = JSON.parse(readFileSync(join(home, 'ran.json'), 'utf8'));
    expect(ran).toMatchObject({ machine: 'ci-mac', priority: 'train', args: ['unit'] });
    expect(ran.ticket).toMatch(/^0-/);
    expect(ran.queue.map((t: { name: string }) => t.name)).toEqual([ran.ticket, ordinary]);
    expect(existsSync(join(queueDir, ran.ticket))).toBe(false);
    const marker = join(ran.cwd, 'resume-marker');
    writeFileSync(marker, 'previous passed files');
    opts.attempt = 'retry';
    expect(runRemote(opts).status).toBe(0);
    await expect
      .poll(() => receipt(sha, opts.attempt)?.phase, { timeout: 10_000 })
      .toBe('finished');
    await expect
      .poll(() => existsSync(join(env.TMPDIR as string, 'ocmgr-ci-local.lock.train')), {
        timeout: 10_000,
      })
      .toBe(false);
    expect(readFileSync(marker, 'utf8')).toBe('previous passed files');
  });

  it('skips a second train while the remote driver, CI lock or ticket is live', () => {
    const sha = git(checkout, 'rev-parse', 'HEAD');
    const lock = join(env.TMPDIR as string, 'ocmgr-ci-local.lock');
    for (const kind of ['driver', 'lock', 'ticket']) {
      const path = kind === 'driver' ? `${lock}.train` : kind === 'ticket' ? `${lock}.queue` : lock;
      mkdirSync(path);
      const name =
        kind === 'ticket'
          ? `0-000000000000001-${process.pid}-00000000-0000-0000-0000-000000000000.json`
          : 'owner.json';
      writeFileSync(join(path, name), JSON.stringify({ pid: process.pid, priority: 'train' }));
      const r = runRemote({
        host: 'ci-mac',
        sha,
        args: ['all'],
        base: sha,
        detach: false,
        train: true,
      });
      expect(r.status).toBe(75);
      expect(r.stdout).toContain('previous train');
      expect(existsSync(join(home, 'ran.json'))).toBe(false);
      rmSync(path, { recursive: true });
    }
  });

  it('bounds the detached queue wait separately from startup and records a skip', async () => {
    const sha = git(checkout, 'rev-parse', 'HEAD');
    const lock = join(env.TMPDIR as string, 'ocmgr-ci-local.lock');
    mkdirSync(lock);
    writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid }));
    const r = runRemote({
      host: 'ci-mac',
      sha,
      args: ['all'],
      base: sha,
      detach: false,
      train: true,
      maxWait: 0,
      attempt: 'timeout',
    });
    expect(r.status).toBe(0);
    await expect.poll(() => receipt(sha, 'timeout')).toMatchObject({ phase: 'finished', code: 75 });
    expect(existsSync(join(home, 'ran.json'))).toBe(false);
    expect(JSON.parse(readFileSync(join(lock, 'owner.json'), 'utf8')).pid).toBe(process.pid);
  });

  it('never starts remote CI without the startup acknowledgement', () => {
    const sha = git(checkout, 'rev-parse', 'HEAD');
    const script = remoteScript({ sha, args: ['all'], machine: 'ci-mac', train: true });
    const r = spawnSync('sh', ['-c', script], {
      env: { ...env, HOME: home },
      input: '',
      encoding: 'utf8',
    });
    expect(r.status).toBe(2);
    expect(existsSync(join(home, 'ran.json'))).toBe(false);
  });

  it('reads the remote lock with this checkout’s ci-lock.mjs', () => {
    const remoteLock = join(dir, 'tmp', 'ocmgr-ci-local.lock');
    const read = () =>
      spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `const m = await import(${JSON.stringify(join(checkout, 'scripts/ci-remote.mjs'))});
console.log(JSON.stringify(m.remoteLoad('ci-mac')));`,
        ],
        { cwd: checkout, encoding: 'utf8', env },
      ).stdout.trim();
    expect(JSON.parse(read())).toEqual({ busy: false, load: 0, train: false });
    mkdirSync(remoteLock);
    writeFileSync(join(remoteLock, 'owner.json'), JSON.stringify({ pid: process.pid }));
    expect(JSON.parse(read())).toEqual({ busy: true, load: 1, train: false });
    writeFileSync(
      join(remoteLock, 'owner.json'),
      JSON.stringify({ pid: process.pid, priority: 'train' }),
    );
    expect(JSON.parse(read())).toMatchObject({ busy: true, train: true });
  });
});
