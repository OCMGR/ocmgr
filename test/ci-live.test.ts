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
import { afterEach, beforeEach, expect, it } from 'vitest';
import { linuxGateway, publishedPostgres } from '../apps/api/test/host-reporting/network.js';
import {
  checkLivePrereqs,
  LIVE_TESTS,
  LIVE_TRIGGERS,
  liveHostEnv,
  outpostImage,
  touchesLive,
} from '../scripts/ci-live.mjs';
import { contextFor, EXTRA_TARGETS, RELEASE_TARGETS, TARGETS } from '../scripts/ci-local.mjs';
import { exists, ROOT, read } from './workspace.js';

let dir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'ocmgr-ci-live-')));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it('keeps the live paths current and reports the first match in change order', () => {
  for (const path of LIVE_TRIGGERS) expect(exists(path), path).toBe(true);
  for (const path of [
    'plugins/hermes/__init__.py',
    'packages/engine/src/workflow.ts',
    'apps/web/src/screens/Outbox.tsx',
    'apps/api/test/host-reporting/bridge.ts',
    'apps/api/test/host-reporting-live.test.ts',
    'apps/api/test/attention-live.test.ts',
    'packages/events/src/mcp-callback.ts',
  ])
    expect(touchesLive(['docs/README.md', path, 'plugins/README.md'])).toBe(path);
  expect(
    touchesLive([
      'packages/core/src/score.ts',
      'docs/README.md',
      'pnpm-lock.yaml',
      'packages/events/src/audit.ts',
      'packages/engine/src/workflow.ts.bak',
      'plugins-old/foo',
      // Hub files nearly every tool or UI change touches: the train covers them.
      'packages/mcp/src/tools/index.ts',
      'packages/mcp/src/tool-privacy.ts',
      'apps/api/src/v1/router.ts',
      'apps/api/src/mcp.ts',
      'apps/web/src/screens/Home.tsx',
      'packages/events/src/jobs.ts',
    ]),
  ).toBeNull();
});

it('adds live to release requirements only and builds the fixture image', () => {
  expect(EXTRA_TARGETS).toContain('live');
  expect(TARGETS).not.toContain('live');
  expect(RELEASE_TARGETS).toEqual([...TARGETS, 'live']);
  expect(contextFor('live')).toBe('local / live');
  expect(read('apps/api/test/outpost-live-stack.ts')).toContain(
    `export const NEW_OUTPOST = '${outpostImage()}'`,
  );
  expect(read('plugins/README.md')).toContain(`docker build -t ${outpostImage()} `);
});

it('uses a concrete Linux bridge address and connects only the matching test database', () => {
  expect(
    linuxGateway('stack', (name) => (name === 'stack' ? 'fd00::1\n172.19.0.1' : '172.17.0.1')),
  ).toBe('172.19.0.1');
  expect(linuxGateway('stack', (name) => (name === 'stack' ? '' : '172.17.0.1'))).toBe(
    '172.17.0.1',
  );
  expect(() => linuxGateway('stack', () => '0.0.0.0')).toThrow(/gateway/);
  const ps = [
    'another-db 127.0.0.1:12345->5432/tcp',
    'ocmgr-test-44-678 127.0.0.1:12346->5432/tcp',
    'ocmgr-test-55-789 127.0.0.1:12345->5432/tcp',
  ].join('\n');
  expect(publishedPostgres(ps, '12345')).toBe('ocmgr-test-55-789');
  expect(() => publishedPostgres(ps, '1234')).toThrow(/Postgres/);
});

it('reads only host keys, with environment overrides, comments and quoted paths', () => {
  const source = join(dir, '.ocmgr/live-hosts/env');
  mkdirSync(join(dir, '.ocmgr/live-hosts'), { recursive: true });
  writeFileSync(
    source,
    `# local setup
export DATUM_HERMES_PYTHON="/my python/#3" # usable
DATUM_IRC_PLUGIN='/irc folder'
DATUM_OPENCLAW=/old
PATH=/never
`,
  );
  expect(liveHostEnv({ home: dir, env: { DATUM_OPENCLAW: '/new' } })).toEqual({
    source,
    missing: [],
    values: {
      DATUM_HERMES_PYTHON: '/my python/#3',
      DATUM_IRC_PLUGIN: '/irc folder',
      DATUM_OPENCLAW: '/new',
    },
  });
  const other = join(dir, 'alternate');
  writeFileSync(other, 'DATUM_OPENCLAW=/foo # comment\n');
  expect(liveHostEnv({ home: dir, env: { OCMGR_LIVE_HOSTS_ENV: other } })).toEqual({
    source: other,
    missing: ['DATUM_HERMES_PYTHON', 'DATUM_IRC_PLUGIN'],
    values: { DATUM_OPENCLAW: '/foo' },
  });
});

