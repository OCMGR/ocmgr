/**
 * Chromium layout check: jsdom cannot measure nested filter overflow.
 * Run after building web: pnpm --filter @ocmgr/web exec tsx scripts/check-segment-layout.ts
 * Synthetic reads isolate layout; live fixture screenshots verify the served screen separately.
 */
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { parseSegmentFilter, SEGMENT_FIELDS, type SegmentFilter } from '@ocmgr/core';
import { chromium } from 'playwright';
import { preview } from 'vite';

const server = await preview({
  root: fileURLToPath(new URL('..', import.meta.url)),
  preview: { host: '127.0.0.1', port: 0, open: false },
});
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/auth/context', (route) =>
    route.fulfill({
      json: {
        signedIn: true,
        methods: { magicLink: true },
        user: { id: 'layout-user', name: 'Layout reviewer', email: 'layout@example.test' },
        workspaces: [{ id: 'layout', name: 'Layout fixture', slug: 'layout', role: 'owner' }],
        activeWorkspaceId: 'layout',
      },
    }),
  );
  await page.route('**/v1/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    const responses: Record<string, unknown> = {
      '/v1/segments/fields': { fields: SEGMENT_FIELDS },
      '/v1/segments': { segments: [], total: 0 },
      '/v1/segments/preview': { count: 0, sample: [] },
      '/v1/tags': { tags: [] },
      '/v1/reports': { reports: [] },
      '/v1/connections': { connections: [] },
      '/v1/stats': { members: { active: 100, community: 100 }, review: { open: 0 } },
    };
    return route.fulfill({ json: responses[path] ?? {} });
  });
  const conditions: SegmentFilter[] = [
    { field: 'contact.company', op: 'contains', value: 'Acme' },
    { field: 'contact.identity_count', op: 'between', value: [1, 3] },
    {
      field: 'activity.count',
      op: 'gte',
      value: 1,
      where: { source: 'github', within_last_days: 30 },
    },
  ];
  for (const condition of conditions) {
    // The condition occupies the last level: three groups reach the four-level limit.
    for (const levels of [2, 3]) {
      let filter = condition;
      for (let depth = 0; depth < levels; depth++)
        filter = depth % 2 ? { any: [filter] } : { all: [filter] };
      parseSegmentFilter(filter);
      const encoded = Buffer.from(JSON.stringify(filter)).toString('base64url');
      await page.goto(`${server.resolvedUrls?.local[0]}segments?open=new&filter=${encoded}`);
      await page.getByTestId('condition-row').waitFor();
      assert.deepEqual(errors, [], 'The editor renders without browser errors');
      const bounds = await page.getByTestId('condition-row').evaluate((row) => {
        const preview = document.querySelector('aside');
        const editor = preview?.previousElementSibling;
        if (!editor || !preview) throw new Error('Editor and preview columns must both exist');
        const editorRect = editor.getBoundingClientRect();
        const previewRect = preview.getBoundingClientRect();
        const controls = [...row.querySelectorAll('input, select, button')].map((control) => {
          const rect = control.getBoundingClientRect();
          return {
            label: control.getAttribute('aria-label') ?? control.textContent,
            left: rect.left,
            right: rect.right,
          };
        });
        const panels = [...document.querySelectorAll('[data-testid="filter-group"]')].map(
          (panel) => {
            const rect = panel.getBoundingClientRect();
            return { right: rect.right, width: panel.clientWidth, scrollWidth: panel.scrollWidth };
          },
        );
        return {
          controls,
          panels,
          left: editorRect.left,
          right: editorRect.right,
          previewLeft: previewRect.left,
        };
      });
      for (const control of bounds.controls) {
        assert(
          control.left >= bounds.left && control.right <= bounds.right,
          `${levels} groups: ${control.label} escapes the editor (${JSON.stringify(bounds)})`,
        );
        assert(control.right <= bounds.previewLeft, `${control.label} overlaps the preview`);
      }
      for (const panel of bounds.panels) {
        assert(
          panel.scrollWidth <= panel.width + 1,
          `${levels} groups: controls overflow their panel`,
        );
      }
      await page.getByRole('button', { name: /^Remove condition:/ }).click();
      assert.equal(await page.getByTestId('condition-row').count(), 0, 'Remove remains usable');
    }
  }
  console.log('PASS: nested filters at three and four levels fit the editor at 1440 × 900.');
} finally {
  await browser.close();
  await new Promise<void>((resolve, reject) =>
    server.httpServer.close((error) => (error ? reject(error) : resolve())),
  );
}
