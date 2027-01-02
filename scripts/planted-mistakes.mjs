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
 * mistakes change nothing anybody could see (a tie, a check made twice), and a
 * test that runs the built `ocmgr` never meets the mistake. For one that does
 * matter, write the test, then run this again with `--line`. One that only
 * makes SQL Postgres refuses is listed as invalid: it says nothing either way.
 *
 * No file is changed. The mistake is put into the source as the test run reads
 * it (`scripts/plant.mjs`). `DATABASE_URL`, when set, is one Postgres for all
 * the runs, which is quicker than a container for each.
 */
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, globSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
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

for (const name of ['line', 'count', 'seed', 'parallel'])
  if (values[name] !== undefined && !/^[1-9]\d*$/.test(values[name]))
    throw new Error(`--${name} takes a whole number above zero, not "${values[name]}"`);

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

/** Tests that import something the file exports. */
function using(file) {
  const source = readFileSync(join(ROOT, file), 'utf8');
  const names = [...source.matchAll(/^export (?:async )?(?:function\*?|const) (\w+)/gm)].map(
    (match) => match[1],
  );
  const uses = names.length ? new RegExp(`\\b(?:${names.join('|')})\\b`) : /$^/;
  return tests.filter(({ text }) => uses.test(text)).map((test) => test.file);
}

/**
 * The tests to run, in order: those named for the file or importing it, those
 * importing something it exports, those of the engine files that import it.
 */
function testsFor(file) {
  const found = using(file);
  const name = basename(file, '.ts');
  const own = tests
    .filter(
      ({ file: test, text }) => basename(test).startsWith(name) || text.includes(`/${name}.js'`),
    )
    .map((test) => test.file)
    .filter((test) => found.includes(test) || basename(test).startsWith(name));
  const rest = [...new Set([...found, NUMBERS])].filter((test) => !own.includes(test));
  const through = engine
    .filter((other) => readFileSync(join(ROOT, other), 'utf8').includes(`/${name}.js'`))
    .flatMap(using);
  const indirect = [...new Set(through)].filter(
    (test) => !own.includes(test) && !rest.includes(test),
  );
  return [own, rest, indirect].filter((stage) => stage.length);
}

/** What Postgres says about SQL it cannot run, whatever the data. */
const INVALID =
  /syntax error at|(?:column|relation|operator|function) .{1,120} does not exist|missing FROM-clause|must appear in the GROUP BY|could not determine data type/;

const reports = mkdtempSync(join(tmpdir(), 'planted-'));
process.on('exit', () => rmSync(reports, { recursive: true, force: true }));
let runs = 0;

/**
 * Which test fails with this planted, null when none does. `null` plants
 * nothing. A run that fails without naming a test, such as one that finds no
 * Docker, says nothing about the mistake and ends everything.
 */
function fails(file, mistake, run) {
  const report = join(reports, `${++runs}.json`);
  return new Promise((done, stop) => {
    const reporter = ['--reporter=json', `--outputFile=${report}`];
    const child = spawn('pnpm', ['exec', 'vitest', 'run', '--bail', '1', ...reporter, ...run], {
      cwd: ROOT,
      env: {
        ...process.env,
        OCMGR_REQUIRE_DOCKER: '1',
        ...(mistake && {
          NODE_OPTIONS: `--import ${pathToFileURL(join(ROOT, 'scripts/plant.mjs'))}`,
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
    child.on('close', (code) => {
      if (code === 0) return done(null);
      let failed;
      try {
        const { testResults } = JSON.parse(readFileSync(report, 'utf8'));
        failed = testResults.find((result) => result.status === 'failed');
      } catch {
        // No report: the run never started.
      }
      if (!failed) return stop(new Error(`The tests did not run:\n${output.slice(-2000)}`));
      const test = failed.assertionResults.find((result) => result.status === 'failed');
      const message = [failed.message, ...(test?.failureMessages ?? [])].join('\n');
      done({
        file: relative(ROOT, failed.name),
        test: `${relative(ROOT, failed.name)} > ${test?.fullName ?? 'the file does not load'}`,
        invalid: INVALID.test(message),
      });
    });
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

// Once and before anything is planted, rather than by every run at once.
const BUILD = "import('./packages/db/test/cli-build.ts').then((build) => build.buildCli())";
if (
  spawnSync('node', ['--import', 'tsx', '-e', BUILD], { cwd: ROOT, stdio: 'inherit' }).status !== 0
)
  throw new Error('The CLI could not be built');

// A test that fails anyway would seem to notice everything, so the first time
// one notices something it also runs with nothing planted.
const alone = new Map();
const failsAnyway = (file, test) => {
  if (!alone.has(test)) alone.set(test, fails(file, null, [test]));
  return alone.get(test);
};
/** Runs a stage without the tests that fail anyway. */
async function noticedBy(file, mistake, run) {
  const left = new Set(run);
  while (left.size) {
    const by = await fails(file, mistake, [...left]);
    if (!by || !(await failsAnyway(file, by.file))) return by;
    console.log(`left out ${by.file}: it fails with nothing planted`);
    if (!left.delete(by.file)) throw new Error(`${by.file} was not asked for`);
  }
  return null;
}

const missed = [];
let caught = 0;
let invalid = 0;
await inParallel(plan, async ({ file, mistake }) => {
  let by = null;
  for (const run of stages.get(file)) {
    by = await noticedBy(file, mistake, run);
    if (by) break;
  }
  if (by?.invalid) invalid += 1;
  else if (by) caught += 1;
  else missed.push({ file, mistake });
  const line = `${relative('packages/engine/src', file)}:${mistake.line} ${mistake.kind}`;
  if (by) console.log(`${by.invalid ? 'invalid ' : 'noticed '} ${line}  by ${by.test}`);
  else console.log(`MISSED   ${line}  ${mistake.near}`);
  if (values.out)
    appendFileSync(
      values.out,
      `${JSON.stringify({ file, ...mistake, noticedBy: by?.test ?? null, invalid: by?.invalid ?? false })}\n`,
    );
});
console.log(`\n${caught} noticed, ${missed.length} missed, ${invalid} invalid`);
for (const { file, mistake } of missed.sort(
  (a, b) => a.file.localeCompare(b.file) || a.mistake.line - b.mistake.line,
))
  console.log(`  ${file}:${mistake.line}  ${mistake.kind}  ${mistake.near}`);
