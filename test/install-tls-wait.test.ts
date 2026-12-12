/**
 * `install.sh --domain` waits for its own HTTPS URL before it runs doctor.
 *
 * Doctor's public_url, trusted_proxy and agent_auth checks all ask
 * `https://<domain>` from outside. On a first install Caddy starts only once
 * the app is healthy and is still obtaining its certificate when the local
 * `/healthz` loop finishes. Running doctor immediately could fail all three
 * checks and report `ok: false` before the certificate is ready.
 * The wait is extracted from the script and run against a stub `curl`,
 * as `install-env.test.ts` does for `env_set`.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { read } from './workspace.js';

const SCRIPT = 'deploy/droplet/install.sh';
const START = 'if [ -n "$DOMAIN" ]; then\n  log "waiting for https://$DOMAIN/healthz';

/** The wait block, from its `if` to the `fi` in column 1 that closes it. */
const waitBlock = (source: string): string => {
  const start = source.indexOf(START);
  expect(start, `${SCRIPT} has no HTTPS wait`).toBeGreaterThan(-1);
  const end = source.indexOf('\nfi\n', start);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end + 4);
};

/** Run the block with a `curl` that fails `failures` times, then answers. */
const run = (failures: number) => {
  const dir = mkdtempSync(join(tmpdir(), 'ocmgr-tls-wait-'));
  try {
    const count = join(dir, 'count');
    writeFileSync(count, '0');
    writeFileSync(
      join(dir, 'curl'),
      `#!/bin/sh\nn=$(cat "${count}"); n=$((n + 1)); echo "$n" > "${count}"\necho "$*" >> "${dir}/args"\n[ "$n" -gt ${failures} ]\n`,
      { mode: 0o755 },
    );
    writeFileSync(join(dir, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const script = [
      'set -euo pipefail',
      'DOMAIN=ocmgr.example.com',
      'STEPS_DONE=()',
      `step() { STEPS_DONE+=("$1"); }`,
      `log() { printf '%s\\n' "$*" >&2; }`,
      `warn() { printf 'WARN %s\\n' "$*" >&2; }`,
      'COMPOSE=(true)',
      waitBlock(read(SCRIPT)),
      `printf '%s\\n' "\${STEPS_DONE[@]-}"`,
    ].join('\n');
    const result = spawnSync('bash', ['-c', script], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
    });
    return {
      ...result,
      calls: Number(readFileSync(count, 'utf8').trim()),
      args: readFileSync(join(dir, 'args'), 'utf8'),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

describe('install.sh --domain', () => {
  it('waits for the HTTPS URL after the stack is up and before doctor runs', () => {
    const source = read(SCRIPT);
    const up = source.indexOf('step "compose:up"');
    const wait = source.indexOf(START);
    const doctor = source.indexOf('exec -T app ocmgr doctor --json');
    expect(up).toBeGreaterThan(-1);
    expect(wait).toBeGreaterThan(up);
    expect(doctor).toBeGreaterThan(wait);
  });

  it('asks the domain over HTTPS until it answers', () => {
    const r = run(3);
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls).toBe(4);
    expect(r.args).toContain('https://ocmgr.example.com/healthz');
    expect(r.stdout).toContain('tls:ready');
  });

  it('gives up after a bounded wait and lets doctor report it', () => {
    const r = run(1000);
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls).toBe(60);
    expect(r.stdout).not.toContain('tls:ready');
    expect(r.stderr).toContain('WARN');
  }, 30_000);
});
