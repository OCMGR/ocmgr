#!/usr/bin/env node
import { processIo } from './output.js';
import { run } from './program.js';

/**
 * Never `process.exit()` after a run: stdout is a pipe when the CLI is scripted, writes
 * to it are asynchronous, and exiting truncates whatever is still buffered.
 * Setting `exitCode` lets Node flush and exit once the loop drains; every
 * command closes its pool in a `finally`, so nothing else holds it open.
 */

// Let commands finish their cleanup. MCP also listens for stdout errors to close its transport.
for (const name of ['stdout', 'stderr'] as const)
  process[name].on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE') throw error;
    processIo[name] = () => {};
  });

process.exitCode = await run(process.argv.slice(2));
