import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { ROOT, read } from './workspace.js';

function files(path: string): string[] {
  return readdirSync(join(ROOT, path), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(`${path}/${e.name}`) : [`${path}/${e.name}`],
  );
}
/**
 * Customer-facing prose omits delivery implementation names. The *runtime*
 * half — tool text and the hint on every error a caller is shown — is
 * `packages/mcp/test/language.test.ts`,
 * which asserts the values rather than the files: a hint is assembled at run
 * time and no grep here can tell a customer-facing one from an operator's.
 */
it('keeps delivery implementation names out of web source and customer event documentation', () => {
  for (const path of files('apps/web/src')) expect(read(path), path).not.toMatch(/outpost/i);
  expect(
    read('test/fixtures/site/events.md').split('## Running the events profile')[0],
  ).not.toMatch(/outpost/i);
  expect(read('README.md').split('## Self-hosting')[0]).not.toMatch(/outpost/i);
  expect(read('packages/mcp/resources/api.md')).not.toMatch(/outpost/i);
  expect(read('packages/events/src/jobs.ts')).not.toMatch(
    /(?:ctx\.log|throw new Error)\([^\n]*Outpost/i,
  );
  // The generated public contract. `apps/web/src` is checked above as source;
  // `openapi.json` is what a stranger reads at `GET /openapi.json`, and it is
  // generated, so a description written anywhere upstream arrives here.
  const prose: string[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return void node.forEach(walk);
    if (node === null || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      if (typeof value === 'string' && ['description', 'summary', 'title'].includes(key))
        prose.push(value);
      else walk(value);
    }
  };
  walk(JSON.parse(read('apps/web/openapi.json')));
  expect(prose.length).toBeGreaterThan(50);
  for (const text of prose) expect(text).not.toMatch(/outpost/i);
});
