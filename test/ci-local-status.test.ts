import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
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
const schedule = [2_000, 5_000, 15_000, 30_000];

function runFixture({ mode = 'ok', outcome = 'success', failures = 0, noStatus = false } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ocmgr-ci-status-')));
  try {
    for (const folder of ['scripts', 'bin', 'tmp', 'deploy/zapier'])
      mkdirSync(join(dir, folder), { recursive: true });
    for (const name of ['ci-local.mjs', 'ci-lock.mjs', 'ci-resume.mjs', 'ci-shards.json'])
      copyFileSync(join(root, 'scripts', name), join(dir, 'scripts', name));
    const executable = (name: string, source: string) =>
      writeFileSync(join(dir, 'bin', name), source, { mode: 0o755 });
    executable(
      'git',
      `#!${process.execPath}
const fs = require('node:fs');
if (process.argv[2] === 'rev-parse') console.log('abc123');
else if (fs.existsSync(process.env.CI_TEST_DIR + '/changed')) console.log(' M source.txt');
`,
    );
    executable('shellcheck', '#!/bin/sh\nexit 0\n');
    if (outcome !== 'spawn-error') executable('nice', '#!/bin/sh\nshift 2\nexec "$@"\n');
    executable(
      'gh',
      String.raw`#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'repo') console.log('fixture/repo');
else if (!args.includes('POST')) console.log('abc123');
else {
  const log = process.env.CI_TEST_DIR + '/statuses';
  const previous = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) : [];
  const attempts = previous.filter(call => JSON.stringify(call) === JSON.stringify(args)).length;
  fs.appendFileSync(log, JSON.stringify(args) + '\n');
  const check = args.includes('context=local / check');
  const pending = args.includes('state=pending');
  const mode = process.env.CI_TEST_MODE;
  const outcome = process.env.CI_TEST_OUTCOME;
  const fail = mode === 'never' || (check && (
    (mode === 'pending' && pending && attempts < 5) ||
    (mode === 'transient' && !pending && attempts < Number(process.env.CI_TEST_FAILURES)) ||
    (mode === 'recover' && !pending && attempts < 5 &&
      (outcome !== 'checkout-changed' || args.includes('state=error')))
  ));
  if (fail) {
    console.error('error connecting to api.github.com');
    process.exitCode = 1;
  }
}
`,
    );
    const runner = `#!${process.execPath}
const fs = require('node:fs');
const command = process.argv[2];
const outcome = process.env.CI_TEST_OUTCOME;
if (outcome === 'checkout-changed' && command === 'test')
  fs.writeFileSync(process.env.CI_TEST_DIR + '/changed', '1');
if (outcome === 'interrupted' && command === 'lint') process.kill(process.ppid, 'SIGTERM');
if ((outcome === 'failure' && command === 'lint') ||
    (outcome === 'install' && command === 'install') ||
    (outcome === 'build' && command === 'build')) process.exitCode = 1;
`;
    executable('pnpm', runner);
    executable('npm', runner);
    const preload = join(dir, 'preload.mjs');
    writeFileSync(
      preload,
      String.raw`
import { appendFileSync } from 'node:fs';
const timeout = globalThis.setTimeout;
const error = console.error;
let retrying = false;
console.error = (...args) => {
  retrying = String(args[0]).startsWith('ci:local: retrying the ');
  error(...args);
};
globalThis.setTimeout = (fn, ms, ...args) => {
  // Leave interruption cleanup timers alone; only skip and record status backoff.
  if (retrying) {
    retrying = false;
    appendFileSync(process.env.CI_TEST_DIR + '/delays', ms + '\n');
    return timeout(fn, 0, ...args);
  }
  return timeout(fn, ms, ...args);
};
`,
    );
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        preload,
        join(dir, 'scripts/ci-local.mjs'),
        ...(noStatus ? ['--no-status'] : []),
        'check',
        'zapier',
      ],
      {
        cwd: dir,
        encoding: 'utf8',
        timeout: 50_000,
        env: {
          ...process.env,
          PATH: join(dir, 'bin'),
          TMPDIR: join(dir, 'tmp'),
          OCMGR_CI_MACHINE: 'fixture machine',
          CI_TEST_DIR: dir,
          CI_TEST_MODE: mode,
          CI_TEST_OUTCOME: outcome,
          CI_TEST_FAILURES: String(failures),
        },
      },
    );
    const lines = (name: string) =>
      existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8').trim().split('\n') : [];
    expect(result.error).toBeUndefined();
    expect(existsSync(join(dir, 'tmp/ocmgr-ci-local.lock'))).toBe(false);
    return {
      code: result.status,
      output: result.stdout + result.stderr,
      calls: lines('statuses').map((line) => JSON.parse(line) as string[]),
      delays: lines('delays').map(Number),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

it.each([1, 2, 3, 4])(
  'retries %i transient failures with the backoff schedule',
  (failures) => {
    const result = runFixture({ mode: 'transient', failures });
    expect(result.code, result.output).toBe(0);
    expect(result.delays).toEqual(schedule.slice(0, failures));
    expect(result.calls).toHaveLength(4 + failures);
    expect(result.output).not.toContain('reposted');
    expect(result.output).not.toContain('never reached GitHub');
  },
  60_000,
);

it.each([
  { outcome: 'success', state: 'success', code: 0, description: 'passed in' },
  { outcome: 'failure', state: 'failure', code: 1, description: 'failed in' },
  { outcome: 'install', state: 'error', code: 1, description: 'install or build failed' },
  { outcome: 'build', state: 'error', code: 1, description: 'install or build failed' },
  { outcome: 'interrupted', state: 'error', code: 143, description: 'interrupted' },
  { outcome: 'spawn-error', state: 'error', code: 1, description: 'could not run CI step' },
  {
    outcome: 'checkout-changed',
    state: 'error',
    code: 1,
    description: 'checkout changed during local CI; rerun required',
  },
])(
  'reposts the recorded final status after $outcome',
  ({ outcome, state, code, description }) => {
    const result = runFixture({ mode: 'recover', outcome });
    expect(result.code, result.output).toBe(code);
    const failedPost = result.calls.find(
      (args) => args.includes('context=local / check') && args.includes(`state=${state}`),
    );
    expect(failedPost).toContain('repos/fixture/repo/statuses/abc123');
    expect(failedPost?.find((arg) => arg.startsWith('description='))).toContain(description);
    expect(result.calls.at(-1)).toEqual(failedPost);
    expect(
      result.calls.filter((args) => JSON.stringify(args) === JSON.stringify(failedPost)),
    ).toHaveLength(6);
    expect(result.delays).toEqual(schedule);
    expect(result.output).toContain(
      `ci:local: reposted the check status (${state}) after an earlier post failed`,
    );
    expect(result.output).not.toContain('reposted the zapier');
  },
  60_000,
);

it.each(['ok', 'pending'])(
  'does not repost when the latest posts succeeded (%s)',
  (mode) => {
    const result = runFixture({ mode });
    expect(result.code, result.output).toBe(0);
    expect(result.calls).toHaveLength(mode === 'ok' ? 4 : 8);
    expect(result.delays).toEqual(mode === 'ok' ? [] : schedule);
    expect(result.output).not.toContain('reposted');
    expect(result.output).not.toContain('never reached GitHub');
  },
  60_000,
);

it.each([
  { outcome: 'success', code: 0, state: 'success' },
  { outcome: 'failure', code: 1, state: 'failure' },
  { outcome: 'interrupted', code: 143, state: 'error' },
])(
  'preserves the exit code for $outcome when no post succeeds',
  ({ outcome, code, state }) => {
    const result = runFixture({ mode: 'never', outcome });
    expect(result.code, result.output).toBe(code);
    expect(result.calls).toHaveLength(30);
    expect(result.delays).toEqual(Array.from({ length: 6 }, () => schedule).flat());
    expect(result.output).toContain(`the check status never reached GitHub (wanted ${state})`);
    expect(result.output).toContain('the zapier status never reached GitHub');
    expect(result.output).toContain("status publication does not change the run's exit code");
  },
  60_000,
);

it('does not post or retry with --no-status', () => {
  const result = runFixture({ mode: 'never', noStatus: true });
  expect(result.code, result.output).toBe(0);
  expect(result.calls).toEqual([]);
  expect(result.delays).toEqual([]);
  expect(result.output).not.toContain('reposted');
  expect(result.output).not.toContain('never reached GitHub');
}, 60_000);
