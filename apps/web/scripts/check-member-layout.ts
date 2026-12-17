/** After building web, run pnpm --filter @ocmgr/web exec tsx scripts/check-member-layout.ts. */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { preview } from 'vite';
import { MEMBER, MEMBER_REVIEW, SETTINGS, STATS } from '../test/server.js';

const enteredAt = '2026-11-10T12:00:00Z';
// The longest allowed status label must leave room for the menu chevron.
const statusLabel = 'W'.repeat(40);
const candidate = { id: 'new', name: 'Candidate'.repeat(20), definition: {} };
const filter = {
  id: 'filter',
  name: 'Filter'.repeat(20),
  definition: {},
  statuses: [{ key: 'contacted', label: statusLabel, tone: 'accent' }],
};
const segments = [
  {
    id: 'manual',
    kind: 'explicit',
    name: 'Activity sink test — Cedar only — 2026-11-10',
    enteredAt,
  },
  { id: filter.id, kind: 'filter', name: filter.name, status: 'contacted', enteredAt },
  { id: 'both', kind: 'both', name: 'Long'.repeat(25), enteredAt },
  { id: 'short', kind: 'filter', name: 'Champions', enteredAt },
];
const records = [
  {
    sinkId: 'crm',
    sentAt: enteredAt,
    sink: 'Synthetic Cedar — analytics — Nov 10',
    farId: '12345678-1234-1234-1234-123456789012',
  },
  { sinkId: 'other', sink: 'Destination'.repeat(10), farId: 'id'.repeat(50) },
  { sinkId: 'short', sink: 'CRM', farId: '4207' },
];
const longTag = 'fly-test-cloudflare-attribution-20261205';
const longId = `registrant:${'GNNfS8DUkZrT7M04b2'.repeat(4)}`;
const responses: Record<string, unknown> = {
  '/auth/context': {
    signedIn: true,
    methods: { magicLink: true },
    user: { id: 'layout-user', name: 'Layout reviewer', email: 'layout@example.test' },
    workspaces: [{ id: 'layout', name: 'Layout fixture', slug: 'layout', role: 'owner' }],
    activeWorkspaceId: 'layout',
  },
  '/v1/members/mem-1': {
    ...MEMBER,
    segments,
    tags: [longTag],
    tagAssignments: [{ name: longTag, addedAt: enteredAt, addedBy: { name: 'Mira Sen' } }],
    identities: MEMBER.identities.map((account, index) =>
      index === 0
        ? {
            ...account,
            connectionName: 'Zoom webinar connector test',
            source: 'piece:zoom',
            externalId: longId,
          }
        : account,
    ),
  },
  '/v1/members/mem-1/review': MEMBER_REVIEW,
  '/v1/members/mem-1/explain': { links: [], identities: MEMBER.identities },
  '/v1/segments': { segments: [filter, candidate] },
  '/v1/sink-deliveries': { records, deliveries: [], total: 0 },
  '/v1/connections': {
    connections: [{ id: 'crm', connector: 'piece:hubspot', name: 'HubSpot', kind: 'generic' }],
  },
  '/v1/crm': {
    records: [
      {
        id: 'contact',
        objectType: 'contact',
        externalId: '123',
        fetchedAt: enteredAt,
        data: {
          properties: {
            title: 'Director of Community',
            subRole: 'brand_marketing',
            linkedin: `https://www.linkedin.com/in/${'x'.repeat(90)}`,
            email: 'p***@long-domain-for-layout.example.com',
          },
          propertySources: {},
          companyIds: [],
          missingProperties: [],
        },
      },
    ],
  },
  '/v1/reports': { reports: [] },
  '/v1/stats': STATS,
  '/v1/settings': SETTINGS,
  '/v1/routing-rules': { rules: [] },
  '/v1/members': { members: [], total: 0 },
  '/v1/activity/summary': { sources: [], until: new Date().toISOString() },
  '/v1/presence': { days: [] },
  '/auth/organization/list-members': { members: [] },
  '/v1/enrichment/usage': { providers: [] },
  '/v1/routing-deliveries': { deliveries: [] },
  '/v1/notes': {
    notes: [
      {
        id: 'layout',
        createdAt: enteredAt,
        editedAt: enteredAt,
        createdBy: { type: 'user', id: 'layout-user' },
        body: `Follow up with @${'longhandle'.repeat(10)}`,
      },
      {
        id: 'second',
        createdAt: enteredAt,
        createdBy: { type: 'user', id: 'former' },
        body: 'Send the recording to the team.',
      },
    ],
  },
  '/v1/activity': { events: [], total: 0 },
};
const server = await preview({
  root: `${import.meta.dirname}/..`,
  preview: { host: '127.0.0.1', port: 0, open: false },
});
const browser = await chromium.launch(
  process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {},
);
try {
  const page = await browser.newPage();
  await page.route(/\/(auth|v1)\//, (route) => {
    const path = new URL(route.request().url()).pathname;
    return route.fulfill({ json: responses[path] ?? {} });
  });
  await page.goto(`${server.resolvedUrls?.local[0]}members/mem-1`);
  const memberships = page.getByTestId('member-segments');
  const account = page.getByText(longId, { exact: false }).first();
  const note = page.locator('#note-layout');
  await account.waitFor();
  await note.waitFor();
  const destinations = page.getByTestId('member-sinks');
  await destinations.waitFor();
  for (const { sink, sentAt, farId } of records) {
    const button = destinations.getByRole('button', { name: `In ${sink} as ${farId}` });
    const title = (await button.getAttribute('title')) ?? '';
    assert(title.includes(sink));
    if (sentAt) assert.match(title, /last written/i);
  }
  const status = memberships.getByRole('button', { name: statusLabel });
  await status.waitFor();
  await page.evaluate(() => document.fonts.ready);
  assert.equal(await memberships.getByRole('button', { name: /^Remove from segment/ }).count(), 2);

  for (const width of [1440, 1024, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    for (const value of [
      account,
      memberships.getByText(longTag, { exact: true }),
      note,
      note.locator('p'),
    ]) {
      const visible = await value.evaluate((el) => {
        const bounds = el.getBoundingClientRect();
        const panel = el.closest('section')?.getBoundingClientRect();
        return (
          panel &&
          bounds.left >= panel.left &&
          bounds.right <= panel.right + 1 &&
          el.scrollWidth <= el.clientWidth + 1 &&
          el.scrollHeight <= el.clientHeight + 1
        );
      });
      assert(visible, `${value} clipped at ${width}px`);
    }
    const dates = await memberships.getByText(/^entered /).evaluateAll((elements) =>
      elements.map((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        // React renders the prefix and date as separate text nodes on the same line.
        return new Set([...range.getClientRects()].map((rect) => rect.top)).size;
      }),
    );
    assert.deepEqual(
      dates,
      segments.map(() => 1),
      `Entry dates at ${width}px must stay on one line`,
    );
    await status.click();
    await page.getByRole('menuitemradio', { name: statusLabel }).waitFor();
    await page.keyboard.press('Escape');
    await memberships.getByRole('button', { name: '+ Segment', exact: true }).click();
    await memberships.getByRole('option', { name: candidate.name }).waitFor({ state: 'attached' });
    for (const panel of [memberships, destinations]) {
      const bounds = await panel.evaluate((el) => ({
        name: el.dataset.testid,
        width: el.clientWidth,
        content: el.scrollWidth,
      }));
      assert(
        bounds.content <= bounds.width + 1,
        `${bounds.name} at ${width}px overflows (${bounds.content} > ${bounds.width})`,
      );
    }
    await memberships.getByRole('combobox').blur();
    await page.getByRole('button', { name: /^Explain( or split)?$/ }).click();
    const explanation = page.getByRole('dialog', { name: 'Explain identity' });
    const accountLabel = explanation.getByText(longId, { exact: true });
    await accountLabel.waitFor();
    assert(
      await accountLabel.evaluate(
        (el) => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1,
      ),
      `Account ID clipped in Explain at ${width}px`,
    );
    await page.keyboard.press('Escape');
    await explanation.waitFor({ state: 'detached' });
    for (const { farId } of records) {
      const fits = await destinations
        .getByText(farId, { exact: true })
        .evaluate(
          (el) => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1,
        );
      assert(fits, `Destination ID clipped at ${width}px`);
    }
  }
  const profile = page
    .locator('section')
    .filter({ has: page.getByRole('heading', { name: 'Profile', exact: true }) })
    .last();
  await profile.getByRole('button', { name: 'Show HubSpot fields' }).click();
  const view = profile.getByRole('button', { name: 'View all 4 HubSpot fields' });
  await view.waitFor();
  for (const width of [1440, 1024, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    await view.click();
    const sheet = page.getByRole('dialog', { name: 'HubSpot fields' });
    await sheet.getByText('Brand marketing').waitFor();
    for (const panel of [profile, sheet]) {
      const fits = await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1);
      assert(fits, `HubSpot fields overflow at ${width}px`);
      const valueWidth = await panel
        .getByText('Director of Community', { exact: true })
        .evaluate((el) => el.parentElement?.clientWidth ?? 0);
      assert(valueWidth >= 140, `HubSpot title squeezed to ${valueWidth}px at ${width}px`);
    }
    await page.keyboard.press('Escape');
    await sheet.waitFor({ state: 'detached' });
  }
} finally {
  await browser.close();
  server.httpServer.close();
}
