/**
 * Run one test shard from scripts/ci-shards.json: `node scripts/ci-shards.mjs unit`.
 *
 * CI runs locally through `pnpm ci:local` (scripts/ci-local.mjs), without
 * GitHub Actions (ADR 0055). The suites' timeouts assume two workers.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { constants } from 'node:os';

const shards = JSON.parse(readFileSync(new URL('./ci-shards.json', import.meta.url), 'utf8'));
const shard = process.argv[2];
if (!Object.hasOwn(shards, shard)) throw new Error(`Unknown CI shard: ${shard}`);
const args = [
  'exec',
  'vitest',
  'run',
  '--maxWorkers',
  '2',
  ...shards[shard].flatMap((name) => ['--project', name]),
];
console.log(`pnpm ${args.map((arg) => JSON.stringify(arg)).join(' ')}`);
const start = performance.now();
const result = spawnSync('pnpm', args, { stdio: 'inherit' });
console.log(`CI shard ${shard}: ${((performance.now() - start) / 1000).toFixed(1)} seconds`);
if (result.error) throw result.error;
// Preserve interruption through this synchronous wrapper so callers can
// distinguish cancellation from test failure.
process.exitCode = result.status ?? (result.signal ? 128 + constants.signals[result.signal] : 1);
