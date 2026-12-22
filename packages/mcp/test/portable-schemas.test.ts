import { mcpEventCatalogue } from '@ocmgr/events';
import { describe, expect, it } from 'vitest';
import { portablePattern, toolList } from '../src/tool-list.js';
import { TOOLS } from '../src/tools.js';

type Found = { path: string; pattern: string };
function patterns(node: unknown, path: string): Found[] {
  if (node === null || typeof node !== 'object') return [];
  return Object.entries(node).flatMap(([key, value]) =>
    key === 'pattern' && typeof value === 'string'
      ? [{ path, pattern: value }]
      : patterns(value, `${path}.${key}`),
  );
}

// ChatGPT drops the whole list over one pattern it cannot compile, so a refresh
// changes nothing and a new connection fails, with every request answered 200.
describe('schemas sent to MCP clients', () => {
  it('lists no pattern that needs a JavaScript regex engine', () => {
    const found = [
      ...toolList(['read', 'write', 'admin'], 'compact').tools,
      ...toolList(['read', 'write', 'admin'], 'act').tools,
      ...toolList(undefined, 'full').tools,
      ...mcpEventCatalogue(),
    ].flatMap((entry) => patterns(entry, entry.name));
    expect(found.length).toBeGreaterThan(0);
    expect(found.filter(({ pattern }) => /\\[pP]\{|\\u\{|\\k<|\(\?[^:]/.test(pattern))).toEqual([]);
    expect(found.filter(({ pattern }) => !portablePattern(pattern))).toEqual([]);
  });

  it('describes the rule it leaves out, and still enforces it', () => {
    const listed = toolList(['read', 'write']).tools.find(
      (tool) => tool.name === 'configure_workflow_reporting',
    );
    const plan = listed?.inputSchema.properties?.plan as {
      properties: { name: Record<string, unknown> };
    };
    expect(plan.properties.name).toMatchObject({
      type: 'string',
      maxLength: 80,
      description: 'Must match the JavaScript pattern /^[\\p{L}\\p{N} _-]+$/u.',
    });
    expect(plan.properties.name).not.toHaveProperty('pattern');

    const input = TOOLS.find((tool) => tool.name === 'configure_workflow_reporting')?.input;
    const named = (name: string) =>
      input?.safeParse({ id: 'sub_1', enabled: true, plan: { name, steps: [] } }).success;
    expect(named('Révision 1')).toBe(true);
    expect(named('Ada <ada@example.com>')).toBe(false);
  });

  it.each([
    ['^[a-z0-9._-]+$', true],
    ['^\\d{4}-\\d{2}$', true],
    ['^https:\\/\\/x\\.y\\/(?:a|b)$', true],
    ['b\\u00e9\\x41', true],
    ['^\\\\p{L}$', true],
    ['^[\\p{L}]+$', false],
    ['^[^\\P{L}]+$', false],
    ['\\u{1F600}', false],
    ['(?<year>\\d{4})', false],
    ['^a$(?![\\s\\S])', false],
    ['(?=a)a', false],
    ['(?<=a)b', false],
    ['(?<!a)b', false],
    ['(?i)a', false],
  ])('judges %s portable: %s', (pattern, portable) => {
    expect(portablePattern(pattern)).toBe(portable);
  });
});