it('reports every missing dependency with its fix, without asking for a system Python', () => {
  const { values, missing } = liveHostEnv({
    home: dir,
    env: { DATUM_OPENCLAW: '/gone', DATUM_IRC_PLUGIN: '/irc' },
  });
  expect(missing).toEqual(['DATUM_HERMES_PYTHON']);
  const problems = checkLivePrereqs({
    values,
    exists: (p) => p === '/irc',
    run: () => ({ status: null }),
  });
  expect(problems).toEqual([
    expect.stringMatching(/DATUM_HERMES_PYTHON.*scripts\/live-host-prereqs.sh/),
    expect.stringMatching(/DATUM_OPENCLAW.*scripts\/live-host-prereqs.sh/),
    expect.stringContaining('start Docker'),
    expect.stringContaining('install OpenSSL'),
  ]);
});

it('pins the documented hosts and checks a missing installation without creating it', () => {
  const script = 'scripts/live-host-prereqs.sh';
  expect(spawnSync('bash', ['-n', script], { cwd: ROOT }).status).toBe(0);
  const source = read(script);
  for (const key of ['NODE_VERSION', 'OPENCLAW_VERSION', 'IRC_VERSION', 'HERMES_REV']) {
    const pin = new RegExp(`^${key}=(.+)$`, 'm').exec(source)?.[1];
    expect(pin).toBeTruthy();
    expect(read('plugins/README.md')).toContain(pin);
  }
  const path = join(dir, 'absent');
  const check = spawnSync(join(ROOT, script), ['--check'], {
    encoding: 'utf8',
    env: { ...process.env, OCMGR_LIVE_HOSTS_DIR: path },
  });
  expect(check.status).toBe(1);
  for (const part of ['node/bin/node', 'bin/openclaw', 'irc/package', 'hermes-venv/bin/python'])
    expect(check.stderr).toContain(part);
  expect(existsSync(path)).toBe(false);
});

// Run a copy of the driver with an isolated lock and no real external commands.
function driver(
  target: string,
  missing: boolean,
  cached = false,
  failProjects = false,
  liveFailures = 0,
) {
  for (const folder of ['bin', 'scripts', 'packages/db/test', 'apps/api/test'])
    mkdirSync(join(dir, folder), { recursive: true });
  for (const file of [
    'scripts/ci-local.mjs',
    'scripts/ci-lock.mjs',
    'scripts/ci-resume.mjs',
    'scripts/ci-live.mjs',
    'scripts/ci-shards.json',
    'apps/api/test/outpost-live-stack.ts',
  ])
    copyFileSync(join(ROOT, file), join(dir, file));
  writeFileSync(
    join(dir, 'scripts/ci-changed.mjs'),
    `export const selectChanged = () => ({
    projects:['fixture'], live:true, liveBecause:'plugins/hermes/__init__.py',mergeBase:'abcd',reason:'fixture'
  })`,
  );
  writeFileSync(
    join(dir, 'packages/db/test/cli-build.ts'),
    'export const beginCliBuild = () => () => {};',
  );
  const executable = (cmd: string, body: string) =>
    writeFileSync(join(dir, 'bin', cmd), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  executable('git', 'if [ "$1" = rev-parse ]; then echo abc123; fi');
  executable(
    'gh',
    `case "$1 $2" in
    'repo view') echo fixture/repo ;;
    'api -X') echo "$*" >> statuses ;;
    *) echo abc123 ;;
  esac`,
  );
  executable('nice', 'shift 2; exec "$@"');
  executable(
    'docker',
    `echo "$*" >> steps
    if [ "$1" = image ]; then exit ${cached ? 0 : 1}; fi`,
  );
  executable('openssl', 'exit 0');
  executable('shellcheck', 'exit 0');
  executable(
    'pnpm',
    `echo "$*" >> steps
    if [ "$1" = exec ]; then
      if [ "$OCMGR_HOST_REPORTING_LIVE" = 1 ]; then
        [ -z "$OCMGR_CI_PROGRESS" ] && [ "$OCMGR_REQUIRE_DOCKER" = 1 ] &&
        [ "$DATUM_OPENCLAW" = "$HOME/bin/git" ] && [ "$DATUM_HERMES_PYTHON" = "$HOME/bin/git" ] &&
        [ "$DATUM_IRC_PLUGIN" = "$HOME/bin" ] || exit 9
        n=0; [ -f live-runs ] && read -r n < live-runs; n=$((n + 1)); echo "$n" > live-runs
        [ "$n" -gt ${liveFailures} ] || exit 1
      else
        exit ${failProjects ? 1 : 0}
      fi
    fi`,
  );
  if (!missing)
    writeFileSync(
      join(dir, 'env'),
      `DATUM_OPENCLAW=${dir}/bin/git
DATUM_IRC_PLUGIN=${dir}/bin
DATUM_HERMES_PYTHON=${dir}/bin/git`,
    );
  const result = spawnSync(process.execPath, [join(dir, 'scripts/ci-local.mjs'), target], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      PATH: join(dir, 'bin'),
      HOME: dir,
      TMPDIR: dir,
      OCMGR_LIVE_HOSTS_ENV: join(dir, 'env'),
      OCMGR_CI_MACHINE: 'fixture',
      OCMGR_HOST_REPORTING_LIVE: '1',
    },
  });
  return {
    ...result,
    steps: readFileSync(join(dir, 'steps'), 'utf8').trim().split('\n'),
    statuses: readFileSync(join(dir, 'statuses'), 'utf8'),
  };
}

