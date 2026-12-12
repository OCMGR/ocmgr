/**
 * A configuration decision's audit row names the person or key behind it, not
 * `system`. The engine writers take an `actor` and default to `system`, which
 * is right for a job and wrong for a tool: so every
 * tool that calls one of them must hand it `ctx.actor`.
 */
import { expect, it } from 'vitest';
import { TOOLS } from '../src/tools.js';

/** Writers that record an audit row naming their `actor`. */
const WRITERS = [
  'updateTag',
  'updateSegment',
  'updateRoutingRule',
  'deleteRoutingRule',
  'updateSink',
  'deleteSink',
  'revokeApiKey',
  'tagOrganisation',
  'untagOrganisation',
  'setCustomField',
] as const;

it('passes the caller as the actor to every audited configuration writer', () => {
  const calling = TOOLS.filter((tool) =>
    WRITERS.some((w) => new RegExp(`\\b${w}\\b`).test(tool.handler.toString())),
  );
  // A floor, so a renamed writer fails here rather than passing quietly.
  expect(calling.length).toBeGreaterThanOrEqual(WRITERS.length - 1);
  for (const tool of calling)
    expect(tool.handler.toString(), `${tool.name} does not pass ctx.actor`).toMatch(
      /\bctx\.actor\b/,
    );
});
