/**
 * Phone bulk bars. The tab bar (or a screen's action bar) is fixed to the
 * bottom of a phone screen, so a selection bar fixed `bottom-6` sits under it:
 * the person ticks a row and the actions for it are hidden behind the tabs.
 * Every floating bar lifts itself by the measured bottom-bar height on phones,
 * as the toast stack does (#568).
 */
import { screen, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountAt } from './render.js';
import { reset, server } from './server.js';

const ABOVE_PHONE_BARS = 'max-md:bottom-[calc(var(--mobile-bottom-bar-h,0px)+12px)]';

beforeEach(() => {
  reset();
  localStorage.clear();
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(max-width: 767px)',
    media: query,
    addEventListener() {},
    removeEventListener() {},
  }));
});
afterEach(() => vi.unstubAllGlobals());

describe('phone bulk bars', () => {
  it('shows activity row checkboxes without hover and lifts the activity bulk bar above the tabs', async () => {
    server.use(
      http.get('/v1/activity', () =>
        HttpResponse.json({
          events: [
            {
              id: 'one',
              ref: 'one',
              memberId: 'm1',
              identityId: 'i1',
              actor: 'github:ada',
              source: 'github',
              type: 'issue',
              occurredAt: '2026-09-24T00:00:00Z',
              tags: [],
            },
          ],
          limit: 25,
        }),
      ),
    );
    const { user } = mountAt('/activity');
    const checkbox = await screen.findByRole('checkbox', { name: 'Select activity one' });
    // A touch screen has no hover: the box must not depend on it to be seen.
    expect(checkbox).toHaveClass('[@media(hover:none)]:opacity-100');
    await user.click(checkbox);
    const bar = screen.getByRole('region', { name: 'Bulk actions' });
    expect(bar).toHaveClass(ABOVE_PHONE_BARS, 'bottom-6');
    expect(await screen.findByRole('navigation', { name: 'Phone navigation' })).toBeVisible();
  });

  it('lifts the member selection bar above the phone bars on a segment', async () => {
    const { user } = mountAt('/segments?open=seg-1');
    await user.click(await screen.findByRole('checkbox', { name: 'Select Priya Raghunathan' }));
    const bar = screen.getByRole('region', { name: 'Bulk actions' });
    expect(within(bar).getByTestId('selection-count')).toHaveTextContent('1 selected');
    expect(bar).toHaveClass(ABOVE_PHONE_BARS, 'bottom-[76px]');
  });
});
