import { spawnSync } from 'node:child_process';
import { it } from 'vitest';
import { ROOT } from './workspace.js';

it.each([181, 205])(
  'round-trips generated inputs with seed %i',
  (seed) => {
    const args = ['--import', 'tsx', 'scripts/fuzz-inputs.mjs', String(seed), '200'];
    const result = spawnSync(process.execPath, args, {
      cwd: ROOT,
      encoding: 'utf8',
    });
    if (result.status !== 0)
      throw new Error(
        `Reproduce with node ${args.join(' ')}\n${result.stdout}\n${result.stderr || result.error?.message || ''}`,
      );
  },
  30_000,
);
