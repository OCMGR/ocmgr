import type { TestProject } from 'vitest/node';
import { buildCli } from '../packages/db/test/cli-build.js';

declare module 'vitest' {
  export interface ProvidedContext {
    cliBuilt: boolean;
  }
}

/** Vitest runs selected projects’ global setups in sequence before starting any workers. */
export default function setup(project: TestProject): void {
  const root = project.vitest.getRootProject();
  if (root.getProvidedContext().cliBuilt) return;
  buildCli();
  root.provide('cliBuilt', true);
}
