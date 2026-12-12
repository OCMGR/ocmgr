#!/usr/bin/env node
import { run } from './program.js';

/**
 * Never `process.exit()` here: stdout is a pipe when the CLI is scripted, writes
 * to it are asynchronous, and exiting truncates whatever is still buffered.
 * Setting `exitCode` lets Node flush and exit once the loop drains; every
 * command closes its pool in a `finally`, so nothing else holds it open.
 */
process.exitCode = await run(process.argv.slice(2));
