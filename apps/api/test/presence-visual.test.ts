/** Optional browser acceptance against the real API, auth and seeded Postgres. */
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { seedConnection, seedIdentity, seedIngestRun } from '../../../packages/db/test/harness.js';
import {
  configurePresence,
  pushPresence,
  recomputeProfiles,
} from '../../../packages/engine/src/index.js';
import { launchAcceptanceBrowser } from '../../web/scripts/acceptance-browser.js';
import { apiHarness, databaseUrl, PUBLIC_URL } from './harness.js';

it.skipIf(process.env.OCMGR_PRESENCE_VISUAL !== '1' || databaseUrl() === null)(
  'renders real daily presence and quiet filters in the browser',
  async () => {
    const h = await apiHarness({
      auth: true,
      webRoot: resolve(import.meta.dirname, '../../web/dist'),
    });
    const browser = await launchAcceptanceBrowser();
    try {
      await h.t.db.tenant(h.workspaceId, async (tx) => {
        const c = await seedConnection(tx, 'generic');
        await tx
          .update(schema.connections)
          .set({ name: 'Community forum' })
          .where(eq(schema.connections.id, c));
        await configurePresence(tx, { connectionId: c, enabled: true });
        const quiet = await seedIdentity(tx, c, { externalId: 'quiet' }),
          writer = await seedIdentity(tx, c, { externalId: 'writer' });
        const runId = await seedIngestRun(tx, c);
        for (const [identity, name] of [
          [quiet, 'Alex Reader'],
          [writer, 'Sam Contributor'],
        ] as const) {
          await tx.insert(schema.observations).values({
            identityId: identity.id,
            field: 'name',
            value: name,
            valueNorm: name.toLowerCase(),
            observedAt: new Date(),
            ingestRunId: runId,
          });
        }
        await recomputeProfiles(tx, [quiet.memberId, writer.memberId]);
        const now = new Date(),
          day = now.toISOString().slice(0, 10),
          at = now.toISOString();
        await pushPresence(tx, {
          connectionId: c,
          records: [
            { externalId: 'quiet', day, basis: 'event', firstAt: at, lastAt: at },
            { externalId: 'writer', day, basis: 'event', firstAt: at, lastAt: at },
          ],
        });
        await tx.insert(schema.activityEvents).values({
          connectionId: c,
          identityId: writer.id,
          externalId: 'post-1',
          type: 'post_created',
          occurredAt: now,
          payload: {},
          ingestRunId: runId,
        });
      });
      if (!h.signIn) throw new Error('Missing authentication harness');
      const cookies = await h.signIn('presence-owner@example.test');
      const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
      await page.route(`${PUBLIC_URL}/**`, async (route) => {
        const req = route.request(),
          url = new URL(req.url());
        const response = await h.request(url.pathname + url.search, {
          method: req.method(),
          token: null,
          cookies,
          ...(req.postData() ? { body: req.postData() } : {}),
          headers: req.headers(),
        });
        await route.fulfill({
          status: response.status,
          headers: Object.fromEntries(response.headers),
          body: Buffer.from(await response.arrayBuffer()),
        });
      });
      await page.goto(`${PUBLIC_URL}/presence`);
      await page.getByText('Alex Reader', { exact: true }).waitFor();
      await page.getByText('Sam Contributor', { exact: true }).waitFor();
      await page.getByLabel('No recorded contributions in this community and period').check();
      await page.getByText('Sam Contributor', { exact: true }).waitFor({ state: 'hidden' });
      expect(await page.getByText('Alex Reader', { exact: true }).isVisible()).toBe(true);
      await mkdir(resolve(import.meta.dirname, '../../web/screenshots'), { recursive: true });
      await page.screenshot({
        path: resolve(import.meta.dirname, '../../web/screenshots/live-presence.png'),
        fullPage: true,
      });
    } finally {
      await browser.close();
      await h.close();
    }
  },
);
