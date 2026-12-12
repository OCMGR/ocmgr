import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';

it('imports the events contract without loading the optional delivery SDK', () => {
  const dir = mkdtempSync(join(tmpdir(), 'delivery-import-'));
  const loader = join(dir, 'deny-sdk.mjs');
  writeFileSync(
    loader,
    `export async function resolve(specifier, context, next) {
    if (specifier.startsWith('@hookdeck/outpost-sdk')) throw new Error('Optional SDK was eagerly loaded');
    return next(specifier, context);
  }`,
  );
  try {
    const module = new URL('../dist/index.js', import.meta.url).href;
    const result = spawnSync(
      process.execPath,
      [
        '--experimental-loader',
        pathToFileURL(loader).href,
        '--input-type=module',
        '-e',
        `const events = await import(${JSON.stringify(module)}); if (events.outpostConfig({}) !== null) throw new Error('Expected no client'); const { createRequire } = await import('node:module'); if (Object.keys(createRequire(import.meta.url).cache).some((path) => path.includes('@hookdeck/outpost-sdk'))) throw new Error('SDK was eagerly required');`,
      ],
      { encoding: 'utf8', timeout: 10000 },
    );
    expect(result.status, result.stderr).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
