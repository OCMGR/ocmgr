import { spawn, spawnSync } from 'node:child_process';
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
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readLedger, remainingFiles, sealLedger } from '../scripts/ci-resume.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

it('reads a ledger: the latest record per file wins, a torn line is ignored', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ocmgr-ci-ledger-'));
  try {
    const path = join(dir, 'unit.jsonl');
    const line = (r: object) => JSON.stringify(r);
    writeFileSync(
      path,
      [
        line({ type: 'module', project: 'p', file: 'a.test.ts', state: 'failed' }),
        line({ type: 'module', project: 'p', file: 'b.test.ts', state: 'passed' }),
        line({ type: 'module', project: 'p', file: 'c.test.ts', state: 'skipped' }),
        line({ type: 'module', project: 'p', file: 'a.test.ts', state: 'passed' }),
        line({ type: 'module', project: 'q', file: 'b.test.ts', state: 'failed' }),
        '{"type":"module","proj',
      ].join('\n'),
    );
    const ledger = readLedger(path);
    expect([...ledger.done.values()].map((f) => `${f.project}:${f.file}`).sort()).toEqual([
      'p:a.test.ts',
      'p:b.test.ts',
      'p:c.test.ts',
    ]);
    expect([...ledger.failed.values()]).toEqual([{ project: 'q', file: 'b.test.ts' }]);
    expect(ledger.tainted).toBe(false);
    sealLedger(path);
    writeFileSync(path, `${line({ type: 'run', unhandledErrors: 1, reason: 'failed' })}\n`, {
      flag: 'a',
    });
    expect(readLedger(path).tainted).toBe(true);
    expect(readLedger(join(dir, 'missing.jsonl')).done.size).toBe(0);
    expect(
      remainingFiles(
        [
          { file: '/repo/a.test.ts', projectName: 'p' },
          { file: '/repo/b.test.ts', projectName: 'q' },
        ],
        readLedger(path),
        '/repo',
      ),
    ).toEqual([{ project: 'q', file: 'b.test.ts' }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The driver itself, with every external command stood in for. `pnpm exec
// vitest run` follows CI_TEST_PLAN: one entry per invocation, each the file
// records to append to the ledger and the exit code.
let dir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'ocmgr-ci-resume-')));
  for (const folder of ['scripts', 'bin', 'tmp', 'packages/db/test'])
    mkdirSync(join(dir, folder), { recursive: true });
  for (const name of ['ci-local.mjs', 'ci-lock.mjs', 'ci-resume.mjs', 'ci-progress-reporter.mjs'])
    copyFileSync(join(root, 'scripts', name), join(dir, 'scripts', name));
  writeFileSync(
    join(dir, 'packages/db/test/cli-build.ts'),
    'export const beginCliBuild = () => () => {};',
  );
  writeFileSync(join(dir, 'scripts/ci-shards.json'), JSON.stringify({ unit: ['fixture-unit'] }));
  const executable = (name: string, body: string) =>
    writeFileSync(join(dir, 'bin', name), body, { mode: 0o755 });
  executable('git', '#!/bin/sh\nif [ "$1" = rev-parse ]; then echo abc123; fi\n');
  executable('docker', '#!/bin/sh\nexit 0\n');
  executable('nice', '#!/bin/sh\nshift 2\nexec "$@"\n');
  executable(
    'gh',
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'repo') console.log('fixture/repo');
else if (args.includes('POST')) fs.appendFileSync(process.env.CI_TEST_STATUS_LOG, JSON.stringify(args) + '\\n');
else console.log('abc123');
`,
  );
  executable(
    'pnpm',
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] !== 'exec') process.exit(0);
fs.appendFileSync(process.env.CI_TEST_LOG, JSON.stringify(args) + '\\n');
if (args[2] === 'list') {
  process.stdout.write(process.env.CI_TEST_LIST);
  process.exit(0);
}
const counter = process.env.CI_TEST_LOG + '.n';
const n = fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf8')) : 0;
fs.writeFileSync(counter, String(n + 1));
const entry = JSON.parse(process.env.CI_TEST_PLAN)[n] ?? { records: [], exit: 0 };
for (const r of entry.records)
  fs.appendFileSync(process.env.OCMGR_CI_PROGRESS, JSON.stringify(r) + '\\n');
process.exit(entry.exit);
`,
  );
});
const stopChildren: (() => Promise<void>)[] = [];
afterEach(async () => {
  // Reap every direct child even when an assertion fails; no orphan sleeps.
  await Promise.all(stopChildren.splice(0).map((stop) => stop()));
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const mod = (file: string, state: string) => ({
  type: 'module',
  project: 'fixture-unit',
  file,
  state,
});
const listed = (...files: string[]) =>
  JSON.stringify(files.map((f) => ({ file: join(dir, f), projectName: 'fixture-unit' })));

/**
 * A run under the release train inherits its priority and borrowed ticket.
 * A fixture must use its own queue position, result files and detach state.
 */
function outerEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('OCMGR_CI_')) delete env[key];
  return env;
}

