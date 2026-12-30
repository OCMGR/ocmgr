import { screen, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { mountAt } from './render.js';
import { recorded, reset, server } from './server.js';

beforeEach(reset);
it('offers one owner opt-out and sends the boolean without provider or cap fields', async () => {
  let enabled = true;
  server.use(
    http.get('*/v1/settings', () =>
      HttpResponse.json({
        judgmentEnabled: enabled,
        toneEvaluatedAt: null,
        teamDomains: [],
        replySlaHours: 4,
        teamTag: 'team',
        enrichmentCaps: { pdl: 0, apollo: 0, mcp: 0 },
        eventsIncludePersonalData: false,
      }),
    ),
    http.patch('*/v1/settings', async ({ request }) => {
      const body = await request.json();
      expect(body).toEqual({
        judgment: { enabled: false },
        expected: { judgment: { enabled: true } },
      });
      enabled = false;
      return HttpResponse.json({ judgmentEnabled: false });
    }),
    http.get('*/v1/usage', () =>
      HttpResponse.json({
        judgment: { provider: 'jev', calls: 12, refunded: 2, cap: 20000 },
        tone: { provider: 'jev', calls: 6, refunded: 1, cap: 20000 },
      }),
    ),
  );
  const { user } = mountAt('/settings?section=matching');
  const toggle = await screen.findByRole('checkbox', { name: 'Allow judgment and thread tone' });
  expect(toggle).toBeChecked();
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(screen.queryByRole('spinbutton')).toBeNull();
  await user.click(toggle);
  await user.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(enabled).toBe(false));
  // Saving says so, and the page says judgment never merges anyone.
  expect(await screen.findByText('Saved. Judgment and thread tone are off.')).toBeVisible();
  expect(screen.getByText(/never merges anyone/)).toBeVisible();
  expect(recorded.some((r) => r.path.includes('connections') && r.method === 'POST')).toBe(false);
});
