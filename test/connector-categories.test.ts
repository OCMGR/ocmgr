import { expect, it } from 'vitest';
import { read } from './workspace.js';

it('documents the registry category count for every installable kind', () => {
  const expected = JSON.parse(read('packages/connectors/registry/test/catalogue.json')) as {
    catalogue: { connectors: { category: string }[] };
  };
  const categories = expected.catalogue.connectors.map((c) => c.category);
  expect(categories).toHaveLength(41);
  for (const category of new Set(categories)) {
    const count = categories.filter((c) => c === category).length;
    expect(read('packages/mcp/resources/connectors.md')).toContain(
      `| \`${category}\` | ${count} |`,
    );
  }
});
