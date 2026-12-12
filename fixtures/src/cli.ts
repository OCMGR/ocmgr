/**
 * CLI for the fixture generator and harness:
 *
 *   pnpm --filter @ocmgr/fixtures generate --humans 20000 --seed 7 --noise medium --out fixtures/out/
 *   pnpm --filter @ocmgr/fixtures harness  --humans 20000 --seed 7 --noise medium [--json]
 */

import { closeSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { type Fixture, generate, type Noise } from './generate.js';
import { formatReport, runHarness } from './harness.js';

interface Args {
  command: string;
  humans: number;
  seed: string;
  noise: Noise | 'all';
  out: string;
  json: boolean;
}

function usage(): never {
  process.stderr.write(
    [
      'usage:',
      '  fixtures generate --humans N --seed S --noise low|medium|high --out DIR',
      '  fixtures harness  --humans N --seed S --noise low|medium|high|all [--json]',
      '',
    ].join('\n'),
  );
  process.exit(2);
}

function parseArgs(argv: readonly string[]): Args {
  const args: Args = {
    command: '',
    humans: 20000,
    seed: '7',
    noise: 'medium',
    out: 'fixtures/out',
    json: false,
  };
  const [command, ...rest] = argv;
  if (command === undefined) usage();
  args.command = command;
  for (let i = 0; i < rest.length; i += 1) {
    const flag = rest[i] as string;
    const next = (): string => {
      const v = rest[i + 1];
      if (v === undefined) usage();
      i += 1;
      return v;
    };
    switch (flag) {
      case '--humans':
        args.humans = Number.parseInt(next(), 10);
        break;
      case '--seed':
        args.seed = next();
        break;
      case '--noise': {
        const v = next();
        if (v !== 'low' && v !== 'medium' && v !== 'high' && v !== 'all') usage();
        args.noise = v;
        break;
      }
      case '--out':
        args.out = next();
        break;
      case '--json':
        args.json = true;
        break;
      default:
        usage();
    }
  }
  if (!Number.isInteger(args.humans) || args.humans <= 0) usage();
  return args;
}

function writeJsonl(path: string, rows: Iterable<unknown>): number {
  const fd = openSync(path, 'w');
  let n = 0;
  let buffer: string[] = [];
  const flush = (): void => {
    if (buffer.length === 0) return;
    writeSync(fd, `${buffer.join('\n')}\n`);
    buffer = [];
  };
  try {
    for (const row of rows) {
      buffer.push(JSON.stringify(row));
      n += 1;
      if (buffer.length >= 5000) flush();
    }
    flush();
  } finally {
    closeSync(fd);
  }
  return n;
}

function writeFixture(fixture: Fixture, dir: string): Record<string, number> {
  mkdirSync(dir, { recursive: true });
  const truthRows = function* (): Generator<{ identityId: string; humanId: string }> {
    for (const [identityId, humanId] of fixture.truth) yield { identityId, humanId };
  };
  return {
    identities: writeJsonl(join(dir, 'identities.jsonl'), fixture.identities),
    activity: writeJsonl(join(dir, 'activity.jsonl'), fixture.activity),
    csv: writeJsonl(join(dir, 'csv.jsonl'), fixture.csvRows),
    truth: writeJsonl(join(dir, 'truth.jsonl'), truthRows()),
  };
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const noises: Noise[] = args.noise === 'all' ? ['low', 'medium', 'high'] : [args.noise];

  if (args.command === 'generate') {
    if (noises.length !== 1) usage();
    const noise = noises[0] as Noise;
    const started = performance.now();
    const fixture = generate({ humans: args.humans, seed: args.seed, noise });
    const dir = resolve(args.out);
    const written = writeFixture(fixture, dir);
    const ms = Math.round(performance.now() - started);
    const summary = { out: dir, noise, seed: args.seed, ...fixture.stats, written, ms };
    process.stdout.write(
      args.json ? `${JSON.stringify(summary)}\n` : `${JSON.stringify(summary, null, 2)}\n`,
    );
    return;
  }

  if (args.command === 'harness') {
    const reports = noises.map((noise) => {
      const fixture = generate({ humans: args.humans, seed: args.seed, noise });
      return runHarness(fixture);
    });
    if (args.json) {
      process.stdout.write(`${JSON.stringify(reports)}\n`);
    } else {
      process.stdout.write(`${reports.map(formatReport).join('\n\n')}\n`);
    }
    return;
  }

  usage();
}

main();
