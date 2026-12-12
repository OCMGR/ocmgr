/**
 * A Vitest reporter that appends one line per finished test file to the file
 * `OCMGR_CI_PROGRESS` names, as the file finishes, and one line when the run
 * ends. `pnpm ci:local` reads it back (scripts/ci-resume.mjs) so an interrupted
 * or failed shard reruns only what has not passed on that commit. Each result
 * is written as its file finishes so progress survives an interrupted run.
 */
import { appendFileSync } from 'node:fs';
import { relative } from 'node:path';

const FINISHED = new Set(['passed', 'failed', 'skipped']);

export default class CiProgressReporter {
  constructor() {
    this.file = process.env.OCMGR_CI_PROGRESS;
  }

  write(record) {
    if (this.file) appendFileSync(this.file, `${JSON.stringify(record)}\n`);
  }

  onTestModuleEnd(testModule) {
    const state = testModule.state();
    if (!FINISHED.has(state)) return;
    this.write({
      type: 'module',
      project: testModule.project.name,
      file: relative(process.cwd(), testModule.moduleId),
      state,
    });
  }

  onTestRunEnd(_testModules, unhandledErrors, reason) {
    this.write({ type: 'run', unhandledErrors: unhandledErrors.length, reason });
  }
}
