import { spawn, spawnSync } from 'node:child_process';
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

it.each([
  ...(
    [
      ...(['group', 'driver', 'child'] as const).flatMap((target) =>
        (['SIGINT', 'SIGTERM'] as const).map((signal) => ({ target, signal, stubborn: false })),
      ),
      { target: 'between', signal: 'SIGINT', stubborn: false },
      { target: 'finished', signal: 'SIGINT', stubborn: false },
      { target: 'spawn-error', signal: 'SIGINT', stubborn: false },
      { target: 'ordinary', signal: 'SIGINT', stubborn: false },
      { target: 'driver', signal: 'SIGTERM', stubborn: true },
    ] as const
  ).map((entry) => ({ ...entry, probeErrors: 0, statusAck: false })),
  { target: 'driver', signal: 'SIGINT', stubborn: false, probeErrors: 3, statusAck: false },
  { target: 'driver', signal: 'SIGINT', stubborn: false, probeErrors: -1, statusAck: false },
  { target: 'driver', signal: 'SIGINT', stubborn: false, probeErrors: -2, statusAck: false },
  { target: 'finished', signal: 'SIGINT', stubborn: false, probeErrors: 0, statusAck: true },
] as const)(
  'handles $target $signal (stubborn=$stubborn, probeErrors=$probeErrors, statusAck=$statusAck) without overlapping targets or cleanup',
  async ({ target, signal, stubborn, probeErrors, statusAck }) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ocmgr-ci-interrupt-')));
    let childPid: number | undefined;
    let stepGroup: number | undefined;
    let driver: ReturnType<typeof spawn> | undefined;
    const kill = (pid: number | undefined, signal: NodeJS.Signals) => {
      if (pid === undefined) return;
      try {
        process.kill(pid, signal);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    };
    try {
      for (const folder of ['scripts', 'bin', 'tmp']) mkdirSync(join(dir, folder));
      for (const name of ['ci-local.mjs', 'ci-lock.mjs', 'ci-resume.mjs'])
        copyFileSync(join(root, 'scripts', name), join(dir, 'scripts', name));
      mkdirSync(join(dir, 'packages/db/test'), { recursive: true });
      writeFileSync(
        join(dir, 'packages/db/test/cli-build.ts'),
        'export const beginCliBuild = () => () => {};',
      );
      writeFileSync(
        join(dir, 'scripts/ci-shards.json'),
        JSON.stringify({ unit: ['fixture-unit'], engine: ['fixture-engine'] }),
      );
      const executable = (name: string, body: string) =>
        writeFileSync(join(dir, 'bin', name), body, { mode: 0o755 });
      executable('git', '#!/bin/sh\nif [ "$1" = rev-parse ]; then echo abc123; fi\n');
      executable('docker', '#!/bin/sh\nexit 0\n');
      executable('shellcheck', '#!/bin/sh\nexit 0\n');
      if (target !== 'spawn-error') executable('nice', '#!/bin/sh\nshift 2\nexec "$@"\n');
      executable(
        'gh',
        `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'repo') console.log('fixture/repo');
else if (args.includes('POST')) {
  fs.appendFileSync(process.env.CI_TEST_STATUS_LOG, JSON.stringify(args) + '\\n');
  if (['between','finished'].includes(process.env.CI_TEST_TARGET) && args.includes('state=success') && args.includes('context=local / test (' + (process.env.CI_TEST_TARGET === 'between' ? 'unit' : 'engine') + ')')) {
    process.kill(process.ppid, 'SIGINT');
    if (process.env.CI_TEST_STATUS_ACK === 'true') {
      const poll = setInterval(() => {
        if (!fs.existsSync(process.env.CI_TEST_ACK)) return;
        fs.writeFileSync(process.env.CI_TEST_STATUS_OBSERVED, 'signal dispatched before status exit');
        clearInterval(poll);
        clearTimeout(deadline);
        process.stderr.write('x'.repeat(128 * 1024) + 'fixture-status-stderr-tail');
        process.exitCode = 1;
      }, 5);
      const deadline = setTimeout(() => process.exit(72), 1000);
    }
  }
} else console.log('abc123');
`,
      );
      // The driver runs vitest through this pnpm stand-in directly; a child
      // cancelled by a signal must not turn into an ordinary exit 1.
      executable(
        'pnpm',
        `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const args = process.argv.slice(2);
if (args[0] !== 'exec') process.exit(0);
const stage = args.includes('fixture-unit') ? 'unit' : 'engine';
fs.appendFileSync(process.env.CI_TEST_LOG, stage + '\\n');
if (stage !== 'unit') process.exit(0);
if (['between','finished'].includes(process.env.CI_TEST_TARGET)) process.exit(0);
if (process.env.CI_TEST_TARGET === 'ordinary') process.exit(1);
const stubborn = process.env.CI_TEST_STUBBORN === 'true';
if (stubborn) for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => {});
const descendant = spawn(process.execPath, ['-e', ${JSON.stringify(`
const fs = require('node:fs');
const path = require('node:path');
const stubborn = process.env.CI_TEST_STUBBORN === 'true';
// Never outlive the stand-in that started it by long, whatever the case does
// to it: a descendant left running is a process leaked per test run. The
// delay leaves room for the signal cleanup the cases assert on.
process.on('disconnect', () => setTimeout(() => process.exit(0), 1000).unref());
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
  if (stubborn) return;
  setTimeout(() => {
    fs.writeFileSync(process.env.CI_TEST_CLEANUP, String(fs.existsSync(path.join(process.env.TMPDIR, 'ocmgr-ci-local.lock'))));
    process.exit(0);
  }, 100);
});
process.send('ready');
setInterval(() => {}, 1000);
`)}], {stdio:['ignore','ignore','ignore','ipc']});
descendant.once('message', () => {
  const group = Number(execFileSync('ps', ['-o', 'pgid=', '-p', String(process.pid)], {encoding:'utf8'}).trim());
  // Write then rename: the test polls for the file and must never read it half written.
  fs.writeFileSync(process.env.CI_TEST_READY + '.tmp', JSON.stringify({pid:process.pid, group}));
  fs.renameSync(process.env.CI_TEST_READY + '.tmp', process.env.CI_TEST_READY);
});
// The pre-fix synchronous driver must also be able to complete driver-only cases.
if (!stubborn) setTimeout(() => process.exit(0), 1000);
`,
      );
      const log = join(dir, 'commands');
      const ready = join(dir, 'ready');
      const statuses = join(dir, 'statuses');
      const cleanup = join(dir, 'cleanup');
      const probes = join(dir, 'probes');
      const ack = join(dir, 'signal-ack');
      const statusObserved = join(dir, 'status-observed');
      const preload = join(dir, 'preload.mjs');
      writeFileSync(
        preload,
        `
import { appendFileSync, writeFileSync } from 'node:fs';
const kill = process.kill.bind(process);
let probes = 0;
process.kill = (pid, signal) => {
  if (pid < 0 && signal === 0) {
    appendFileSync(process.env.CI_TEST_PROBES, 'probe\\n');
    if (${probeErrors} < 0 || ++probes <= ${probeErrors}) {
      throw Object.assign(new Error('fixture group probe denied'), {code:${probeErrors === -2 ? "'EIO'" : "'EPERM'"}});
    }
  }
  return kill(pid, signal);
};
if (${statusAck}) {
  process.on('SIGINT', () => writeFileSync(process.env.CI_TEST_ACK, 'received'));
  // Exercise exhausted retries and the final repost without real backoff waits.
  const timeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...args) =>
    timeout(fn, [2000, 5000, 15000, 30000].includes(ms) ? 0 : ms, ...args);
}
`,
      );
      driver = spawn(
        process.execPath,
        ['--import', preload, join(dir, 'scripts/ci-local.mjs'), 'unit', 'engine'],
        {
          cwd: dir,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            ...process.env,
            PATH:
              target === 'spawn-error'
                ? join(dir, 'bin')
                : `${join(dir, 'bin')}:${process.env.PATH}`,
            TMPDIR: join(dir, 'tmp'),
            CI_TEST_LOG: log,
            CI_TEST_READY: ready,
            CI_TEST_STATUS_LOG: statuses,
            CI_TEST_CLEANUP: cleanup,
            CI_TEST_TARGET: target,
            CI_TEST_STUBBORN: String(stubborn),
            CI_TEST_PROBES: probes,
            CI_TEST_ACK: ack,
            CI_TEST_STATUS_OBSERVED: statusObserved,
            CI_TEST_STATUS_ACK: String(statusAck),
          },
        },
      );
      let output = '';
      driver.stdout?.on('data', (bytes) => {
        output += String(bytes);
      });
      driver.stderr?.on('data', (bytes) => {
        output += String(bytes);
      });
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolve, reject) => {
          driver?.once('error', reject);
          driver?.once('close', (code, signal) => resolve({ code, signal }));
        },
      );
      if (!['between', 'finished', 'ordinary', 'spawn-error'].includes(target)) {
        while (!existsSync(ready)) {
          if (driver.exitCode !== null || driver.signalCode !== null) throw new Error(output);
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        const started = JSON.parse(readFileSync(ready, 'utf8')) as { pid: number; group: number };
        childPid = started.pid;
        stepGroup = started.group;
        kill(
          target === 'group'
            ? -(driver.pid as number)
            : target === 'driver'
              ? driver.pid
              : childPid,
          signal,
        );
      }
      const result = await exited;
      expect(existsSync(log) ? readFileSync(log, 'utf8') : '', output).toBe(
        target === 'spawn-error'
          ? ''
          : ['ordinary', 'finished'].includes(target)
            ? 'unit\nengine\n'
            : 'unit\n',
      );
      expect(result.code, output).toBe(
        ['ordinary', 'spawn-error'].includes(target) ? 1 : signal === 'SIGINT' ? 130 : 143,
      );
      expect(existsSync(join(dir, 'tmp/ocmgr-ci-local.lock'))).toBe(probeErrors < 0);
      if (probeErrors < 0) expect(output).toContain('could not confirm CI step cleanup');
      if (probeErrors === -2) expect(output).toContain('(EIO)');
      if (probeErrors !== 0 && probeErrors !== -2)
        expect(readFileSync(probes, 'utf8').trim().split('\n').length).toBeGreaterThan(3);
      if (statusAck) {
        expect(readFileSync(statusObserved, 'utf8')).toBe('signal dispatched before status exit');
        expect(output).toContain('could not post the engine status:');
        // Each exhausted batch reports one capped diagnostic, including the repost.
        expect(output.length).toBeGreaterThanOrEqual(2 * 64 * 1024);
        expect(output.length).toBeLessThan(140_000);
        expect(output).not.toContain('fixture-status-stderr-tail');
      }
      if (stepGroup !== undefined) {
        const group = stepGroup;
        expect(() => process.kill(-group, 0)).toThrow();
        if (!stubborn) expect(readFileSync(cleanup, 'utf8')).toBe('true');
      }
      const latest = new Map<string, string>();
      for (const line of readFileSync(statuses, 'utf8').trim().split('\n')) {
        const args = JSON.parse(line) as string[];
        const context = args.find((arg) => arg.startsWith('context='));
        const state = args.find((arg) => arg.startsWith('state='));
        if (context && state) latest.set(context, state);
      }
      expect(latest.get('context=local / test (unit)')).toBe(
        ['between', 'finished'].includes(target)
          ? 'state=success'
          : target === 'ordinary'
            ? 'state=failure'
            : 'state=error',
      );
      expect(latest.get('context=local / test (engine)')).toBe(
        ['ordinary', 'finished'].includes(target) ? 'state=success' : 'state=error',
      );
    } finally {
      kill(driver?.pid === undefined ? undefined : -driver.pid, 'SIGKILL');
      kill(stepGroup === undefined ? undefined : -stepGroup, 'SIGKILL');
      kill(childPid, 'SIGKILL');
      rmSync(dir, { recursive: true, force: true });
    }
  },
  // One case deliberately waits through the driver's real five-second grace.
  15_000,
);

