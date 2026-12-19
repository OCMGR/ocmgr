import assert from 'node:assert/strict';
import { chromium, type Page } from 'playwright';

/** The API harness supplies a real workspace owner's browser session. */
export async function outboxBrowser(
  request: (path: string, init: RequestInit) => Promise<Response>,
) {
  const browser = await chromium.launch();
  const origin = 'https://ocmgr.test';
  const views: Page[] = [];
  const errors: string[] = [];
  async function open(page: Page, reason: string, event?: string) {
    await page.goto(`${origin}/outbox${event ? `?event=${event}` : ''}`);
    const filter = page.getByLabel('Reason for attention');
    if (page.viewportSize()?.width === 390)
      await page.getByRole('button', { name: 'Filter deliveries' }).click();
    await filter.selectOption(reason);
    const row = page.locator('.ob-row');
    await row.first().waitFor();
    assert.equal(await row.count(), 1);
    assert.match(await row.innerText(), reason === 'input' ? /Needs input/i : /Workflow failed/i);
    assert.ok(await page.locator('body').evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    await row.click();
    await page.locator('.ob-receipt').waitFor();
  }
  return {
    async openRequest() {
      for (const width of [1360, 390]) {
        const page = await browser.newPage({ viewport: { width, height: 850 } });
        page.setDefaultTimeout(18000);
        page.on('pageerror', (e) => errors.push(e.name));
        await page.route('**/*', async (route) => {
          const req = route.request(),
            url = new URL(req.url());
          if (url.origin !== origin) return route.abort();
          const body = req.postData();
          const r = await request(url.pathname + url.search, {
            method: req.method(),
            headers: { accept: req.headers().accept ?? '*/*' },
            ...(body ? { body } : {}),
          });
          await route.fulfill({
            status: r.status,
            headers: Object.fromEntries(r.headers),
            body: Buffer.from(await r.arrayBuffer()),
          });
        });
        views.push(page);
        await open(page, 'input');
        const link = page.getByRole('link', { name: /Review request/ });
        await link.click();
        await page.getByText(/original agent conversation/).waitFor();
        await open(page, 'input');
        await link.waitFor();
      }
    },
    async completed() {
      await Promise.all(
        views.map(async (page) => {
          await page
            .locator('.ob-receipt')
            .getByText(/View run · Completed/i)
            .waitFor();
          assert.equal(await page.getByRole('link', { name: /Review request/ }).count(), 0);
        }),
      );
    },
    async resolve(event: string, delivery: string) {
      for (const page of views) {
        await open(page, 'workflow', event);
        // Exercise the same deep link used by Needs attention and Automations.
        await page.goto(`${origin}/outbox?delivery=${delivery}`);
        await page.getByRole('link', { name: /View workflow issue/ }).click();
        await page.getByLabel('Comment', { exact: true }).waitFor();
      }
      const page = views[1];
      assert(page);
      await page
        .getByLabel('Comment', { exact: true })
        .fill('Verified missing announcement in the test channel.');
      await page.getByRole('button', { name: 'Resolve with note' }).click();
      await page.getByRole('button', { name: 'Reopen issue' }).waitFor();
      assert.deepEqual(errors, []);
    },
    close: () => browser.close(),
  };
}
