/**
 * Resuming a test run on the same commit (ADR 0055).
 *
 * `pnpm ci:local` runs each shard (and a pull request's targeted projects) as
 * one Vitest invocation with scripts/ci-progress-reporter.mjs beside the
 * default reporter, which appends each finished file to a ledger keyed by the
 * commit and the target. A later run of the same target on the same commit
 * runs only the files that have not passed there yet, and a failed run reruns
 * its failing files once, so an interruption or a flake at minute fifty costs
 * the files it touched rather than the whole shard.
 *
 * A green status means every test file the target selects passed
 * on that exact commit (the driver refuses a dirty tree), and the last
 * invocation exited 0. A run that reported unhandled errors cannot say which
 * file they came from, so its ledger is discarded and the next run starts
 * from the beginning.
 */
import { appendFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * In the temporary directory, like the machine lock: a ledger only has to
 * outlive the run that was interrupted, and tests that set TMPDIR get their
 * own.
 */
export const resultsDir = () =>
  process.env.OCMGR_CI_RESULTS_DIR ?? join(tmpdir(), 'ocmgr-ci-results');

export const ledgerPath = (sha, target) => join(resultsDir(), sha, `${target}.jsonl`);

export const fileKey = ({ project, file }) => `${project}\0${file}`;

/**
 * `{done, failed, tainted}`: the files whose latest record is finished
 * (passed or skipped), the files whose latest record failed, and whether any
 * run reported unhandled errors. A torn last line (a run killed mid-write) is
 * ignored.
 */
export function readLedger(path) {
  let text = '';
  try {
    text = readFileSync(path, 'utf8');
  } catch {}
  const latest = new Map();
  let tainted = false;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (record.type === 'run' && record.unhandledErrors > 0) tainted = true;
    if (record.type === 'module' && record.project && record.file)
      latest.set(fileKey(record), record);
  }
  const done = new Map();
  const failed = new Map();
  for (const [key, record] of latest)
    (record.state === 'failed' ? failed : done).set(key, {
      project: record.project,
      file: record.file,
    });
  return { done, failed, tainted };
}

/**
 * End a ledger with a newline before a run appends to it, so a line torn by
 * a run killed mid-write cannot swallow the next run's first record.
 */
export function sealLedger(path) {
  let text = '';
  try {
    text = readFileSync(path, 'utf8');
  } catch {}
  if (text && !text.endsWith('\n')) appendFileSync(path, '\n');
}

/**
 * The files still to run, from `vitest list --filesOnly --json` output (whose
 * paths are absolute) and a ledger. Paths come back relative to `root`, which
 * is how the reporter records them.
 */
export function remainingFiles(listed, ledger, root) {
  const prefix = root.endsWith('/') ? root : `${root}/`;
  return listed
    .map(({ file, projectName }) => ({
      project: projectName,
      file: file.startsWith(prefix) ? file.slice(prefix.length) : file,
    }))
    .filter((entry) => !ledger.done.has(fileKey(entry)));
}
