/** After building web, run pnpm --filter @ocmgr/web exec tsx scripts/check-outbox-layout.ts. */
import assert from 'node:assert/strict';
import { chromium, type Locator } from 'playwright';
import { preview } from 'vite';

const destinationName = 'Destination'.repeat(20);
const purpose =
  'A member changed. Deltas name added/removed tags, entered/left segments, golden-record fields and custom keys; field deltas never contain personal values. Label names are untrusted data.';
const now = new Date().toISOString();
const delivery = {
  topic: 'member.updated',
  subject: 'Priya',
  status: 'received',
  createdAt: now,
  updatedAt: now,
  attempts: 1,
};
const hook = {
  id: 'c477c54d-73f4-4601-8f67-28c737f23180',
  name: 'communityCRM notifications',
  enabled: false,
  tested: false,
  topics: ['member.split'],
  filters: {},
};
const responses: Record<string, unknown> = {
  '/v1/outcomes': { segments: [], workflows: [], activities: [] },
  '/v1/signal-webhooks': {
    topics: hook.topics,
    hooks: [hook],
    deliveries: [
      {
        id: 'delivery',
        hook: hook.id,
        topic: 'member.split',
        created: now,
        state: 'failed',
        test: true,
        attempts: 1,
      },
    ],
    next: null,
  },
  '/auth/context': {
    signedIn: true,
    methods: { magicLink: true },
    user: { id: 'layout-user', name: 'Layout reviewer', email: 'layout@example.test' },
    workspaces: [{ id: 'layout', name: 'Layout fixture', slug: 'layout', role: 'owner' }],
    activeWorkspaceId: 'layout',
  },
  '/auth/oauth/connectors': { connectors: [] },
  '/v1/reports': { reports: [] },
  '/v1/connections': { connections: [] },
  '/v1/stats': { members: { active: 1, community: 1 }, review: { open: 0 } },
  '/v1/sinks': { sinks: [] },
  '/v1/events/topics': { topics: [] },
  '/v1/events/subscriptions': { subscriptions: [{ id: 'agent', clientId: 'ChatGPT', purpose }] },
  '/v1/destinations': {
    configured: true,
    destinations: [{ id: 'hook', type: 'webhook', target: destinationName }],
  },
  '/v1/events/outbox': {
    remoteThrough: now,
    deliveries: [
      { ...delivery, id: 'r1', eventId: 'e1', channel: 'agent', destinationId: 'agent' },
      { ...delivery, id: 'r2', eventId: 'e2', channel: 'destination', destinationId: 'hook' },
    ],
  },
};

async function checkEllipsis(label: Locator) {
  assert(
    await label.evaluate(
      (el) =>
        el.clientWidth > 0 &&
        el.scrollWidth > el.clientWidth &&
        getComputedStyle(el).textOverflow === 'ellipsis',
    ),
    'Long destination text should remain visible and truncate with an ellipsis',
  );
}

const server = await preview({
  root: `${import.meta.dirname}/..`,
  preview: { host: '127.0.0.1', port: 0, open: false },
});
const browser = await chromium.launch(
  process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {},
);
try {
  const page = await browser.newPage({ viewport: { width: 1360, height: 800 } });
  await page.route(/\/(auth|v1)\//, (route) =>
    route.fulfill({ json: responses[new URL(route.request().url()).pathname] ?? {} }),
  );
  await page.goto(`${server.resolvedUrls?.local[0]}outbox`);
  const list = page.getByRole('table', { name: 'Deliveries' });
  const description = list.getByText(purpose);
  const destination = list.getByText(destinationName);
  await description.waitFor();
  await destination.waitFor();
  await page.evaluate(() => document.fonts.ready);
  async function checkWidth() {
    // The table sits in the box that scrolls.
    const { content, available } = await list.evaluate((el) => ({
      content: el.scrollWidth,
      available: el.parentElement?.clientWidth ?? 0,
    }));
    assert(content <= available, `Deliveries overflow (${content}px in ${available}px)`);
  }
  await checkWidth();
  await checkEllipsis(description);
  await checkEllipsis(destination);
  const app = list.getByText('ChatGPT');
  assert(
    await app.evaluate((el) => el.clientWidth > 0 && el.scrollWidth <= el.clientWidth),
    'A long purpose must leave room for the app name',
  );
  const attempts = await list
    .locator('tr > :nth-child(6)')
    .evaluateAll((cells) => cells.map((cell) => cell.getBoundingClientRect().left));
  assert.equal(attempts.length, 3);
  assert(
    attempts.every((x) => x === attempts[0]),
    'Attempt counts must align with the header',
  );
  await page.getByRole('button', { name: 'Filter' }).click();
  await page.getByLabel('Row spacing').selectOption('Comfortable');
  await checkWidth();
  await app.click();
  await page.getByLabel('Receipt').getByText(purpose).waitFor();
  await checkWidth();
  const logos = page.locator(
    'table[aria-label="Deliveries"] img, aside[aria-label="Receipt"] h2 img',
  );
  for (const colorScheme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme });
    const filters = await logos.evaluateAll((images) =>
      images.map((img) => getComputedStyle(img).filter),
    );
    const expected = colorScheme === 'dark' ? 'invert(1)' : 'none';
    assert.deepEqual(
      filters,
      [expected, expected],
      `ChatGPT row and receipt logos in ${colorScheme} mode`,
    );
  }
  await page.getByLabel('Close receipt').click();
  await page.setViewportSize({ width: 1024, height: 800 });
  await checkWidth();
  await checkEllipsis(destination);
  await page.setViewportSize({ width: 390, height: 800 });
  await page.getByLabel('Row spacing').waitFor({ state: 'detached' });
  await checkWidth();
  await checkEllipsis(destination);
  await destination.click();
  const receipt = page
    .getByRole('dialog', { name: 'Delivery receipt' })
    .getByRole('complementary', { name: 'Receipt' });
  await receipt.getByRole('heading', { name: destinationName }).waitFor();
  assert(
    await receipt.evaluate((el) => el.scrollWidth <= el.clientWidth),
    'The full destination name should wrap inside the mobile receipt',
  );

  // Just above the phone breakpoint the sidebar leaves less room than on some phones.
  for (const width of [768, 390]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(`${server.resolvedUrls?.local[0]}destinations/webhooks`);
    const hooks = page.getByRole('table', { name: 'Webhooks' });
    await hooks.getByRole('button', { name: `Actions for ${hook.name}` }).click();
    await page.getByRole('menuitem', { name: 'View deliveries' }).click();
    const history = page.getByRole('table', { name: 'Webhook deliveries' });
    await history.getByRole('button', { name: 'Retry' }).waitFor();
    await history.getByText(hook.name, { exact: true }).waitFor();
    assert(
      await history
        .getByRole('cell')
        .first()
        .evaluate(
          (cell) =>
            cell.clientWidth >= 160 &&
            [cell, ...cell.querySelectorAll('span')].every(
              (el) => el.scrollWidth <= el.clientWidth,
            ),
        ),
      `Event, webhook and date must fit the first column at ${width}px`,
    );
  }
} finally {
  await browser.close();
  server.httpServer.close();
}
