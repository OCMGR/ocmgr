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
  for (const kind of ['future-kind', 'constructor', '__proto__']) {
    expect(setupGuideUrl(kind)).toBe(docsUrl('sources'));
  }
});

it('opens the relevant setup instructions for messaging, workflows and destinations', () => {
  expect(setupGuideUrl('teams')).toBe(docsUrl('routing/teams', 'connect-the-team'));
  expect(setupGuideUrl('slack-workflows')).toBe(
    docsUrl('sources/slack-workflows', 'connect-slack-workflows'),
  );
  expect(setupGuideUrl('bigquery')).toBe(docsUrl('sinks/crm-and-warehouse', 'bigquery'));
  for (const kind of ['amplitude', 'segment', 'mixpanel', 'posthog-analytics']) {
    expect(setupGuideUrl(kind)).toBe(docsUrl('sinks/analytics', 'add-the-connection'));
  }
});
