import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { type BrowserRequest, origin, workspacePage } from './outbox-live.js';

export async function checkOutcomes(request: BrowserRequest) {
  const browser = await chromium.launch();
  try {
    const errors: string[] = [];
    for (const width of [1360, 390]) {
      const page = await workspacePage(browser, request, width, errors);
      await page.goto(`${origin}/outcomes`);
      await page.getByText('Champion return', { exact: true }).first().waitFor();
      if (width === 1360) {
        const nav = page.getByRole('navigation', { name: 'Sections' });
        await nav.getByText('Admin', { exact: true }).waitFor();
        await page.getByRole('link', { name: 'Champion return', exact: true }).click();
        await page.getByRole('button', { name: /^measured 1$/i }).click();
        await page.getByText('Met', { exact: true }).last().waitFor();
        await page.getByLabel('Result', { exact: true }).selectOption('missed');
        await page.getByText('No entries in this selection.').waitFor();
      } else {
        await page.getByRole('button', { name: 'Track an outcome' }).click();
        await page.getByRole('button', { name: 'Create a custom outcome' }).click();
        await page.getByRole('button', { name: /Choose a goal/ }).click();
        await page.getByLabel('Success', { exact: true }).selectOption('milestone');
        await page.getByLabel('Target milestone').selectOption('milestone_completed');
        await page.getByLabel('Target journey').selectOption('jour_123456789012');
        await page.getByLabel('Target step').selectOption('mile_123456789012');
        assert(await page.evaluate('document.documentElement.scrollWidth <= innerWidth'));
      }
      await page.goto(`${origin}/destinations/webhooks`);
      await page.getByRole('heading', { name: 'Webhooks', exact: true }).waitFor();
      await page.getByText('member.split', { exact: true }).waitFor();
      await page.getByRole('link', { name: 'Delivery history' }).click();
      await page.getByRole('heading', { name: 'Webhook deliveries', exact: true }).waitFor();
      await page.getByText('Accounts moved to separate profiles', { exact: true }).waitFor();
      await page.getByLabel('Delivery status').selectOption('delivered');
      const delivered = page.getByRole('cell', { name: 'Delivered', exact: true });
      await delivered.first().waitFor();
      assert.equal(await delivered.count(), 9);
      assert(await page.evaluate('document.documentElement.scrollWidth <= innerWidth'));
      await page.close();
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

export async function checkOutcomeChart(request: BrowserRequest, id: string) {
  const browser = await chromium.launch();
  try {
    const errors: string[] = [];
    for (const width of [1440, 390]) {
      const page = await workspacePage(browser, request, width, errors);
      await page.goto(`${origin}/outcomes?plan=${id}`);
      await page.getByText('Projected final rate').waitFor();
      await page.locator('.vega-embed svg').first().waitFor();
      await page.getByText('Today', { exact: true }).first().waitFor();
      assert(await page.evaluate('document.documentElement.scrollWidth <= innerWidth'));
      if (width === 1440) await page.getByRole('button', { name: 'Pin to Home' }).click();
      await page.getByRole('button', { name: 'Unpin from Home' }).waitFor();
      await page.goto(`${origin}/`);
      const pinned = page.getByRole('region', { name: 'Pinned reports' });
      await pinned.getByText(/95% forecast range/).waitFor();
      await pinned.getByRole('img', { name: /Newcomers returning/ }).waitFor();
      assert(await page.evaluate('document.documentElement.scrollWidth <= innerWidth'));
      await pinned.getByRole('link', { name: /Newcomers returning/ }).click();
      await page
        .getByRole('button', { name: width === 1440 ? 'Run report' : /Share Newcomers returning/ })
        .first()
        .waitFor();
      assert(new URL(page.url()).searchParams.has('open'));
      await page.close();
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}