function driveFixture(plan: object[], extra: string[], env: Record<string, string>) {
  const log = join(dir, `commands-${Math.random()}`);
  const statuses = join(dir, 'statuses');
  return {
    log,
    statuses,
    args: [join(dir, 'scripts/ci-local.mjs'), ...extra, 'unit'],
    options: {
      cwd: dir,
      env: {
        ...outerEnv(),
        PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
        TMPDIR: join(dir, 'tmp'),
        CI_TEST_LOG: log,
        CI_TEST_STATUS_LOG: statuses,
        CI_TEST_PLAN: JSON.stringify(plan),
        CI_TEST_LIST: listed('a.test.ts', 'b.test.ts', 'c.test.ts'),
        ...env,
      },
    },
  };
}

function driveResult(log: string, statuses: string, code: number | null, output: string) {
  const calls = existsSync(log)
    ? readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as string[])
    : [];
  const last = readFileSync(statuses, 'utf8').trim().split('\n').at(-1) ?? '[]';
  const status = JSON.parse(last) as string[];
  return {
    code,
    output,
    calls,
    state: status.find((a) => a.startsWith('state='))?.slice(6),
    description: status.find((a) => a.startsWith('description='))?.slice(12) ?? '',
  };
}

function drive(plan: object[], extra: string[] = [], env: Record<string, string> = {}) {
  const fixture = driveFixture(plan, extra, env);
  const result = spawnSync(process.execPath, fixture.args, {
    ...fixture.options,
    encoding: 'utf8',
    timeout: 20_000,
  });
  return driveResult(fixture.log, fixture.statuses, result.status, result.stdout + result.stderr);
}

