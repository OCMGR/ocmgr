/** Live host reporting is independent of the ordinary project selection. */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const LIVE_TESTS = [
  'apps/api/test/host-reporting-live.test.ts',
  'apps/api/test/attention-live.test.ts',
];

// A trailing slash selects a directory. Everything else is an exact path.
export const LIVE_TRIGGERS = [
  'plugins/',
  ...LIVE_TESTS,
  'apps/api/test/host-reporting/',
  'apps/api/test/outpost-live-stack.ts',
  'apps/web/scripts/outbox-live.ts',
  'apps/web/scripts/attention-live.ts',
  // Workflow reports and attention notifications, from HTTP and MCP to the worker.
  'packages/engine/src/workflow.ts',
  'packages/engine/src/attention.ts',
  'packages/engine/src/attention-job.ts',
  'packages/mcp/src/tools/agent-operations.ts',
  'packages/mcp/src/tools/events.ts',
  'packages/mcp/src/tools/index.ts',
  'packages/mcp/src/tool-privacy.ts',
  'apps/api/src/mcp.ts',
  'apps/api/src/v1/bindings/agent-operations.ts',
  'apps/api/src/v1/bindings/events.ts',
  'apps/api/src/v1/router.ts',
  // jobs.ts owns events.mcp_publish, events.mcp_sweep and events.mcp_reconcile.
  'packages/events/src/jobs.ts',
  'packages/events/src/publish.ts',
  'packages/events/src/mcp-callback.ts',
  'packages/events/src/mcp-catalogue.ts',
  'packages/events/src/mcp-delivery.ts',
  'packages/events/src/mcp-once.ts',
  'packages/events/src/mcp-replay.ts',
  'packages/events/src/mcp-sent.ts',
  'packages/events/src/mcp-settlement.ts',
  'packages/events/src/mcp-subscriptions.ts',
  'packages/events/src/mcp-tenant.ts',
  'packages/events/src/outbox.ts',
  'packages/events/src/outbox-publish.ts',
  'packages/events/src/outbox-sync.ts',
  'packages/events/src/outpost.ts',
  'packages/events/src/workflow-dispatch.ts',
  // Screens driven by the two Chromium fixtures.
  'apps/web/src/screens/Outbox.tsx',
  'apps/web/src/screens/OutboxHistory.tsx',
  'apps/web/src/screens/outbox.css',
  'apps/web/src/screens/Automations.tsx',
  'apps/web/src/screens/automations.css',
  'apps/web/src/screens/Home.tsx',
  'apps/web/src/screens/Attention.tsx',
  'apps/web/src/screens/attention.css',
  'apps/web/src/screens/NotificationSettings.tsx',
  'scripts/agent-reporting.mjs',
  'scripts/agent-reporting.test.mjs',
  'scripts/openclaw-reporting.test.mjs',
  'scripts/hermes-reporting-test.py',
  'scripts/live-host-prereqs.sh',
  'scripts/ci-live.mjs',
];

export function touchesLive(changedPaths) {
  return (
    changedPaths.find((path) =>
      LIVE_TRIGGERS.some((trigger) =>
        trigger.endsWith('/') ? path.startsWith(trigger) : path === trigger,
      ),
    ) ?? null
  );
}

const keys = ['DATUM_HERMES_PYTHON', 'DATUM_OPENCLAW', 'DATUM_IRC_PLUGIN'];

// Parse data only. Never execute a workstation's shell file in the CI driver.
export function liveHostEnv({ env = process.env, home = homedir() } = {}) {
  const source = env.OCMGR_LIVE_HOSTS_ENV || join(home, '.ocmgr/live-hosts/env');
  const values = {};
  if (existsSync(source)) {
    for (const line of readFileSync(source, 'utf8').split(/\r?\n/)) {
      const match =
        /^\s*(?:export\s+)?(\w+)\s*=\s*(?:'([^']*)'|"([^"]*)"|([^#'"]*?))\s*(?:#.*)?$/.exec(line);
      if (match && keys.includes(match[1])) values[match[1]] = match[2] ?? match[3] ?? match[4];
    }
  }
  for (const key of keys) if (env[key] !== undefined) values[key] = env[key];
  return { values, source, missing: keys.filter((key) => !values[key]) };
}

export function checkLivePrereqs({ values, exists = existsSync, run = spawnSync }) {
  const problems = [];
  for (const key of keys) {
    if (!values[key] || !exists(values[key]))
      problems.push(
        `${key} is missing or its path does not exist: run scripts/live-host-prereqs.sh (it writes ~/.ocmgr/live-hosts/env)`,
      );
  }
  if (run('docker', ['info'], { stdio: 'ignore' }).status !== 0)
    problems.push('Docker is not running: start Docker Desktop or Docker Engine');
  if (run('openssl', ['version'], { stdio: 'ignore' }).status !== 0)
    problems.push('openssl is missing: install OpenSSL and put it on PATH');
  return problems;
}

// Read the fixture's pin without loading its TypeScript dependencies before install.
export function outpostImage() {
  const source = readFileSync(
    new URL('../apps/api/test/outpost-live-stack.ts', import.meta.url),
    'utf8',
  );
  const tag = /export const NEW_OUTPOST\s*=\s*['"]([^'"]+)['"]/.exec(source)?.[1];
  if (!tag) throw new Error('Cannot find NEW_OUTPOST in outpost-live-stack.ts');
  return tag;
}
