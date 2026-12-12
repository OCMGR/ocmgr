import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));

/**
 * `--detach` returns at once, so its exit 0 means "started", never "passed".
 * Its output makes that distinction, and the run's log ends with its result.
 */
it('says a detached run is queued, not done, and ends its log with the exit code', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ocmgr-ci-detach-')));
  try {
    for (const folder of ['scripts', 'bin', 'tmp', 'logs']) mkdirSync(join(dir, folder));
    for (const name of ['ci-local.mjs', 'ci-lock.mjs', 'ci-resume.mjs'])
      copyFileSync(join(root, 'scripts', name), join(dir, 'scripts', name));
    mkdirSync(join(dir, 'packages/db/test'), { recursive: true });
    writeFileSync(
      join(dir, 'packages/db/test/cli-build.ts'),
      'export const beginCliBuild = () => () => {};',
    );
    writeFileSync(join(dir, 'scripts/ci-shards.json'), JSON.stringify({ unit: ['fixture-unit'] }));
    const executable = (name: string, body: string) =>
      writeFileSync(join(dir, 'bin', name), body, { mode: 0o755 });
    executable('git', '#!/bin/sh\nif [ "$1" = rev-parse ]; then echo abc123; fi\n');
    for (const name of ['docker', 'shellcheck', 'pnpm', 'gh'])
      executable(name, '#!/bin/sh\nexit 0\n');
    executable('nice', '#!/bin/sh\nshift 2\nexec "$@"\n');

    // A live run holds the lock: this test process.
    const lock = join(dir, 'tmp', 'ocmgr-ci-local.lock');
    mkdirSync(lock);
    writeFileSync(
      join(lock, 'owner.json'),
      JSON.stringify({ pid: process.pid, token: 'fixture', sha: 'def4567890', targets: ['all'] }),
    );

    const started = spawnSync(
      process.execPath,
      [join(dir, 'scripts/ci-local.mjs'), '--detach', '--wait', '--no-status', 'unit'],
      {
        cwd: dir,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
          TMPDIR: join(dir, 'tmp'),
          OCMGR_CI_LOG_DIR: join(dir, 'logs'),
          OCMGR_CI_WAIT_MS: '50',
        },
      },
    );
    expect(started.status).toBe(0);
    expect(started.stdout).toMatch(/queued behind pid \d+ on def45678/);
    expect(started.stdout).toMatch(/does not wait for the result/);
    expect(started.stdout).toContain('`local / test (unit)`');

    const [name] = readdirSync(join(dir, 'logs'));
    const log = join(dir, 'logs', name ?? '');
    const until = async (done: () => boolean) => {
      const deadline = Date.now() + 20_000;
      while (!done()) {
        if (Date.now() > deadline) throw new Error(`timed out; log:\n${readFileSync(log, 'utf8')}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    };
    await until(() => readFileSync(log, 'utf8').includes('waiting for'));
    expect(readFileSync(log, 'utf8')).not.toContain('ci:local: finished');

    rmSync(lock, { recursive: true, force: true });
    await until(() => readFileSync(log, 'utf8').includes('ci:local: finished'));
    expect(readFileSync(log, 'utf8').trimEnd().split('\n').at(-1)).toBe(
      'ci:local: finished, exit 0',
    );
    expect(existsSync(lock)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
