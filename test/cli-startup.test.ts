import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { guardFlyServiceCommand } from '../packages/cli/src/fly-service-guard.js';
import { CLI_BIN } from '../packages/db/test/cli-build.js';

const ROOT = join(import.meta.dirname, '..');
const HOOKS = join(import.meta.dirname, 'helpers');
/**
 * Workspace packages are logged by their real path, never by the specifier:
 * pnpm links `@ocmgr/api` into `packages/cli/node_modules` and Node resolves
 * that symlink, so `@ocmgr/api` arrives as `/apps/api/…` and `@ocmgr/auth` as
 * `/packages/auth/…`. A `/node_modules/@ocmgr/…` entry here would be a guard
 * that can never match. Only third-party packages are named under
 * `node_modules`. The read-action case below asserts one module the log does
 * contain, so the negative assertions cannot pass on an empty log.
 */
const TELEMETRY_SDK_MODULES = [
  '/packages/telemetry/dist/sdk.js',
  '/packages/telemetry/dist/runtime.js',
  '/packages/telemetry/dist/traces.js',
  '/node_modules/@opentelemetry/sdk-trace-base/',
  '/node_modules/@opentelemetry/sdk-trace/',
  '/node_modules/@opentelemetry/context-async-hooks/',
  '/node_modules/@opentelemetry/exporter-trace-otlp-proto/',
  '/node_modules/@opentelemetry/sdk-metrics/',
  '/node_modules/@opentelemetry/exporter-prometheus/',
  '/node_modules/@opentelemetry/exporter-metrics-otlp-proto/',
  '/node_modules/@opentelemetry/resources/',
];
const SERVER_MODULES = [
  ...TELEMETRY_SDK_MODULES,
  '/apps/api/',
  '/packages/auth/',
  '/node_modules/better-auth/',
  '/node_modules/@polar-sh/sdk/',
];
const HELP_MODULES = [
  ...SERVER_MODULES,
  '/node_modules/@modelcontextprotocol/sdk/',
  '/node_modules/@hookdeck/outpost-sdk/',
  '/packages/engine/',
  '/packages/db/',
  '/packages/mcp/',
  '/packages/events/',
  '/packages/pieces/host/',
];

