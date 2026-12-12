import { readdirSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('has no impact-valued field in any MCP schema or stored database column', () => {
  for (const file of readdirSync('packages/mcp/src/schemas').filter((f) => f.endsWith('.ts'))) {
    const schema = readFileSync(`packages/mcp/src/schemas/${file}`, 'utf8');
    // The word is allowed in the sort enum and its documentation, never a field.
    expect(schema, file).not.toMatch(/\bimpact\w*\s*:\s*z\./i);
  }
  expect(readFileSync('packages/db/src/schema/tables.ts', 'utf8')).not.toMatch(/impact/i);
});
