import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { ROOT } from './workspace.js';

it('keeps the committed OpenAPI document and client types equal to the runtime contract', () => {
  expect(() =>
    execFileSync('pnpm', ['--filter', '@ocmgr/web', 'gen:api', '--check'], {
      cwd: ROOT,
      stdio: 'pipe',
      timeout: 60_000,
    }),
  ).not.toThrow();
}, 60_000);