it.each([
  { change: 'tracked', during: 'lint' },
  { change: 'untracked', during: 'lint' },
  { change: 'head', during: 'lint' },
  { change: 'tracked', during: 'typecheck' },
  { change: 'tracked', during: 'npm-test' },
  { change: 'ignored', during: 'lint' },
  { change: 'ignored', during: 'npm-test' },
])(
  'certifies only the captured checkout after $change changes during $during',
  ({ change, during }) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ocmgr-ci-drift-')));
    try {
      for (const folder of ['scripts', 'bin', 'tmp', 'deploy/zapier'])
        mkdirSync(join(dir, folder), { recursive: true });
      for (const name of ['ci-local.mjs', 'ci-lock.mjs', 'ci-resume.mjs', 'ci-shards.json'])
        copyFileSync(join(root, 'scripts', name), join(dir, 'scripts', name));
      writeFileSync(join(dir, '.gitignore'), 'bin/\ntmp/\n.probe-*\nbuild-output/\n');
      writeFileSync(join(dir, 'source.txt'), 'committed source\n');
      const git = (...args: string[]) => {
        const result = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
        expect(result.status, result.stderr).toBe(0);
        return result.stdout.trim();
      };
      git('init', '-q');
      git('config', 'user.name', 'CI fixture');
      git('config', 'user.email', 'ci@example.com');
      git('config', 'commit.gpgsign', 'false');
      git('config', 'core.hooksPath', '/dev/null');
      git('add', '.');
      git('commit', '-qm', 'fixture');
      const sha = git('rev-parse', 'HEAD');
      const executable = (name: string, source: string) =>
        writeFileSync(join(dir, 'bin', name), source, { mode: 0o755 });
      executable('shellcheck', '#!/bin/sh\nexit 0\n');
      executable('nice', '#!/bin/sh\nshift 2\nexec "$@"\n');
      executable(
        'gh',
        String.raw`#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'repo') console.log('fixture/repo');
else if (args.includes('POST')) fs.appendFileSync(process.env.CI_TEST_STATUS_LOG, JSON.stringify(args) + '\n');
else console.log(process.env.CI_TEST_SHA);
`,
      );
      const runner = String.raw`#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const root = process.env.CI_TEST_ROOT;
const command = process.argv[2];
const stage = path.basename(process.argv[1]) === 'npm' ? 'npm-' + command : command;
fs.appendFileSync(path.join(root, '.probe-steps'), stage + '\n');
if (stage !== process.env.CI_TEST_DURING || fs.existsSync(path.join(root, '.probe-changed'))) process.exit(0);
fs.writeFileSync(path.join(root, '.probe-changed'), '1');
switch (process.env.CI_TEST_CHANGE) {
  case 'tracked': fs.appendFileSync(path.join(root, 'source.txt'), 'changed during CI\n'); break;
  case 'untracked': fs.writeFileSync(path.join(root, 'new-source.txt'), 'new source\n'); break;
  case 'head': execFileSync('git', ['commit', '--allow-empty', '-qm', 'new HEAD'], { cwd: root }); break;
  case 'ignored': fs.mkdirSync(path.join(root, 'build-output')); fs.writeFileSync(path.join(root, 'build-output/result'), 'build'); break;
}
`;
      executable('pnpm', runner);
      executable('npm', runner);
      const log = join(dir, '.probe-status.jsonl');
      const targets =
        during === 'npm-test'
          ? change === 'ignored'
            ? ['zapier']
            : ['check', 'zapier']
          : ['check'];
      const result = spawnSync(process.execPath, [join(dir, 'scripts/ci-local.mjs'), ...targets], {
        cwd: dir,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
          TMPDIR: join(dir, 'tmp'),
          CI_TEST_ROOT: dir,
          CI_TEST_SHA: sha,
          CI_TEST_CHANGE: change,
          CI_TEST_DURING: during,
          CI_TEST_STATUS_LOG: log,
        },
      });
      const calls = readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as string[]);
      const latest = new Map<string, string>();
      for (const call of calls) {
        expect(call).toContain(`repos/fixture/repo/statuses/${sha}`);
        const context = call.find((value) => value.startsWith('context='));
        const state = call.find((value) => value.startsWith('state='));
        expect(context).toBeDefined();
        expect(state).toBeDefined();
        if (context && state) latest.set(context, state);
      }
      expect(result.status, result.stdout + result.stderr).toBe(change === 'ignored' ? 0 : 1);
      for (const target of targets)
        expect(latest.get(`context=local / ${target}`)).toBe(
          change === 'ignored' ? 'state=success' : 'state=error',
        );
      if (change === 'ignored') {
        const steps = readFileSync(join(dir, '.probe-steps'), 'utf8').trim().split('\n');
        expect(steps).toEqual(
          during === 'npm-test'
            ? ['npm---version', 'npm-ci', 'npm-test', 'npm-run']
            : ['install', 'build', 'lint', 'typecheck', 'audit'],
        );
      }
      if (during === 'npm-test' && change === 'tracked')
        expect(calls.some((call) => call.includes('state=success'))).toBe(true);
      if (change === 'head') {
        expect(git('rev-parse', 'HEAD')).not.toBe(sha);
        expect(git('status', '--porcelain')).toBe('');
      } else if (change !== 'ignored') expect(git('status', '--porcelain')).not.toBe('');
      expect(existsSync(join(dir, 'tmp/ocmgr-ci-local.lock'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
