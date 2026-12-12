/**
 * The delivery engine's product name stays out of customer-facing text.
 *
 * `test/destination-language.test.ts` checks the web UI and `test/fixtures/site/events.md`'s
 * customer sections by grepping files. Runtime hints need checks against the
 * values themselves: tool text as `TOOLS` carries it, and error classes as
 * they construct messages and hints for REST, MCP and CLI callers.
 *
 * Self-host operator material may name it — the compose file, `.env.example`,
 * `doctor`'s hints, `test/fixtures/site/hosting.md`. None of those is in this file.
 */
import {
  DestinationEgressError,
  DestinationError,
  OutpostConfigError,
  OutpostNotConfiguredError,
  OutpostPublishError,
} from '@ocmgr/events';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { TOOLS } from '../src/tools.js';

const NAME = /outpost/i;

/** Every `.describe()` anywhere in a schema, however deeply nested. */
function descriptions(schema: z.ZodType, seen = new Set<unknown>()): string[] {
  if (seen.has(schema)) return [];
  seen.add(schema);
  const out: string[] = [];
  const description = schema.description;
  if (typeof description === 'string') out.push(description);
  const def = (schema as unknown as { def?: Record<string, unknown> }).def ?? {};
  for (const value of Object.values(def)) {
    if (value instanceof z.ZodType) {
      out.push(...descriptions(value, seen));
    } else if (value !== null && typeof value === 'object') {
      // Arrays (a union's options) and plain objects (an object's shape) both
      // hold schemas one level down; `Object.values` covers each.
      for (const nested of Object.values(value)) {
        if (nested instanceof z.ZodType) out.push(...descriptions(nested, seen));
      }
    }
  }
  return out;
}

it('never names the delivery engine in anything a tool caller reads', () => {
  for (const tool of TOOLS) {
    for (const [what, text] of [
      ['name', tool.name],
      ['title', tool.title],
      ['description', tool.description],
    ] as const)
      expect(text ?? '', `${tool.name}.${what}`).not.toMatch(NAME);
    for (const description of [
      ...descriptions(tool.input as z.ZodType),
      ...descriptions(tool.output as z.ZodType),
    ])
      expect(description, `${tool.name} schema description`).not.toMatch(NAME);
  }
});

it('never names the delivery engine in an error a caller is shown', () => {
  const errors: { message: string; hint?: string }[] = [
    new DestinationError(400),
    new DestinationError(),
    new DestinationError(404),
    new DestinationError(404, true),
    new DestinationEgressError('type'),
    new DestinationEgressError('address'),
    new DestinationEgressError('portal'),
    new OutpostNotConfiguredError(),
    new OutpostConfigError('Event delivery is misconfigured', 'Run `ocmgr doctor`.'),
    new OutpostPublishError(new DestinationError(500).message, true),
  ];
  for (const error of errors) {
    expect(error.message).not.toMatch(NAME);
    expect(error.hint ?? '').not.toMatch(NAME);
  }
});
