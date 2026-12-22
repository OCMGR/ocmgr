import assert from 'node:assert/strict';
import { type Browser, chromium, type Page } from 'playwright';

export type BrowserRequest = (path: string, init: RequestInit) => Promise<Response>;
export const origin = 'https://ocmgr.test';
export async function workspacePage(
  browser: Browser,
  request: BrowserRequest,
  width: number,
  errors: string[],
) {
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
  return page;
}

export async function home(page: Page, issues: number, requests: number, mine: number) {
  const summary = page.waitForResponse(
    (r) => new URL(r.url()).pathname === '/v1/attention/summary',
  );
  await page.goto(`${origin}/`);
  const response = await summary;
  assert.equal(response.status(), 200);
  const counts = await response.json();
  assert.deepEqual([counts.issues, counts.requests, counts.mine], [issues, requests, mine]);
  const card = page.getByRole('region', { name: 'Needs attention' });
  const total = issues + requests;
  if (total) {
    await card.getByRole('link', { name: `View all ${total} →` }).waitFor();
    assert.ok(
      (await card.innerText()).includes(
        `${issues} issue${issues === 1 ? '' : 's'} · ${requests} request${requests === 1 ? '' : 's'} · ${mine} assigned to me`,
      ),
    );
  } else {
    await page.getByRole('heading', { name: 'Home', exact: true }).first().waitFor();
    await card.waitFor({ state: 'detached' });
  }
  if (page.viewportSize()?.width === 1360) {
    const link = page
      .getByRole('navigation', { name: 'Sections' })
      .getByRole('link', { name: /Needs attention/ });
    await link.waitFor({ state: total ? 'visible' : 'detached' });
    if (total) assert.ok((await link.innerText()).includes(String(total)));
  }
}

