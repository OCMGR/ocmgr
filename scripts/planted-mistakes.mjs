#!/usr/bin/env node
/**
 * Would a test notice? Plants one small mistake at a time in the SQL of a read
 * (`>=` becomes `>`, a condition goes missing, `desc` becomes `asc`), runs the
 * tests that use that read, and lists the mistakes no test noticed.
 *
 *   node scripts/planted-mistakes.mjs --files network,stats   # every mistake in two files
 *   node scripts/planted-mistakes.mjs --count 60 --seed 7     # sixty across the engine
 *   node scripts/planted-mistakes.mjs --files network --line 103
 *
 * It gates nothing and is run by hand. What it lists still needs reading: some
 * mistakes change nothing anybody could see (a tie, a check made twice). For
 * one that does, write the test, then run this again with `--line`.
 *
 * No file is changed. The mistake is put into the source as the test run reads
 * it (`scripts/plant.mjs`). `DATABASE_URL`, when set, is one Postgres for all
 * the runs, which is quicker than a container for each.
 */
import { spawn } from 'node:child_process';
import { appendFileSync, globSync, readFileSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { parseArgs } from 'node:util';
import { mistakesIn, sample } from './plant.mjs';

const ROOT = join(import.meta.dirname, '..');
const { values } = parseArgs({
  options: {
    files: { type: 'string' },
    line: { type: 'string' },
    count: { type: 'string' },
    seed: { type: 'string', default: '1' },
    parallel: { type: 'string', default: '3' },
    out: { type: 'string' },
  },
});

const engine = globSync('packages/engine/src/**/*.ts', { cwd: ROOT });
const wanted = values.files?.split(',');
const files = engine.filter((file) => !wanted || wanted.includes(basename(file, '.ts')));
for (const name of wanted ?? [])
  if (!files.some((file) => basename(file, '.ts') === name))
    throw new Error(`No file packages/engine/src/**/${name}.ts`);

const tests = globSync(['packages/*/test/**/*.test.ts', 'apps/api/test/**/*.test.ts'], {
  cwd: ROOT,
  // How a read is planned, not what it answers.
  exclude: ['**/*-plans.test.ts', '**/*performance*.test.ts'],
}).map((file) => {
  const text = readFileSync(join(ROOT, file), 'utf8');
  // What it imports, and what it calls through a namespace (`E.stats(`).
  return { file, text: text.match(/^import[^;]*;|\bE\.\w+/gm)?.join('\n') ?? '' };
});
/** The comparison of every number Datum shows with one worked out separately. */
const NUMBERS = 'packages/mcp/test/numbers.test.ts';

/** Tests that import something the file exports: those named for it or importing it first. */
function testsFor(file) {
  const source = readFileSync(join(ROOT, file), 'utf8');
  const names = [...source.matchAll(/^export (?:async )?(?:function\*?|const) (\w+)/gm)].map(
    (match) => match[1],
  );
  const uses = names.length ? new RegExp(`\\b(?:${names.join('|')})\\b`) : /$^/;
  const found = tests.filter(({ text }) => uses.test(text)).map((test) => test.file);
  const name = basename(file, '.ts');
  const own = tests
    .filter(
      ({ file: test, text }) => basename(test).startsWith(name) || text.includes(`/${name}.js'`),
    )
    .map((test) => test.file)
    .filter((test) => found.includes(test) || basename(test).startsWith(name));
  const rest = [...new Set([...found, NUMBERS])].filter((test) => !own.includes(test));
  return [own, rest].filter((stage) => stage.length);
}

/** Whether these tests fail with this planted. `null` plants nothing. */
function fails(file, mistake, run) {
  return new Promise((done) => {
    const child = spawn('pnpm', ['exec', 'vitest', 'run', '--bail', '1', ...run], {
      cwd: ROOT,
      env: {
        ...process.env,
        OCMGR_REQUIRE_DOCKER: '1',
        ...(mistake && {
          NODE_OPTIONS: `--import ${join(ROOT, 'scripts/plant.mjs')}`,
          PLANT: JSON.stringify({ file: join(ROOT, file), ...mistake }),
        }),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    for (const stream of [child.stdout, child.stderr])
      stream.on('data', (chunk) => {
        output += chunk;
      });
    child.on('close', (code) =>
      done(code === 0 ? null : (/FAIL +(.*)/.exec(output)?.[1] ?? output.slice(-400))),
    );
  });
}

async function inParallel(items, work) {
  const left = [...items];
  await Promise.all(
    Array.from({ length: Number(values.parallel) }, async () => {
      for (let item = left.shift(); item !== undefined; item = left.shift()) await work(item);
    }),
  );
}

let plan = files.flatMap((file) =>
  mistakesIn(readFileSync(join(ROOT, file), 'utf8'))
    .filter((mistake) => !values.line || mistake.line === Number(values.line))
    .map((mistake) => ({ file, mistake })),
);
if (values.count) plan = sample(plan, Number(values.count), Number(values.seed));
const stages = new Map([...new Set(plan.map(({ file }) => file))].map((f) => [f, testsFor(f)]));
console.log(`${plan.length} mistakes in ${stages.size} files`);

// A test that fails anyway would seem to notice everything.
const broken = new Set();
await inParallel(stages, async ([file, runs]) => {
  const failed = await fails(file, null, runs.flat());
  if (failed) {
    broken.add(file);
    console.log(`${file}: left out, a test fails with nothing planted: ${failed}`);
  }
});

const missed = [];
let caught = 0;
await inParallel(
  plan.filter(({ file }) => !broken.has(file)),
  async ({ file, mistake }) => {
    let by = null;
    for (const run of stages.get(file)) {
      by = await fails(file, mistake, run);
      if (by) break;
    }
    if (by) caught += 1;
    else missed.push({ file, mistake });
    const line = `${relative('packages/engine/src', file)}:${mistake.line} ${mistake.kind}`;
    console.log(by ? `noticed  ${line}  by ${by}` : `MISSED   ${line}  ${mistake.near}`);
    if (values.out)
      appendFileSync(values.out, `${JSON.stringify({ file, ...mistake, noticedBy: by })}\n`);
  },
);
console.log(`\n${caught} noticed, ${missed.length} missed`);
for (const { file, mistake } of missed.sort(
  (a, b) => a.file.localeCompare(b.file) || a.mistake.line - b.mistake.line,
))
  console.log(`  ${file}:${mistake.line}  ${mistake.kind}  ${mistake.near}`);