it.each(['targeted', 'live'])('posts preflight failure to %s before taking the lock', (target) => {
  mkdirSync(join(dir, 'ocmgr-ci-local.lock'));
  const r = driver(target, true);
  expect(r.status, r.stderr).toBe(2);
  expect(r.stderr).toContain('ci:local: the live suites need:');
  expect(r.statuses).toContain(
    `state=failure -f context=local / ${target} -f description=live prerequisites missing on fixture: DATUM_HERMES_PYTHON`,
  );
  expect(r.statuses).not.toContain('pending');
  expect(r.steps).toEqual(['info']);
});

it.each(['targeted', 'live'])(
  'runs the serial suites once under %s',
  { timeout: 30000 },
  (target) => {
    const r = driver(target, false, target === 'live');
    expect(r.status, r.stderr).toBe(0);
    const tag = outpostImage();
    expect(r.steps.slice(0, 3)).toEqual(['info', 'install --frozen-lockfile', 'build']);
    expect(r.steps.slice(r.steps.indexOf(`image inspect ${tag}`))).toEqual([
      `image inspect ${tag}`,
      ...(target === 'live' ? [] : [`build -t ${tag} -f deploy/events/Dockerfile.outpost .`]),
      '--filter @ocmgr/web exec playwright install chromium --only-shell',
      expect.stringMatching(/^--filter @ocmgr\/web exec node -e .*chromium\.launch\(\)/),
      `exec vitest run --maxWorkers 1 --no-file-parallelism --reporter=verbose ${LIVE_TESTS.join(' ')}`,
    ]);
    expect(r.statuses.trim().split('\n')).toHaveLength(2);
    expect(r.statuses).toContain(`state=success -f context=local / ${target}`);
    expect(r.statuses).toContain('live suites ran');
    if (target === 'targeted') {
      expect(r.stdout).toContain('live host-reporting suites (plugins/hermes/__init__.py changed)');
      expect(r.steps.join('\n')).toMatch(/--project fixture.*\nimage inspect/);
    }
  },
);

it.each([
  [1, 0, 'live passed on rerun (flaky)'],
  [2, 1, 'state=failure'],
])(
  'reruns the live suites once after %i failure(s)',
  { timeout: 30000 },
  (failures, exit, text) => {
    const r = driver('live', false, true, false, failures);
    expect(r.status, r.stderr).toBe(exit);
    expect(r.steps.filter((step) => step.startsWith('exec vitest'))).toHaveLength(2);
    expect(r.statuses).toContain(text);
  },
);

it('stops before live when selected projects fail', { timeout: 30000 }, () => {
  const r = driver('targeted', false, false, true);
  expect(r.status).toBe(1);
  expect(r.statuses).toContain('state=failure -f context=local / targeted');
  expect(r.steps.join('\n')).not.toContain('image inspect');
});
