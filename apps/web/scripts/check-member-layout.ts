/** After building web, run pnpm --filter @ocmgr/web exec tsx scripts/check-member-layout.ts. */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { preview } from 'vite';
import { MEMBER, MEMBER_REVIEW, SEGMENTS, SETTINGS, STATS } from '../test/server.js';

const segments = [
  { ...MEMBER.segments[1], name: 'Activity sink test — Cedar only — 2026-11-10' },
  { ...MEMBER.segments[0], name: 'Filter'.repeat(20) },
  { id: 'both', name: 'Long'.repeat(25), kind: 'both', enteredAt: MEMBER.segments[0]?.enteredAt },
  { id: 'short', name: 'Champions', kind: 'filter', enteredAt: MEMBER.segments[0]?.enteredAt },
];
const records = [
  {
    sinkId: 'crm',
    sink: 'Synthetic Cedar — analytics — Nov 10',
    farId: '12345678-1234-1234-1234-123456789012',
  },
  { sinkId: 'other', sink: 'Destination'.repeat(10), farId: 'id'.repeat(50) },
  { sinkId: 'short', sink: 'CRM', farId: '4207' },
];
const responses: Record<string, unknown> = {
  '/auth/context': {
    signedIn: true,
    methods: { magicLink: true },
    user: { id: 'layout-user', name: 'Layout reviewer', email: 'layout@example.test' },
    workspaces: [{ id: 'layout', name: 'Layout fixture', slug: 'layout', role: 'owner' }],
    activeWorkspaceId: 'layout',
  },
  '/v1/members/mem-1': { ...MEMBER, segments },
  '/v1/members/mem-1/review': MEMBER_REVIEW,
  '/v1/members/mem-1/explain': { links: [], identities: MEMBER.identities },
  '/v1/segments': { segments: [...SEGMENTS, { id: 'new', name: 'Candidate'.repeat(20) }] },
  '/v1/sink-deliveries': { records, deliveries: [], total: 0 },
  '/v1/connections': { connections: [] },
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
  '/v1/notes': { notes: [] },
  '/v1/activity': { events: [], total: 0 },
};
const server = await preview({
  build: { outDir: process.argv[2] ?? 'dist' },
  preview: { host: '127.0.0.1', port: 0, open: false },
});
const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL ?? 'chromium' });
try {
  const page = await browser.newPage();
  await page.route(/\/(auth|v1)\//, (route) => {
    const path = new URL(route.request().url()).pathname;
    return route.fulfill({ json: responses[path] ?? {} });
  });
  await page.goto(`${server.resolvedUrls?.local[0]}members/mem-1`);
  const memberships = page.getByTestId('member-segments');
  const destinations = page.getByTestId('member-sinks');
  await destinations.waitFor();
  await memberships.getByText('Contacted').waitFor();
  await page.evaluate(() => document.fonts.ready);

  for (const width of [1440, 1024, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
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
    await memberships.getByRole('button', { name: '+ segment', exact: true }).click();
    await memberships.getByRole('combobox').waitFor();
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
    for (const { farId } of records) {
      const fits = await destinations
        .getByText(farId, { exact: true })
        .evaluate(
          (el) => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1,
        );
      assert(fits, `Destination ID clipped at ${width}px`);
    }
  }
} finally {
  await browser.close();
  server.httpServer.close();
}
