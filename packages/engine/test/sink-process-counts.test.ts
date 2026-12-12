import { spawn } from 'node:child_process';
import { once } from 'node:events';
import type { Readable } from 'node:stream';
import { expect, it } from 'vitest';
import { measuredPieceSpawn } from '../../../scripts/sink-throughput/process-counts.js';

it('counts child CPU and starts while preserving the real runner result pipe', async () => {
  const counts = { measuring: true, starts: 0, cpu: [] as number[] };
  const measured = measuredPieceSpawn(spawn, counts);
  const child = measured(
    process.execPath,
    [
      '-e',
      `
    const fs = require('node:fs');
    const start = process.cpuUsage();
    while (process.cpuUsage(start).user < 20_000) {}
    fs.writeSync(3, 'result-frame');
  `,
      '--',
      '--piece',
    ],
    { stdio: ['pipe', 'pipe', 'pipe', 'pipe'] },
  );
  let result = '';
  (child.stdio[3] as Readable).on('data', (chunk) => {
    result += String(chunk);
  });
  await once(child, 'close');
  expect(result).toBe('result-frame');
  expect(counts.starts).toBe(1);
  expect(counts.cpu).toHaveLength(1);
  expect(counts.cpu[0]).toBeGreaterThan(0);
});

it('excludes setup and refuses to report a failed child as a valid CPU sample', async () => {
  const counts = { measuring: false, starts: 0, cpu: [] as number[] };
  const measured = measuredPieceSpawn(spawn, counts);
  await once(measured(process.execPath, ['-e', 'process.exit(0)', '--', '--piece'], {}), 'close');
  expect(counts.starts).toBe(0);
  counts.measuring = true;
  await once(measured(process.execPath, ['-e', 'process.exit(1)', '--', '--piece'], {}), 'close');
  expect(counts.starts).toBe(1);
  expect(counts.cpu).toHaveLength(1);
  expect(counts.cpu[0]).toBeNaN();
});
