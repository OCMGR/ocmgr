#!/usr/bin/env node
// Generate candidates only. Commit after dependency, licence and sample review.
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const root = join(dirname(fileURLToPath(import.meta.url)), '../packages/connectors/catalogue');
const pins = new Map();
for (const folder of ['pieces', 'sinks']) {
  for (const file of await readdir(join(root, folder))) {
    if (!file.endsWith('.yaml')) continue;
    const mapping = parse(await readFile(join(root, folder, file), 'utf8'));
    const header = mapping.piece ?? mapping.sink;
    if (!header?.integrity) continue;
    const name = header.name ?? header.piece;
    const pin = {
      name,
      version: header.version,
      integrity: header.integrity,
      lockfile: header.lockfile,
    };
    if (pins.has(name) && JSON.stringify(pins.get(name)) !== JSON.stringify(pin))
      throw new Error(`Conflicting catalogue pins: ${name}`);
    pins.set(name, pin);
  }
}
const requested = process.argv[2] ?? 'all';
const selected = [...pins.values()].filter(
  (pin) =>
    requested === 'all' ||
    pin.name === requested ||
    pin.name === `@activepieces/piece-${requested}`,
);
if (!selected.length) throw new Error('Name a reviewed piece package, its suffix, or all');
for (const pin of selected) {
  if (!/^(pieces|sinks)\/[a-z0-9-]+\.lock\.json$/.test(pin.lockfile ?? ''))
    throw new Error(`Missing catalogue lockfile path: ${pin.name}`);
  const temp = await mkdtemp(join(tmpdir(), 'ocmgr-piece-lock-'));
  try {
    await writeFile(
      join(temp, 'package.json'),
      JSON.stringify({
        private: true,
        name: 'ocmgr-piece-install',
        version: '1.0.0',
        dependencies: { [pin.name]: pin.version },
      }),
    );
    await writeFile(join(temp, 'global.npmrc'), '');
    const result = spawnSync(
      'npm',
      [
        'install',
        '--package-lock-only',
        '--ignore-scripts',
        '--omit=dev',
        '--no-audit',
        '--no-fund',
        '--userconfig=/dev/null',
        `--globalconfig=${join(temp, 'global.npmrc')}`,
        '--registry=https://registry.npmjs.org',
        '--fetch-retries=0',
        '--fetch-timeout=10000',
      ],
      {
        cwd: temp,
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: temp },
        stdio: 'inherit',
        timeout: 300000,
      },
    );
    if (result.status !== 0) throw new Error(`Lock generation failed: ${pin.name}`);
    const text = await readFile(join(temp, 'package-lock.json'), 'utf8');
    const lock = JSON.parse(text);
    const entry = lock.packages?.[`node_modules/${pin.name}`];
    if (entry?.version !== pin.version || entry?.integrity !== pin.integrity)
      throw new Error(`Registry differs from reviewed catalogue pin: ${pin.name}`);
    await writeFile(join(root, pin.lockfile), text);
    process.stdout.write(`Review and commit ${pin.lockfile}\n`);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
