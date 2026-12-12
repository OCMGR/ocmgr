/**
 * `env_set`, the one function in `deploy/droplet/install.sh` that decides what
 * a *second* run of the installer is allowed to change.
 *
 * Re-running `install.sh` is both the retry and the upgrade, so every step it
 * takes has to be idempotent — and "append only when the key is absent" reads
 * like idempotence while being the opposite: it makes the first run's answer
 * permanent. Both `OCMGR_PUBLIC_URL` and `OCMGR_PUBLIC_HOST` must follow
 * `--domain new.example.com` on a box installed with `--domain old.example.com`,
 * or Caddy would keep asking for a certificate for the old name.
 *
 * The function is extracted from the script and run, rather than grepped for:
 * a shell function that is only read is a shell function nobody has proved
 * anything about. `log` is stubbed, because the rest of the installer is not
 * here.
 */
import { type SpawnSyncOptionsWithStringEncoding, spawnSync } from 'node:child_process';
import {
  chmodSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { read } from './workspace.js';

const SCRIPT = 'deploy/droplet/install.sh';

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

// Vitest's timer cannot interrupt a synchronous child process. Perl owns the
// 20 s deadline; Node has a 25 s backstop. fd 3 reports the Bash process group
// so even the backstop can clean up grandchildren after killing the watchdog.
const SHELL_OPTIONS = {
  encoding: 'utf8',
  timeout: 25_000,
  killSignal: 'SIGKILL',
  stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
} satisfies SpawnSyncOptionsWithStringEncoding;

const SHELL_WATCHDOG = `
use strict;
use warnings;
open my $group, '>&=3' or die "open process-group pipe: $!";
my $pid = fork();
defined $pid or die "fork: $!";
if ($pid == 0) {
  close $group;
  setpgrp(0, 0) or die "setpgrp: $!";
  exec @ARGV;
  die "exec: $!";
}
print $group "$pid\\n";
close $group;
$SIG{ALRM} = sub {
  kill 'KILL', -$pid;
  waitpid($pid, 0);
  exit 124;
};
alarm 20;
waitpid($pid, 0);
my $status = $?;
alarm 0;
exit(($status & 127) ? 128 + ($status & 127) : $status >> 8);
`;

const throwShellError = (error: unknown): never => {
  if (
    typeof error === 'object' &&
    error !== null &&
    (('code' in error && error.code === 'ETIMEDOUT') || ('status' in error && error.status === 124))
  ) {
    throw new Error(
      'bash timed out after 20 s — check `command -v bash`; macOS Intel Homebrew bash 5.3 can hang on here-docs',
      { cause: error },
    );
  }
  throw error;
};

const spawnBash = (args: string[], options: { env?: NodeJS.ProcessEnv } = {}) => {
  const result = spawnSync('perl', ['-e', SHELL_WATCHDOG, 'bash', ...args], {
    env: { ...process.env, ...options.env, PERL_BADLANG: '0' },
    ...SHELL_OPTIONS,
  });
  const error = result.error as NodeJS.ErrnoException | undefined;
  if (result.status === 124 || error?.code === 'ETIMEDOUT') {
    const group = Number(result.output[3]?.toString().trim());
    if (Number.isSafeInteger(group) && group > 0) {
      try {
        process.kill(-group, 'SIGKILL');
      } catch (error) {
        // The watchdog normally already killed and reaped the group.
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    }
    throwShellError(result.error ?? result);
  }
  if (result.error) throwShellError(result.error);
  return result;
};

const execBash = (args: string[], { forwardStderr = false } = {}) => {
  const result = spawnBash(args);
  if (forwardStderr && result.stderr) process.stderr.write(result.stderr);
  if (result.status !== 0) {
    throw Object.assign(
      new Error(
        `bash exited with status ${result.status} (${result.signal ?? 'no signal'}): ${result.stderr}`,
      ),
      result,
    );
  }
  return result.stdout;
};

/** The `env_set() { … }` block, from its declaration to the `}` in column 1. */
const envSet = (): string => {
  const source = read(SCRIPT);
  const start = source.indexOf('env_set() {');
  expect(start, `${SCRIPT} has no env_set()`).toBeGreaterThan(-1);
  const end = source.indexOf('\n}\n', start);
  expect(end, 'env_set() has no closing brace in column 1').toBeGreaterThan(start);
  return source.slice(start, end + 3);
};

/** Run the extracted function over a file, and hand back what it left there. */
const run = (before: string, key: string, value: string): { after: string; mode: number } => {
  const dir = mkdtempSync(join(tmpdir(), 'ocmgr-env-'));
  tempDirs.push(dir);
  const file = join(dir, '.env');
  writeFileSync(file, before, { mode: 0o600 });
  execBash(
    [
      '-c',
      `set -euo pipefail\nlog() { printf '%s\\n' "$*" >&2; }\n${envSet()}\nenv_set "$1" "$2" "$3"`,
      'bash',
      file,
      key,
      value,
    ],
    { forwardStderr: true },
  );
  return { after: readFileSync(file, 'utf8'), mode: statSync(file).mode & 0o777 };
};

/** The same call, with stderr folded in: `log` is where it says what it did. */
const said = (before: string, key: string, value: string): string => {
  const dir = mkdtempSync(join(tmpdir(), 'ocmgr-env-'));
  tempDirs.push(dir);
  const file = join(dir, '.env');
  writeFileSync(file, before, { mode: 0o600 });
  return execBash([
    '-c',
    `set -euo pipefail\nlog() { printf '%s\\n' "$*" >&2; }\n${envSet()}\nenv_set "$1" "$2" "$3" 2>&1`,
    'bash',
    file,
    key,
    value,
  ]);
};

// These run real Bash/Python processes and fsync, alongside the full database suite.
// Allow up to three 25 s backstops per test plus headroom for startup contention.
describe('install.sh env_set', { timeout: 4 * SHELL_OPTIONS.timeout }, () => {
  it('appends a key that is not there', () => {
    const { after } = run('DATABASE_URL=postgres://x\n', 'OCMGR_PUBLIC_HOST', 'a.example.com');
    expect(after).toBe('DATABASE_URL=postgres://x\nOCMGR_PUBLIC_HOST=a.example.com\n');
  });

  it('leaves a key that already says the same thing alone', () => {
    const before = 'OCMGR_PUBLIC_HOST=a.example.com\nOCMGR_TRUST_PROXY=1\n';
    const { after } = run(before, 'OCMGR_PUBLIC_HOST', 'a.example.com');
    expect(after).toBe(before);
    expect(said(before, 'OCMGR_PUBLIC_HOST', 'a.example.com')).toBe('');
  });

  it('leaves an unchanged CRLF file byte-identical and silent on the first run', () => {
    const before = '# operator settings\r\nOCMGR_PUBLIC_HOST=a.example.com\r\nOTHER=x\r\n';
    expect(said(before, 'OCMGR_PUBLIC_HOST', 'a.example.com')).toBe('');
    expect(run(before, 'OCMGR_PUBLIC_HOST', 'a.example.com').after).toBe(before);
  });

  it('preserves each existing line ending when replacing a CRLF value', () => {
    const before = '# settings\r\nOCMGR_PUBLIC_HOST=old.example.com\r\nOTHER=x\n';
    const after = '# settings\r\nOCMGR_PUBLIC_HOST=new.example.com\r\nOTHER=x\n';
    expect(run(before, 'OCMGR_PUBLIC_HOST', 'new.example.com').after).toBe(after);
    expect(said(before, 'OCMGR_PUBLIC_HOST', 'new.example.com')).toBe(
      'OCMGR_PUBLIC_HOST was old.example.com, setting it to new.example.com\n',
    );
    expect(said(after, 'OCMGR_PUBLIC_HOST', 'new.example.com')).toBe('');
  });

  /** A second `--domain` must replace the first one. */
  it('replaces a key that says something else, in place, and says so', () => {
    const before =
      'DATABASE_URL=postgres://x\nOCMGR_PUBLIC_HOST=old.example.com\nOCMGR_PORT=3000\n';
    const { after } = run(before, 'OCMGR_PUBLIC_HOST', 'new.example.com');
    expect(after).toBe(
      'DATABASE_URL=postgres://x\nOCMGR_PUBLIC_HOST=new.example.com\nOCMGR_PORT=3000\n',
    );
    expect(said(before, 'OCMGR_PUBLIC_HOST', 'new.example.com')).toContain('old.example.com');
  });

  it('replaces a key that is there with no value', () => {
    const { after } = run('OCMGR_PUBLIC_HOST=\n', 'OCMGR_PUBLIC_HOST', 'new.example.com');
    expect(after).toBe('OCMGR_PUBLIC_HOST=new.example.com\n');
  });

  it('atomically replaces the inode while preserving permissions and ownership', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ocmgr-env-atomic-'));
    const file = join(dir, '.env');
    try {
      writeFileSync(file, 'HOST=old\n');
      chmodSync(file, 0o640);
      const before = statSync(file);
      execBash(['-c', `${envSet()}\nlog() { :; }\nenv_set "$1" HOST new`, 'bash', file]);
      const after = statSync(file);
      expect(readFileSync(file, 'utf8')).toBe('HOST=new\n');
      expect(after.ino).not.toBe(before.ino);
      expect(after.mode & 0o777).toBe(0o640);
      expect([after.uid, after.gid]).toEqual([before.uid, before.gid]);
      expect(readdirSync(dir)).toEqual(['.env']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves trailing blank lines and an unterminated final record', () => {
    expect(run('HOST=old\n\n\n', 'HOST', 'new').after).toBe('HOST=new\n\n\n');
    expect(run('HOST=old', 'HOST', 'new').after).toBe('HOST=new');
    expect(run('HOST=old\r\nOTHER=x', 'HOST', 'new').after).toBe('HOST=new\r\nOTHER=x');
  });

  it('appends with the existing CRLF style and separates an unterminated record', () => {
    expect(run('OTHER=x\r\n', 'HOST', 'new').after).toBe('OTHER=x\r\nHOST=new\r\n');
    expect(run('OTHER=x', 'HOST', 'new').after).toBe('OTHER=x\nHOST=new\n');
  });

  it('keeps an operator symlink and leaves the target inode alone on a no-op', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ocmgr-env-link-'));
    const file = join(dir, '.env');
    const target = join(dir, 'operator.env');
    try {
      writeFileSync(target, 'HOST=old\r\n', { mode: 0o600 });
      symlinkSync(target, file);
      const call = () =>
        execBash(['-c', `${envSet()}\nlog() { :; }\nenv_set "$1" HOST new`, 'bash', file]);
      call();
      expect(lstatSync(file).isSymbolicLink()).toBe(true);
      expect(readFileSync(target, 'utf8')).toBe('HOST=new\r\n');
      const before = statSync(target);
      call();
      expect(statSync(target).ino).toBe(before.ino);
      expect(statSync(target).mtimeMs).toBe(before.mtimeMs);
      expect(readdirSync(dir).sort()).toEqual(['.env', 'operator.env']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(['write', 'fchown', 'fchmod', 'fsync', 'replace'])(
    'keeps the original and cleans up after a %s failure',
    (failure) => {
      const dir = mkdtempSync(join(tmpdir(), 'ocmgr-env-failure-'));
      const file = join(dir, '.env');
      const before = 'HOST=old\r\nSECRET=untouched\r\n';
      const python = execBash(['-c', 'command -v python3']).trim();
      // Inject failures into the real Python filesystem calls, not the helper itself.
      const shim = join(dir, 'python3');
      writeFileSync(
        shim,
        `#!/bin/bash
shift # python3 - reads the helper program from stdin
exec '${python}' -c '
import os, sys
from pathlib import Path
original = Path(sys.argv[1]).read_bytes()
real_fdopen = os.fdopen
def checked_fdopen(fd, *args):
    assert os.fstat(fd).st_mode & 0o777 == 0o600
    assert len(list(Path(sys.argv[1]).parent.glob(".env-set-*"))) == 1
    return real_fdopen(fd, *args)
os.fdopen = checked_fdopen
def fail(*args, **kwargs):
    assert Path(sys.argv[1]).read_bytes() == original
    raise OSError("injected ${failure} failure")
if "${failure}" == "write":
    class BrokenWriter:
        def __init__(self, fd, *args):
            self.file = checked_fdopen(fd, *args)
        def __enter__(self): return self
        def __exit__(self, *args): self.file.close()
        def write(self, data):
            self.file.write(data[:3])
            self.file.flush()
            fail()
    os.fdopen = BrokenWriter
else:
    setattr(os, "${failure}", fail)
exec(compile(sys.stdin.read(), "env_set", "exec"))
' "$@"
`,
        { mode: 0o700 },
      );
      try {
        writeFileSync(file, before, { mode: 0o600 });
        const metadata = statSync(file);
        const result = spawnBash(
          [
            '-c',
            `set -euo pipefail\n${envSet()}\nlog() { printf '%s\\n' "$*" >&2; }\nenv_set "$1" HOST new`,
            'bash',
            file,
          ],
          {
            env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
          },
        );
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain(`injected ${failure} failure`);
        expect(result.stderr).not.toContain('setting it to');
        expect(readFileSync(file, 'utf8')).toBe(before);
        expect(statSync(file).ino).toBe(metadata.ino);
        expect(statSync(file).mode & 0o777).toBe(0o600);
        expect(readdirSync(dir).sort()).toEqual(['.env', 'python3']);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  /** `.env` holds secrets; replacement must not inherit a public temp-file mode. */
  it('keeps the file at 0600', () => {
    const { mode } = run(
      'OCMGR_PUBLIC_HOST=old.example.com\n',
      'OCMGR_PUBLIC_HOST',
      'new.example.com',
    );
    expect(mode).toBe(0o600);
  });

  /**
   * Detection and replacement must both treat the key literally, so a
   * metacharacter cannot select an unrelated key or cause the paths to disagree.
   */
  it('matches the key as a literal, not as a pattern', () => {
    const { after } = run('AXB=zzz\n', 'A.B', 'new');
    expect(after).toBe('AXB=zzz\nA.B=new\n');
  });

  /**
   * The value goes through a quoted argument and is encoded as bytes, so
   * escape sequences stay literal on both the append and replacement paths.
   */
  it('writes a value with a backslash in it byte for byte, on both paths', () => {
    const backslash = String.fromCharCode(92);
    const value = `p${backslash}nass${backslash}tword`;
    expect(run('OTHER=x\n', 'PASS', value).after).toBe(`OTHER=x\nPASS=${value}\n`);
    expect(run('PASS=old\n', 'PASS', value).after).toBe(`PASS=${value}\n`);
  });

  it('does not confuse a key with one it is a prefix of', () => {
    const { after } = run('OCMGR_PUBLIC_HOST_X=keep\n', 'OCMGR_PUBLIC_HOST', 'a.example.com');
    expect(after).toBe('OCMGR_PUBLIC_HOST_X=keep\nOCMGR_PUBLIC_HOST=a.example.com\n');
  });

  /** If this is what creates `.env`, it is created at 0600, not at the umask. */
  it('creates a missing file at 0600', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ocmgr-env-'));
    tempDirs.push(dir);
    const file = join(dir, '.env');
    execBash(
      [
        '-c',
        `set -euo pipefail\nlog() { printf '%s\\n' "$*" >&2; }\n${envSet()}\nenv_set "$1" "$2" "$3"`,
        'bash',
        file,
        'OCMGR_PUBLIC_HOST',
        'a.example.com',
      ],
      { forwardStderr: true },
    );
    expect(readFileSync(file, 'utf8')).toBe('OCMGR_PUBLIC_HOST=a.example.com\n');
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  /**
   * `doctor --init` only replaces the loopback default it wrote itself, so a
   * box installed with `--domain old.example.com` still holds the old URL.
   * `env_set` must run before the assertion so a second `--domain` can win;
   * the assertion proves the new value took.
   */
  it('sets OCMGR_PUBLIC_URL from --domain before it asserts it', () => {
    const source = read(SCRIPT);
    const set = source.indexOf('env_set "$INSTALL_DIR/deploy/.env" OCMGR_PUBLIC_URL');
    const assertion = source.indexOf('grep -qxF "OCMGR_PUBLIC_URL=https://$DOMAIN"');
    expect(set, 'the --domain branch never sets OCMGR_PUBLIC_URL').toBeGreaterThan(-1);
    expect(assertion).toBeGreaterThan(set);
  });

  it('is what the --domain branch uses for OCMGR_PUBLIC_HOST', () => {
    const source = read(SCRIPT);
    expect(source).toMatch(/env_set "\$INSTALL_DIR\/deploy\/\.env" OCMGR_PUBLIC_HOST "\$DOMAIN"/);
    // An absence check would prevent a second `--domain` from taking effect.
    expect(source, 'OCMGR_PUBLIC_HOST is appended only when absent again').not.toMatch(
      /grep -q '\^OCMGR_PUBLIC_HOST='/,
    );
  });

  /**
   * COMPOSE_PROFILES lets a plain `up -d` recreate Caddy and Outpost alongside
   * the app. The installer writes it only after the events profile has started
   * in its own order, and clears it for its own commands so a re-run does not
   * start Outpost alongside the first boot's migration.
   */
  it('remembers its profiles in COMPOSE_PROFILES, after starting them in order', () => {
    const source = read(SCRIPT);
    expect(source).toMatch(
      /COMPOSE=\(env COMPOSE_PROFILES= docker compose -f "\$INSTALL_DIR\/deploy\/docker-compose\.yml"\)/,
    );
    const events = source.indexOf('"$' + '{EVENTS_COMPOSE[@]}" up -d');
    const written = source.indexOf('env_set "$INSTALL_DIR/deploy/.env" COMPOSE_PROFILES');
    expect(events).toBeGreaterThan(-1);
    expect(written, 'COMPOSE_PROFILES is written before the events profile starts').toBeGreaterThan(
      events,
    );
  });
});