/** Direct children are reaped by this test process, not by init. */
function startChild(args: string[], env: NodeJS.ProcessEnv = outerEnv()) {
  const child = spawn(process.execPath, args, { cwd: dir, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '';
  let closed = false;
  child.stdout.on('data', (data) => {
    output += String(data);
  });
  child.stderr.on('data', (data) => {
    output += String(data);
  });
  child.on('error', (error) => {
    output += String(error);
  });
  const finished = new Promise<number | null>((resolve) => {
    child.once('close', (code) => {
      closed = true;
      resolve(code);
    });
  });
  const run = {
    child,
    finished,
    get output() {
      return output;
    },
    get closed() {
      return closed;
    },
    async until(text: string) {
      await expect
        .poll(
          () => {
            if (closed && !output.includes(text)) throw new Error(output);
            return output;
          },
          { timeout: 10_000, interval: 10 },
        )
        .toContain(text);
    },
  };
  stopChildren.push(async () => {
    if (!closed) child.kill('SIGTERM');
    await finished;
  });
  return run;
}

async function pipeHolder() {
  const run = startChild([
    '-e',
    `
process.stdin.resume();
process.stdin.on('end', () => process.exit(0));
console.log('ready');
`,
  ]);
  await run.until('ready');
  return run;
}

function startDrive() {
  const fixture = driveFixture([{ records: [], exit: 0 }], ['--wait'], { OCMGR_CI_WAIT_MS: '20' });
  const run = startChild(fixture.args, fixture.options.env);
  return {
    ...fixture,
    run,
    async result() {
      const code = await run.finished;
      return driveResult(fixture.log, fixture.statuses, code, run.output);
    },
  };
}

it('reruns a failed file once, and calls a pass on rerun a flake', () => {
  const run = drive([
    { records: [mod('a.test.ts', 'passed'), mod('b.test.ts', 'failed')], exit: 1 },
    { records: [mod('b.test.ts', 'passed')], exit: 0 },
  ]);
  expect(run.code, run.output).toBe(0);
  expect(run.calls).toHaveLength(2);
  expect(run.calls[0]).toContain('--reporter');
  expect(run.calls[1]?.slice(-1)).toEqual(['b.test.ts']);
  expect(run.state).toBe('success');
  expect(run.description).toContain('1 flaky file(s) passed on rerun');
});

it('fails when the rerun fails too, and resumes the next run from what passed', () => {
  const first = drive([
    { records: [mod('a.test.ts', 'passed'), mod('b.test.ts', 'failed')], exit: 1 },
    { records: [mod('b.test.ts', 'failed')], exit: 1 },
  ]);
  expect(first.code).toBe(1);
  expect(first.state).toBe('failure');
  // Resume is scoped to the same commit, so a's pass carries over.
  const second = drive([
    { records: [mod('b.test.ts', 'passed'), mod('c.test.ts', 'passed')], exit: 0 },
  ]);
  expect(second.code, second.output).toBe(0);
  const runs = second.calls.filter((c) => c[2] === 'run');
  expect(runs).toHaveLength(1);
  expect(runs[0]?.slice(-2)).toEqual(['b.test.ts', 'c.test.ts']);
  expect(second.description).toContain('resumed 1/3 files');
  const third = drive([]);
  expect(third.calls.filter((c) => c[2] === 'run')).toHaveLength(0);
  expect(third.state).toBe('success');
  expect(third.description).toContain('all 3 files passed earlier');
});

it('does not rerun a failure no file owns, and starts over after unhandled errors', () => {
  const crash = drive([{ records: [mod('a.test.ts', 'passed')], exit: 1 }]);
  expect(crash.calls.filter((c) => c[2] === 'run')).toHaveLength(1);
  expect(crash.state).toBe('failure');
  const unhandled = drive([
    { records: [mod('b.test.ts', 'passed'), { type: 'run', unhandledErrors: 2 }], exit: 1 },
  ]);
  expect(unhandled.state).toBe('failure');
  const fresh = drive([{ records: [], exit: 0 }]);
  const runs = fresh.calls.filter((c) => c[2] === 'run');
  expect(runs).toHaveLength(1);
  expect(runs[0]?.at(-1)).toMatch(/ci-progress-reporter\.mjs$/);
  expect(fresh.output).toContain('reported unhandled errors; running every file');
});

it('takes over a lock left by a driver that is gone', () => {
  const lock = join(dir, 'tmp/ocmgr-ci-local.lock');
  mkdirSync(lock);
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: dead, token: 't', step: null }));
  const run = drive([{ records: [], exit: 0 }]);
  expect(run.code, run.output).toBe(0);
  expect(run.output).toContain(`took over a stale lock from pid ${dead}`);
  expect(existsSync(lock)).toBe(false);
});

it('refuses a live lock without --wait, naming who holds it, and waits with it', async () => {
  const lock = join(dir, 'tmp/ocmgr-ci-local.lock');
  mkdirSync(lock);
  // This test's process keeps the lock live during the refusal check.
  writeFileSync(
    join(lock, 'owner.json'),
    JSON.stringify({ pid: process.pid, token: 't', sha: 'f00dfeed', targets: ['all'] }),
  );
  const refused = spawnSync(process.execPath, [join(dir, 'scripts/ci-local.mjs'), 'unit'], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...outerEnv(),
      PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
      TMPDIR: join(dir, 'tmp'),
    },
  });
  expect(refused.status).toBe(2);
  expect(refused.stderr).toContain(`pid ${process.pid} on f00dfeed (all)`);
  expect(refused.stderr).toContain('--wait');
  const holder = await pipeHolder();
  writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: holder.child.pid, token: 'u' }));
  const waiting = startDrive();
  await waiting.run.until(`waiting for ${lock}, held by pid ${holder.child.pid}`);
  expect(waiting.run.closed).toBe(false);
  expect(existsSync(waiting.log)).toBe(false);
  expect(JSON.parse(readFileSync(join(lock, 'owner.json'), 'utf8')).token).toBe('u');
  // Only release after the driver has observed the live holder and queued.
  holder.child.stdin.end();
  expect(await holder.finished).toBe(0);
  const waited = await waiting.result();
  expect(waited.code, waited.output).toBe(0);
  expect(waited.output).toContain(`took over a stale lock from pid ${holder.child.pid}`);
  expect(waited.calls).toHaveLength(1);
  expect(existsSync(lock)).toBe(false);
  expect(readdirSync(`${lock}.queue`)).toEqual([]);
}, 30_000);