function observed(args: string[], overrides: NodeJS.ProcessEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ocmgr-cli-loads-'));
  try {
    const log = join(dir, 'modules.txt');
    const env = { ...process.env };
    delete env.DATABASE_URL;
    delete env.OCMGR_WORKSPACE;
    delete env.FLY_PROCESS_GROUP;
    const child = spawnSync(process.execPath, [CLI_BIN, ...args], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 15_000,
      env: {
        ...env,
        ...overrides,
        OCMGR_TEST_MODULE_LOG: log,
        NODE_OPTIONS: `--require "${join(HOOKS, 'cli-load-hook.cjs')}" --import "${join(HOOKS, 'cli-load-hook.mjs')}"`,
      },
    });
    expect(child.error).toBeUndefined();
    const modules = readFileSync(log, 'utf8');
    // Prove both hooks were active, including Commander's CommonJS implementation.
    expect(modules).toContain('/cli/dist/bin.js');
    expect(modules).toContain('/commander/lib/command.js');
    return { modules, status: child.status, stdout: child.stdout, stderr: child.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('compiled CLI entry graph', () => {
  it.each(
    ['web', 'worker', 'pieces'].flatMap((group) =>
      [
        ['ingest', 'test', '--json'],
        ['doctor', '--json'],
        ['jobs', 'status', '--json'],
        ['backup', '--json'],
      ].map((args) => ({ group, args })),
    ),
  )(
    'refuses operational commands on Fly $group before loading implementations: $args',
    ({ group, args }) => {
      const result = observed(args, { FLY_PROCESS_GROUP: group });
      expect(result.status).toBe(2);
      expect(JSON.parse(result.stderr).error).toMatchObject({
        code: 'CONFIG',
        hint: expect.stringContaining('temporary Fly console'),
      });
      expect(result.stdout).toBe('');
      for (const module of HELP_MODULES) expect(result.modules).not.toContain(module);
      expect(result.modules).not.toContain('/cli/dist/commands/');
    },
    30_000,
  );

  it.each([
    ['ingest', '--json'],
    ['ingest', 'test', '--unknown', '--json'],
  ])(
    'keeps malformed Fly web invocations lightweight: %j',
    (...args) => {
      const result = observed(args, { FLY_PROCESS_GROUP: 'web' });
      expect(result.status).toBe(2);
      expect(JSON.parse(result.stderr).error.code).toBe('USAGE');
      for (const module of HELP_MODULES) expect(result.modules).not.toContain(module);
      expect(result.modules).not.toContain('/cli/dist/commands/');
    },
    30_000,
  );

  it.each(['web', 'worker', 'pieces'])(
    'keeps help and version available on Fly %s',
    (group) => {
      for (const args of [['ingest', '--help'], ['--version']]) {
        const result = observed(args, { FLY_PROCESS_GROUP: group });
        expect(result.status).toBe(0);
        for (const module of HELP_MODULES) expect(result.modules).not.toContain(module);
      }
    },
    30_000,
  );

  it.each([
    ['web', 'serve'],
    ['worker', 'worker'],
    ['pieces', 'worker'],
    ['fly_app_release_command', 'migrate'],
    ['fly_app_console', 'doctor'],
    [undefined, 'ingest'],
  ])('permits normal startup and isolated operation in %s: %s', (group, command) => {
    expect(() =>
      guardFlyServiceCommand(command as string, { FLY_PROCESS_GROUP: group }),
    ).not.toThrow();
  });

  it.each([
    { group: 'web', args: ['serve', '--json'] },
    { group: 'worker', args: ['worker', '--queues', 'core', '--json'] },
    { group: 'pieces', args: ['worker', '--queues', 'pieces', '--json'] },
  ])(
    'lets compiled normal startup reach configuration checks on $group',
    ({ group, args }) => {
      // DATABASE_URL is removed by observed(): no listener or worker can start.
      // Reaching its configuration error proves the parsed command
      // passed the real preAction hook, rather than only a direct helper call.
      const result = observed(args, { FLY_PROCESS_GROUP: group });
      expect(result.status).toBe(2);
      expect(JSON.parse(result.stderr).error.message).toBe('DATABASE_URL is not set');
      expect(result.modules).toContain('/cli/dist/commands/serve.js');
    },
    30_000,
  );

  it.each([
    ['web', 'worker'],
    ['worker', 'serve'],
    ['pieces', 'serve'],
  ])('does not allow a different service to start in %s: %s', (group, command) => {
    expect(() => guardFlyServiceCommand(command, { FLY_PROCESS_GROUP: group })).toThrow(
      /share memory/,
    );
  });

  it.each([['--help'], ['members', 'search', '--help']])(
    'help does not load command implementations: %j',
    (...args) => {
      const result = observed(args);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('Usage:');
      for (const module of HELP_MODULES) {
        expect(result.modules, `help loaded ${module}`).not.toContain(module);
      }
      expect(result.modules).not.toContain('/cli/dist/commands/');
    },
    30_000,
  );

  it('a read action does not load the HTTP server or auth', () => {
    const result = observed(['members', 'search', '--json'], {
      OCMGR_METRICS_PORT: '9464',
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318',
    });
    // The handler requires a workspace.
    expect(result.status).toBe(2);
    expect(result.modules).toContain('/cli/dist/commands/members.js');
    // The control: a workspace package the action really does load, in the
    // path shape the guards below are written against.
    expect(result.modules).toContain('/packages/engine/');
    for (const module of SERVER_MODULES) {
      expect(result.modules, `read action loaded ${module}`).not.toContain(module);
    }
  }, 30_000);

  it('help stays below the 600 ms startup ceiling (median of five)', () => {
    // The ceiling allows for test-worker contention; it is not a microbenchmark
    // target. Detailed timings live in docs/cli-testing.md.
    const times = Array.from({ length: 5 }, () => {
      const start = performance.now();
      const child = spawnSync(process.execPath, [CLI_BIN, '--help'], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 10_000,
        env: { ...process.env, NODE_OPTIONS: '', NODE_COMPILE_CACHE: '' },
      });
      const elapsed = performance.now() - start;
      expect(child.error).toBeUndefined();
      expect(child.status).toBe(0);
      expect(child.stdout).toContain('Usage: ocmgr');
      return elapsed;
    }).sort((a, b) => a - b);
    expect(times[2], `startup samples (ms): ${times.join(', ')}`).toBeLessThan(600);
  }, 60_000);
});

describe('Fly runbooks', () => {
  it('never run the CLI over ssh, where the service guard refuses it', () => {
    const runsCli = /\bssh console\b[^\n]*(?:\\\n[^\n]*)*?\bocmgr [a-z]/;
    expect(runsCli.test("fly ssh console --app x \\\n  --command 'ocmgr doctor --json'")).toBe(
      true,
    );
    const walk = (dir: string, keep: (name: string) => boolean): string[] =>
      readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
        const path = join(dir, entry.name);
        if (entry.isDirectory())
          return ['node_modules', 'dist', '.astro'].includes(entry.name) ? [] : walk(path, keep);
        return entry.isFile() && keep(entry.name) ? [path] : [];
      });
    const prose = (name: string) => name.endsWith('.md') || name.endsWith('.mdx');
    const runbooks = [
      ...walk('docs', prose),
      ...walk('packages/mcp/resources', prose),
      ...walk('test/fixtures/site', prose),
      ...walk('deploy/claude-plugin/skills', () => true),
    ];
    // Nested runbooks must be included for the guard to cover operational guidance.
    expect(runbooks).toEqual(
      expect.arrayContaining([
        join('test', 'fixtures', 'site', 'hosting.md'),
        join('deploy', 'claude-plugin', 'skills', 'operate', 'SKILL.md'),
      ]),
    );
    const offenders = runbooks.filter((file) =>
      runsCli.test(readFileSync(join(ROOT, file), 'utf8')),
    );
    expect(offenders).toEqual([]);
  });
});
