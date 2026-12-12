import { spawnSync } from 'node:child_process';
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
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  chooseMachine,
  httpsUrl,
  loadOf,
  REMOTE_RUNS,
  remoteArgs,
  remoteLoad,
  shq,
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

  it('treats an unreachable remote probe as unavailable within a short timeout', () => {
    const probe = ((cmd: string, _args: string[], opts: { timeout: number }) => {
      expect(cmd).toBe('ssh');
      expect(opts.timeout).toBe(10_000);
      return { status: 255, stdout: '', stderr: 'unreachable' };
    }) as typeof spawnSync;
    expect(remoteLoad('offline', probe)).toBeNull();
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
