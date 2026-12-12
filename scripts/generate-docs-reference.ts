/**
 * Refresh the docs site's tool reference after changing a tool's declaration:
 *   pnpm exec tsx scripts/generate-docs-reference.ts
 * `packages/mcp/test/docs-reference.test.ts` requires
 * `docs/reference/tools.json` to match the tool declarations.
 */
import { writeFileSync } from 'node:fs';
import { docsReference } from './docs-reference.js';
import { publicSiteContract } from './public-site-contract.js';

const text = await docsReference();
writeFileSync(new URL('../docs/reference/tools.json', import.meta.url), text);
console.error(`wrote ${JSON.parse(text).length} tools`);
writeFileSync(
  new URL('../docs/reference/public-site.json', import.meta.url),
  JSON.stringify(publicSiteContract(), null, 2) + '\n',
);
