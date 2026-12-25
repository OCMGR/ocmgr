#!/usr/bin/env node
import { run } from './program.js';

/**
 * Never `process.exit()` after a run: stdout is a pipe when the CLI is scripted, writes
 * to it are asynchronous, and exiting truncates whatever is still buffered.
 * Setting `exitCode` lets Node flush and exit once the loop drains; every
 * command closes its pool in a `finally`, so nothing else holds it open.
 */

/**
 * `ocmgr export | head`: the reader has what it wanted and closed the pipe.
 * That is the end of the output, not a failure to print a stack trace about.
 */
for (const stream of [process.stdout, process.stderr])
  stream.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE') throw error;
    process.exit();
  });

process.exitCode = await run(process.argv.slice(2));