/** The API harness supplies a real workspace owner's browser session. */
export async function outboxBrowser(request: BrowserRequest) {
  const browser = await chromium.launch();
  const views: Page[] = [];
  const errors: string[] = [];
  async function open(page: Page, reason: string, event?: string) {
    await page.goto(`${origin}/outbox${event ? `?event=${event}` : ''}`);
    const filter = page.getByLabel('Reason for attention');
    if (page.viewportSize()?.width === 390)
      await page.getByRole('button', { name: 'Filter deliveries' }).click();
    await filter.selectOption(reason);
    const row = page
      .getByRole('table', { name: 'Deliveries' })
      .getByRole('row')
      .filter({ has: page.locator('[data-row-link]') });
    await row.first().waitFor();
    assert.equal(await row.count(), 1);
    assert.match(await row.innerText(), reason === 'input' ? /Needs input/i : /Workflow failed/i);
    assert.ok(await page.locator('body').evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    await row.click();
    await page.getByRole('complementary', { name: 'Receipt' }).waitFor();
  }
  async function runs(page: Page, state: string, agent: string) {
    await page.goto(`${origin}/automations`);
    if ((page.viewportSize()?.width ?? 0) < 768)
      await page.getByRole('button', { name: 'Filters', exact: true }).click();
    else await page.getByRole('button', { name: 'More filters' }).click();
    const status = page.getByLabel('Run status');
    await status.selectOption(state);
    await page.getByLabel('Origin', { exact: true }).selectOption('datum');
    const executor = page.getByLabel('Runs in', { exact: true });
    await executor.fill(agent);
    await executor.press('Enter');
    await page.waitForURL(
      (url) =>
        url.searchParams.get('executor') === agent &&
        url.searchParams.get('state') === state &&
        url.searchParams.get('origin') === 'datum',
    );
    const rows = page.getByRole('row').filter({ has: page.locator('a[data-row-link]') });
    await rows.first().waitFor();
    const labels = await rows.allInnerTexts();
    for (const text of labels) {
      assert.ok(text.includes(`Welcome ${agent}`), text);
      assert.ok(
        state === 'waiting'
          ? /waiting|needs input/i.test(text)
          : text.toLowerCase().includes(state === 'no_update' ? 'no update yet' : state),
        text,
      );
    }
    return rows;
  }
  return {
    async openRequest(receipt: string) {
      for (const width of [1360, 390]) {
        const page = await workspacePage(browser, request, width, errors);
        views.push(page);
        await home(page, 0, 1, 0);
        const waiting = await runs(page, 'waiting', 'Hermes');
        assert.equal(await waiting.count(), 1);
        await waiting.click();
        const run = page.getByRole('article', { name: 'Automation run' });
        await run.getByRole('heading', { name: /Welcome Hermes/ }).waitFor();
        await run.getByText(/Run agent · Waiting.*Approval requested/).waitFor();
        await run.getByRole('link', { name: /View Outbox receipt/ }).click();
        await page.waitForURL((url) => url.searchParams.get('delivery') === receipt);
        await page.getByRole('link', { name: /Review request/ }).waitFor();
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
            .getByRole('complementary', { name: 'Receipt' })
            .getByText(/View run · Completed/i)
            .waitFor();
          assert.equal(await page.getByRole('link', { name: /Review request/ }).count(), 0);
          await page
            .getByRole('complementary', { name: 'Receipt' })
            .getByRole('link', { name: /View run/ })
            .click();
          const panel = page.getByRole('article', { name: 'Automation run' });
          await panel.getByRole('heading', { name: /Welcome Hermes/ }).waitFor();
          await panel.getByText('Run agent · Completed', { exact: true }).waitFor();
          const steps = await panel
            .locator('ol li b')
            .filter({ hasText: /^Run agent ·/ })
            .allInnerTexts();
          assert.deepEqual(
            steps.map((step) => step.trim()),
            [
              'Run agent · Running',
              'Run agent · Waiting · Approval requested',
              'Run agent · Running',
              'Run agent · Completed',
            ],
          );
          await home(page, 0, 0, 0);
          const completed = await runs(page, 'completed', 'OpenClaw');
          await completed.click();
          await page
            .getByRole('article', { name: 'Automation run' })
            .getByText(/Announce in chat · Completed/)
            .waitFor();
        }),
      );
    },
    async missing(delivery: string) {
      for (const page of views) {
        const pending = await runs(page, 'no_update', 'OpenClaw');
        assert.equal(await pending.count(), 1);
        await pending.click();
        await page
          .getByRole('article', { name: 'Automation run' })
          .getByText('Outcome unknown')
          .waitFor();
        await page.getByRole('link', { name: /View Outbox receipt/ }).click();
        await page.waitForURL((url) => url.searchParams.get('delivery') === delivery);
        await page.getByText(/No update from the agent yet/).waitFor();
        assert.equal(
          await page
            .getByRole('complementary', { name: 'Receipt' })
            .getByRole('link', { name: /View run/ })
            .count(),
          0,
        );
      }
    },
    async resolve(event: string, delivery: string, runId: string) {
      for (const page of views) {
        const failures = await runs(page, 'failed', 'OpenClaw');
        assert.equal(await failures.count(), 2);
        const failed = failures.filter({ has: page.locator(`a[data-row-link][href*="${runId}"]`) });
        await failed.click();
        await page.waitForURL((url) => url.searchParams.get('run') === runId);
        const panel = page.getByRole('article', { name: 'Automation run' });
        await panel.getByText(/Run agent · Completed/).waitFor();
        await panel.getByText(/Announce in chat · Failed/).waitFor();
        await open(page, 'workflow', event);
        // Exercise the same deep link used by Needs attention and Automations.
        await page.goto(`${origin}/outbox?delivery=${delivery}`);
        await page.getByRole('link', { name: /View workflow issue/ }).click();
        await page.getByLabel('Comment', { exact: true }).waitFor();
        const issue = page.getByRole('dialog');
        assert.equal(await issue.getByLabel('Assign to', { exact: true }).count(), 0);
        assert.equal(await issue.getByLabel('Notify with comment').count(), 0);
        const automation = issue.getByRole('link', { name: /View automation/ });
        assert.equal(
          new URL((await automation.getAttribute('href')) ?? '', origin).searchParams.get('run'),
          runId,
        );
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
