#!/usr/bin/env node
/** Transition shim: the previous launchd train invokes this path in the tested worktree. */
import { fileURLToPath } from 'node:url';
import { forwardRelease } from './release-internal.mjs';

try {
  process.exitCode = forwardRelease(
    fileURLToPath(new URL('..', import.meta.url)),
    process.argv.slice(2),
  );
} catch (error) {
  console.error(`release:local: ${error.message}`);
  process.exitCode = 2;
}
