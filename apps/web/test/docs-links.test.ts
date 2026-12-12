import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { publicSiteContract } from '../../../scripts/public-site-contract.js';
import { docsUrl, setupGuideUrl } from '../src/lib/docs.js';

it('exports the guide links and Snowflake examples checked by the public docs build', () => {
  const contract = publicSiteContract();
  expect(contract.links.length).toBeGreaterThan(25);
  const snapshot = resolve(
    dirname(fileURLToPath(import.meta.url)),
    '../../../docs/reference/public-site.json',
  );
  expect(JSON.parse(readFileSync(snapshot, 'utf8'))).toEqual(contract);
  expect(setupGuideUrl('future-kind')).toBe(docsUrl('sources'));
});
