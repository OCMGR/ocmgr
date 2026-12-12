#!/usr/bin/env node
// Compatibility for an installed driver that invokes this path after checkout.
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

try {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const git = (cwd, ...args) => execFileSync('git', args, { cwd });
  const common = git(root, 'rev-parse', '--git-common-dir').toString().trim();
  const dir = resolve(
    process.env.OCMGR_INTERNAL_DIR || join(dirname(resolve(root, common)), 'internal'),
  );
  if (
    realpathSync(git(dir, 'rev-parse', '--show-toplevel').toString().trim()) !== realpathSync(dir)
  )
    throw new Error('ocmgr-internal must be its own git checkout');
  git(dir, 'fetch', '-q', 'origin', 'main');
  const helper = 'scripts/release-internal.mjs';
  const path = join(dir, helper);
  if (!readFileSync(path).equals(git(dir, 'show', `origin/main:${helper}`)))
    throw new Error('update the internal release helper to origin/main');
  const { forwardRelease } = await import(pathToFileURL(path).href);
  process.exitCode = forwardRelease(root, process.argv.slice(2));
} catch (error) {
  console.error(`release:local: ${error.message}`);
  process.exitCode = 2;
}
