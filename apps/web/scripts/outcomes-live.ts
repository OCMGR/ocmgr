import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { type BrowserRequest, origin, workspacePage } from './outbox-live.js';

export async function checkOutcomes(request: BrowserRequest) {
  const browser = await chromium.launch();
  try {
    const errors: string[] = [];
    for (const width of [1360, 390]) {
      const page = await workspacePage(browser, request, width, errors);
      await page.goto(origin + '/outcomes');
      await page.getByText('Champion return', { exact: true }).first().waitFor();
      if (width === 1360) {
        const nav = page.getByRole('navigation', { name: 'Sections' });
        await nav.getByText('Admin', { exact: true }).waitFor();
        await page.getByText('Explore results →').click();
        await page.getByRole('button', { name: /^measured 1$/i }).click();
        await page.getByText('Met', { exact: true }).last().waitFor();
        await page.getByLabel('Result', { exact: true }).selectOption('missed');
        await page.getByText('No entries in this selection.').waitFor();
      }
      await page.goto(origin + '/destinations/webhooks');
      await page.getByRole('heading', { name: 'Webhooks', exact: true }).waitFor();
      await page.getByText('member.split', { exact: true }).waitFor();
      await page.getByRole('link', { name: 'Delivery history →' }).click();
      await page.getByRole('heading', { name: 'Webhook deliveries', exact: true }).waitFor();
      await page.getByText('Accounts moved to separate profiles', { exact: true }).waitFor();
      await page.getByLabel('Delivery status').selectOption('delivered');
      await page.locator('.oc-row b').filter({ hasText: 'delivered' }).first().waitFor();
      assert.equal(await page.locator('.oc-row b').filter({ hasText: 'delivered' }).count(), 9);
      assert(await page.evaluate('document.documentElement.scrollWidth <= innerWidth'));
      await page.close();
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}
