import { spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { read } from './workspace.js';

it.each([
  ['{"ok":true}', 0, true],
  ['{"ok":true}', 1, false],
  ['{"ok":false}', 0, false],
  ['{"ok":', 0, false],
  ['', 0, false],
] as const)('checks the doctor report and exit status (%j, %i)', (body, code, ok) => {
  const source = read('deploy/droplet/install.sh');
  const start = source.indexOf('DOCTOR_FILE="$(mktemp');
  const end = source.indexOf('# 7. What to do next', start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const script = `
    set -euo pipefail
    compose() { printf '%s' "$REPORT"; return "$RESULT"; }
    warn() { :; }
    COMPOSE=(compose)
    ${source.slice(start, end)}
    printf '%s' "$DOCTOR_OK"
  `;
  const result = spawnSync('bash', ['-c', script], {
    env: { ...process.env, REPORT: body, RESULT: String(code) },
    encoding: 'utf8',
  });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe(ok ? '1' : '0');
});
