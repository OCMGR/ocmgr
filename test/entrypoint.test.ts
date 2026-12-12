import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { ROOT } from './workspace.js';

function runEntrypoint(
  args: string[],
  options: { exit?: number; migrateExit?: number; attempts?: string; publicUrl?: string } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'ocmgr-entrypoint-'));
  try {
    const calls = join(dir, 'calls');
    writeFileSync(calls, '');
    writeFileSync(
      join(dir, 'ocmgr'),
      `#!/bin/sh
printf '%s\\0' "$@" >> "$ENTRYPOINT_CALLS"
printf '\\0' >> "$ENTRYPOINT_CALLS"
if [ "\${1:-}" = migrate ]; then exit "$ENTRYPOINT_MIGRATE_EXIT"; fi
exit "$ENTRYPOINT_COMMAND_EXIT"
`,
      { mode: 0o700 },
    );
    const result = spawnSync('/bin/sh', [join(ROOT, 'deploy/entrypoint.sh'), ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${dir}:/usr/bin:/bin`,
        ENTRYPOINT_CALLS: calls,
        ENTRYPOINT_COMMAND_EXIT: String(options.exit ?? 0),
        ENTRYPOINT_MIGRATE_EXIT: String(options.migrateExit ?? 0),
        OCMGR_MIGRATE_ATTEMPTS: options.attempts ?? '1',
        OCMGR_PUBLIC_URL: options.publicUrl ?? '',
      },
    });
    return {
      ...result,
      calls: readFileSync(calls, 'utf8')
        .split('\0\0')
        .filter(Boolean)
        .map((call) => call.split('\0')),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

it.each([
  ['--credentials', '{"token":"synthetic credential sentinel"}'],
  ['--secret', 'token=synthetic-secret-sentinel'],
])('forwards %s arguments and exit status without logging credential values', (flag, value) => {
  const args = ['connection', 'create', '--kind', 'slack', flag, value];
  const result = runEntrypoint(args, { exit: 23 });
  expect(result.status).toBe(23);
  expect(result.calls).toEqual([['migrate', '--json'], args]);
  expect(result.stdout).toBe('');
  expect(result.stderr).not.toContain(value);
  expect(result.stderr).toContain('entrypoint: starting ocmgr');
});

it('migrates before serving and adds the configured public URL', () => {
  const result = runEntrypoint(['serve', '--port', '3000'], {
    publicUrl: 'https://community.example',
  });
  expect(result.status).toBe(0);
  expect(result.calls).toEqual([
    ['migrate', '--json'],
    ['serve', '--port', '3000', '--public-url', 'https://community.example'],
  ]);
});

it.each([['--public-url', 'https://explicit.example'], ['--public-url=https://explicit.example']])(
  'preserves an explicit public URL passed as %s',
  (...urlArgs) => {
    const args = ['serve', '--port', '3000', ...urlArgs];
    const result = runEntrypoint(args, { publicUrl: 'https://environment.example' });
    expect(result.status).toBe(0);
    expect(result.calls).toEqual([['migrate', '--json'], args]);
  },
);

it('does not start the command when migration fails', () => {
  const result = runEntrypoint(['serve'], { migrateExit: 1 });
  expect(result.status).toBe(1);
  expect(result.calls).toEqual([['migrate', '--json']]);
  expect(result.stderr).not.toContain('starting ocmgr');
});

it.each(['three', '-1'])('refuses an invalid migration attempt limit %s', (attempts) => {
  const result = runEntrypoint(['serve'], { attempts });
  expect(result.status).toBe(1);
  expect(result.calls).toEqual([]);
  expect(result.stderr).toContain('OCMGR_MIGRATE_ATTEMPTS must be a nonnegative integer');
});

it('still makes one migration attempt with retries disabled', () => {
  const result = runEntrypoint(['serve'], { attempts: '0', migrateExit: 1 });
  expect(result.status).toBe(1);
  expect(result.calls).toEqual([['migrate', '--json']]);
});
