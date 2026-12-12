/**
 * One maximum reply window on every surface.
 *
 * The engine, the MCP/REST schema and the CLI import MAX_REPLY_SLA_HOURS; the
 * web cannot import the engine, so it carries the number itself, and this
 * reads both so they cannot drift.
 */
import { describe, expect, it } from 'vitest';
import { read } from './workspace.js';

const constant = (path: string) =>
  Number(/MAX_REPLY_SLA_HOURS\s*=\s*(\d+)/.exec(read(path))?.[1] ?? Number.NaN);

describe('the reply window maximum', () => {
  it('is a year in the engine, and the same number in the web form', () => {
    const engine = constant('packages/engine/src/team-state.ts');
    expect(engine).toBe(8760);
    expect(constant('apps/web/src/screens/settings/use-team.ts')).toBe(engine);
  });
  it('is applied by the schema REST and MCP parse with, and by the CLI', () => {
    expect(read('packages/mcp/src/schemas/operations.ts')).toMatch(
      /reply_sla_hours: z\s*\.int\(\)\s*\.min\(1\)\s*\.max\(MAX_REPLY_SLA_HOURS\)/,
    );
    expect(read('packages/cli/src/commands/organisations.ts')).toMatch(
      /replySlaHours > MAX_REPLY_SLA_HOURS/,
    );
  });
});
