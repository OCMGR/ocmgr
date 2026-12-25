import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { schema } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedConnection, seedIdentity } from '../../../packages/db/test/harness.js';
import type { Stats } from '../../../packages/engine/src/stats.js';
import { launchAcceptanceBrowser } from '../../web/scripts/acceptance-browser.js';
import { type ApiHarness, apiHarness, databaseUrl, PUBLIC_URL } from './harness.js';

describe.skipIf(databaseUrl() === null)('Pulse REST and browser acceptance', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness({ auth: true, webRoot: resolve(import.meta.dirname, '../../web/dist') });
    await h.t.db.tenant(h.workspaceId, async (tx) => {
      const github = await seedConnection(tx, 'github');
      const slack = await seedConnection(tx, 'slack');
      for (const [index, [name, city, country]] of [
        ['Priya Raghunathan', 'London', 'GB'],
        ['Mei Tanaka', 'Paris', 'FR'],
        ['Scott Franey', 'Berlin', 'DE'],
        ['Alex Liu', 'New York', 'US'],
        ['Nora Keller', 'San Francisco', 'US'],
        ['Sam Reader', 'Remote', ''],
        // Only London reaches the map's three-member disclosure threshold.
        ['Jo Lee', 'London', 'GB'],
        ['Kim Bell', 'London', 'GB'],
      ].entries()) {
        const person = await seedIdentity(tx, github);
        await tx.insert(schema.memberProfiles).values({
          memberId: person.memberId,
          attrs: { name: name ?? '', location_city: city ?? '', location_country: country ?? '' },
        });
        await tx.insert(schema.activityEvents).values(
          Array.from({ length: 9 }, (_, i) => ({
            connectionId: github,
            identityId: person.id,
            externalId: `${index}-${i}`,
            type: ['pull_request', 'issue', 'star'][index % 3] ?? 'star',
            ref: 'ocmgr/community',
            occurredAt: new Date(Date.now() - (i * 50 + index * 5) * 1000),
          })),
        );
      }
      for (const [index, city] of ['London', 'Paris'].entries()) {
        const [member] = await tx
          .insert(schema.members)
          .values({})
          .returning({ id: schema.members.id });
        if (!member) throw new Error('Missing seeded member');
        const [person] = await tx
          .insert(schema.identities)
          .values({
            connectionId: slack,
            sourceKind: 'slack',
            externalId: `slack-user-${index}`,
            memberId: member.id,
          })
          .returning({ id: schema.identities.id, memberId: schema.identities.memberId });
        if (!person) throw new Error('Missing seeded identity');
        await tx.insert(schema.memberProfiles).values({
          memberId: person.memberId,
          attrs: {
            name: `Community member ${index + 1}`,
            location_city: city,
            location_country: index === 0 ? 'GB' : 'FR',
          },
        });
        await tx.insert(schema.activityEvents).values(
          Array.from({ length: 30 }, (_, i) => ({
            connectionId: slack,
            identityId: person.id,
            externalId: `slack-${index}-${i}`,
            type: 'message',
            ref: '#community',
            occurredAt: new Date(Date.now() - (i + 1) * 4 * 3600_000),
          })),
        );
      }
    });
  });
  afterAll(async () => {
    await h?.close();
  });

  it('serves the opt-in snapshot to read credentials and applies the source filter', async () => {
    const base = await h.json<Stats>('/v1/stats', { token: h.readToken });
    expect(base.pulse).toBeUndefined();
    const all = await h.json<Stats>('/v1/stats?pulse=true', { token: h.readToken });
    expect(all.pulse).toMatchObject({
      windowMinutes: 30,
      activeMembers: 8,
      events: 72,
      mappedMembers: 7,
      countries: 4,
    });
    const slack = await h.json<Stats>('/v1/stats?pulse=true&source=slack');
    expect(slack.pulse).toMatchObject({
      windowMinutes: 10080,
      events: 60,
      activeMembers: 2,
      mappedMembers: 2,
    });
    expect(slack.pulse?.recentEvents.every((e) => e.source === 'slack')).toBe(true);
    expect((await h.request('/v1/stats?pulse=not-a-boolean')).status).toBe(400);
    expect((await h.request('/v1/stats?pulse=true', { token: null })).status).toBe(401);
  });

  it.skipIf(process.env.OCMGR_PULSE_VISUAL !== '1')(
    'renders, filters and pauses the real seeded dashboard',
    async () => {
      const browser = await launchAcceptanceBrowser();
      try {
        if (!h.signIn) throw new Error('Missing auth harness');
        const cookies = await h.signIn('pulse-owner@example.test');
        const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
        const errors: string[] = [];
        page.on('pageerror', (e) => errors.push(e.message));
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
        await page.goto(`${PUBLIC_URL}/reports`);
        await page.getByRole('link', { name: 'Priya Raghunathan', exact: true }).first().waitFor();
        await page
          .getByText('Community activity in the last 30 minutes', { exact: true })
          .waitFor();
        const locationDetails = page
          .locator('summary')
          .filter({ hasText: 'View locations and member counts' });
        await locationDetails.focus();
        await locationDetails.press('Enter');
        const mapped = page.getByRole('list', { name: 'Mapped locations' });
        await mapped.waitFor();
        const locations = await mapped.textContent();
        expect(locations).toContain('London area, GB: 3 active members');
        expect(locations).not.toContain('Paris');
        await locationDetails.press('Enter');
        await mkdir('/tmp/ocmgr-pulse-shots', { recursive: true });
        await page.screenshot({ path: '/tmp/ocmgr-pulse-shots/home-desktop.png', fullPage: true });
        const map = page.getByRole('img', { name: /Approximate areas of recent member/ });
        const worldBounds = await map.getAttribute('viewBox');
        await page.getByRole('button', { name: 'Pause updates' }).click();
        expect(await page.getByText('Snapshot paused.', { exact: true }).isVisible()).toBe(true);
        await page.getByRole('button', { name: 'Resume updates' }).click();
        await page.getByLabel('Activity source').selectOption('slack');
        await page.getByText('Community activity in the last 7 days', { exact: true }).waitFor();
        await page
          .getByText('Cities appear on the map when at least 3 members are active there.')
          .waitFor();
        expect(await locationDetails.count()).toBe(0);
        expect(await map.getAttribute('viewBox')).not.toBe(worldBounds);
        expect(await page.getByText('Community member 1', { exact: true }).count()).toBeGreaterThan(
          0,
        );
        await page.screenshot({ path: '/tmp/ocmgr-pulse-shots/home-regional.png', fullPage: true });
        await page.setViewportSize({ width: 768, height: 1024 });
        await page.screenshot({ path: '/tmp/ocmgr-pulse-shots/home-tablet.png', fullPage: true });
        const overflowing = await page.evaluate(
          'document.documentElement.scrollWidth > window.innerWidth',
        );
        expect(overflowing).toBe(false);
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.emulateMedia({ colorScheme: 'dark' });
        await page.screenshot({ path: '/tmp/ocmgr-pulse-shots/home-dark.png', fullPage: true });
        expect(errors).toEqual([]);
      } finally {
        await browser.close();
      }
    },
  );
});