it('waits behind an earlier ticket, refuses without --wait, and runs before a later ticket', async () => {
  // Reproduce a surrounding release train: neither its priority nor its
  // borrowed ticket may let this fixture jump ahead of the planted waiter.
  vi.stubEnv('OCMGR_CI_PRIORITY', 'train');
  vi.stubEnv('OCMGR_CI_TICKET', '0-000000000000000-1-00000000-0000-0000-0000-000000000000.json');
  const lock = join(dir, 'tmp/ocmgr-ci-local.lock');
  const queued = `${lock}.queue`;
  mkdirSync(queued, { recursive: true });
  const earlier = await pipeHolder();
  const ticket = `1-000000000000001-${earlier.child.pid}-00000000-0000-0000-0000-000000000000.json`;
  writeFileSync(join(queued, ticket), JSON.stringify({ pid: earlier.child.pid, sha: 'beefcafe' }));
  const refused = spawnSync(process.execPath, [join(dir, 'scripts/ci-local.mjs'), 'unit'], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...outerEnv(),
      PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
      TMPDIR: join(dir, 'tmp'),
    },
  });
  expect(refused.status).toBe(2);
  expect(refused.stderr).toContain('1 local CI run(s) are queued');
  expect(existsSync(lock)).toBe(false);
  const waiting = startDrive();
  await waiting.run.until(`waiting for ${lock}; 1 queued ahead`);
  expect(waiting.run.closed).toBe(false);
  expect(existsSync(waiting.log)).toBe(false);
  expect(existsSync(lock)).toBe(false);
  const own = readdirSync(queued).filter((name) => name !== ticket);
  expect(own).toHaveLength(1);
  expect(own[0]).toContain(`-${waiting.run.child.pid}-`);
  // A later live waiter must not block this run once the earlier one exits.
  const later = `1-999999999999999-${process.pid}-00000000-0000-0000-0000-000000000001.json`;
  writeFileSync(join(queued, later), '{}');
  earlier.child.stdin.end();
  expect(await earlier.finished).toBe(0);
  const waited = await waiting.result();
  expect(waited.code, waited.output).toBe(0);
  expect(waited.calls).toHaveLength(1);
  expect(existsSync(lock)).toBe(false);
  // Its own ticket went with it, the dead one was swept, the later one remains.
  expect(readdirSync(queued)).toEqual([later]);
}, 30_000);

it('a train run uses the ticket it was handed and goes ahead of ordinary waiters', () => {
  const lock = join(dir, 'tmp/ocmgr-ci-local.lock');
  const queued = `${lock}.queue`;
  mkdirSync(queued, { recursive: true });
  const waiter = `1-000000000000001-${process.pid}-00000000-0000-0000-0000-000000000001.json`;
  const train = `0-000000000000002-${process.pid}-00000000-0000-0000-0000-000000000002.json`;
  writeFileSync(join(queued, waiter), '{}');
  writeFileSync(join(queued, train), '{}');
  const ran = drive([{ records: [], exit: 0 }], [], {
    OCMGR_CI_PRIORITY: 'train',
    OCMGR_CI_TICKET: train,
  });
  expect(ran.code, ran.output).toBe(0);
  // The parent train owns its ticket and releases it; the waiter keeps its place.
  expect(readdirSync(queued).sort()).toEqual([train, waiter].sort());
});

it('--detach returns at once and the run carries on in its own session', async () => {
  const logs = join(dir, 'runs');
  const result = spawnSync(
    process.execPath,
    [join(dir, 'scripts/ci-local.mjs'), '--detach', '--no-status', 'unit'],
    {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...outerEnv(),
        PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
        TMPDIR: join(dir, 'tmp'),
        OCMGR_CI_LOG_DIR: logs,
        CI_TEST_LOG: join(dir, 'detached-commands'),
        CI_TEST_PLAN: JSON.stringify([{ records: [], exit: 0 }]),
        CI_TEST_LIST: '[]',
      },
    },
  );
  expect(result.status, result.stderr).toBe(0);
  const pid = Number(/detached as pid (\d+)/.exec(result.stdout)?.[1]);
  const log = /log (\S+\.log)/.exec(result.stdout)?.[1] as string;
  expect(pid).toBeGreaterThan(0);
  const deadline = Date.now() + 10_000;
  while (!readFileSync(log, 'utf8').includes('ci:local: finished, exit')) {
    if (Date.now() > deadline) throw new Error(readFileSync(log, 'utf8'));
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  expect(readFileSync(log, 'utf8')).toContain('ci:local: unit passed');
  expect(existsSync(join(dir, 'tmp/ocmgr-ci-local.lock'))).toBe(false);
});
