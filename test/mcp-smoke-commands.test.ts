import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { read } from './workspace.js';

it('supplies the required arguments in Inspector examples', () => {
  const doc = read('docs/mcp-smoke.md').replaceAll('\\\n', ' ');
  expect(doc.indexOf('WRITE="$INSPECT')).toBeGreaterThanOrEqual(0);
  expect(doc.indexOf('WRITE="$INSPECT')).toBeLessThan(doc.indexOf('$WRITE --method'));
  const tools: { name: string; input: { required?: string[] } }[] = JSON.parse(
    read('docs/reference/tools.json'),
  );
  const required = new Map(tools.map(({ name, input }) => [name, input.required ?? []]));
  const missing = [];
  for (const line of doc.split('\n')) {
    const name = /--tool-name\s+(\S+)/.exec(line)?.[1];
    if (!name) continue;
    expect(required.has(name), `Unknown Inspector tool: ${name}`).toBe(true);
    const args = new Set([...line.matchAll(/--tool-arg\s+['"]?(\w+)=/g)].map((m) => m[1]));
    for (const key of required.get(name) ?? []) {
      if (!args.has(key)) missing.push(`${name}.${key}`);
    }
  }
  expect(missing).toEqual([]);
});

it('runs each review smoke invocation as a separate complete shell command', () => {
  const doc = read('docs/mcp-smoke.md');
  const block = doc.slice(
    doc.indexOf('$INSPECT --method tools/call --tool-name resolve_review_item '),
    doc.indexOf('# A pinned manual merge'),
  );
  expect(block).toContain('--tool-name resolve_review_items');
  // An argv recorder checks the documented commands without network requests.
  const script = `set -eu
inspect() { printf '%s\\n' "$*"; }
INSPECT=inspect
${block.replaceAll('<reviewItemId>', 'review-item')}
`;
  const commands = execFileSync('/bin/sh', ['-c', script], { encoding: 'utf8' }).trim().split('\n');
  expect(commands).toHaveLength(3);
  for (const command of commands) {
    expect(command.match(/--tool-name /g)).toHaveLength(1);
    expect(command).toMatch(/--tool-arg (?:id|ids)=/);
    expect(command).toMatch(/--tool-arg decision=(?:skip|merge)/);
  }
});
