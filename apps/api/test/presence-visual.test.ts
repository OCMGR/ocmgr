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
  'opens the quiet cohort from daily presence as a filtered Members list',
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
            // Both meet the visit threshold. Only the reader has no contributions.
            ...['quiet', 'writer'].flatMap((externalId) =>
              [1, 2].map((days) => ({
                externalId,
                day: new Date(now.getTime() - days * 86400000).toISOString().slice(0, 10),
                basis: 'daily_active' as const,
              })),
            ),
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
      const present = page.getByRole('region', { name: 'Everyone present' });
      await present.getByText('Alex Reader', { exact: true }).waitFor();
      await present.getByText('Sam Contributor', { exact: true }).waitFor();
      const quiet = page.getByRole('region', { name: 'Lurkers' });
      await quiet.getByRole('link', { name: /Alex Reader/ }).waitFor();
      expect(await quiet.getByRole('link', { name: /Sam Contributor/ }).count()).toBe(0);
      await mkdir(resolve(import.meta.dirname, '../../web/screenshots'), { recursive: true });
      await page.screenshot({
        path: resolve(import.meta.dirname, '../../web/screenshots/live-presence.png'),
        fullPage: true,
      });
      await page.setViewportSize({ width: 390, height: 844 });
      await quiet.getByRole('link', { name: 'See who' }).click();
      await page.waitForURL((url) => url.pathname === '/members' && url.searchParams.has('filter'));
      const members = page.getByRole('table');
      await members.getByText('Alex Reader', { exact: true }).waitFor();
      expect(await members.getByText('Sam Contributor', { exact: true }).count()).toBe(0);
      // The visit link on a profile must show that person, even when the
      // workspace has other visitors in the same community on the same day.
      await members.getByText('Alex Reader', { exact: true }).click();
      await page.getByRole('region', { name: 'Community presence' }).getByRole('link').click();
      const history = page.getByRole('region', { name: 'Community presence' });
      await history.getByRole('link', { name: 'Alex Reader' }).waitFor();
      const table = history.getByRole('table', { name: 'Days this community saw them' });
      await table.waitFor();
      // The tab and final column must fit before any clicks can scroll them into view.
      const rightEdge = page.viewportSize()?.width ?? 0;
      const tab = page.getByRole('button', { name: 'Presence', exact: true });
      for (const locator of [tab, table.getByRole('columnheader').last()]) {
        const box = await locator.boundingBox();
        if (!box) throw new Error('Missing presence controls');
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(rightEdge);
      }
      const chart = history.getByRole('img', { name: /People present each day/ });
      // A column gap that consumes the entire chart leaves bars with zero width.
      await chart
        .getByTitle(/1 person/)
        .first()
        .waitFor({ state: 'visible' });
      await table.getByText('Daily history').click();
      await table.locator('time').first().waitFor();
      await history.getByRole('button', { name: 'Last 30 days' }).click();
      await page.getByText('Last 90 days', { exact: true }).click();
      await page.waitForURL((url) => url.searchParams.get('days') === '90');
      await chart
        .getByTitle(/1 person/)
        .first()
        .waitFor({ state: 'visible' });
      expect(await page.getByText('Sam Contributor', { exact: true }).count()).toBe(0);
      expect(await page.getByRole('link', { name: 'Export CSV' }).count()).toBe(0);
      await history.getByRole('button', { name: 'Clear member' }).click();
      await present.getByText('Sam Contributor', { exact: true }).waitFor();
    } finally {
      await browser.close();
      await h.close();
    }
  },
);
