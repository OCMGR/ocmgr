/**
 * The organization page's phone `⋯` menu opens the same alias and exclusion
 * dialogs as the desktop buttons, and must open them the same way: a fresh
 * alias form rather than the confirm step of an earlier Undo, and neither
 * offered on an organization that is already excluded (desktop shows them
 * only while it is not).
 */
import { screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mountAt } from './render.js';
import { ORGANISATIONS, recorded, reset, server } from './server.js';

const company = {
  ...ORGANISATIONS[0],
  activeMembers90d: 11,
  activeMembersPrev90d: 6,
  activeTrend12w: [1, 2, 3],
  teamExcluded: 0,
  aliases: ['domain:lattice.io'],
  people: [],
};

beforeEach(() => {
  reset();
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(max-width: 767px)',
    media: query,
    addEventListener() {},
    removeEventListener() {},
  }));
});
afterEach(() => vi.unstubAllGlobals());

it('opens a fresh alias form from the phone menu after an alias removal was undone', async () => {
  server.use(
    http.get('/v1/organisations/:id', () => HttpResponse.json(company)),
    http.post('/v1/organisations/aliases/remove', () => HttpResponse.json({ changed: true })),
    http.post('/v1/organisations/aliases', () => HttpResponse.json({ changed: true })),
  );
  const { user } = mountAt('/organisations/domain:lattice.com');
  await user.click(await screen.findByRole('button', { name: 'Organization actions' }));
  await user.click(screen.getByRole('menuitemradio', { name: 'Alias…' }));
  const dialog = await screen.findByRole('dialog', { name: 'Alias to Lattice' });
  await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Remove' })).toBeEnabled());
  await user.click(within(dialog).getByRole('button', { name: 'Remove' }));
  // A CRM sink is connected, so removing asks first.
  await user.click(within(dialog).getByRole('button', { name: 'Remove alias' }));
  await user.click(await screen.findByRole('button', { name: 'Undo' }));
  // Undoing a removal reopens the dialog on its confirm step, as on desktop.
  expect(
    await screen.findByText('domain:lattice.io will count as Lattice.', { exact: false }),
  ).toBeVisible();
  await user.keyboard('{Escape}');
  expect(screen.queryByRole('dialog', { name: 'Alias to Lattice' })).toBeNull();

  await user.click(screen.getByRole('button', { name: 'Organization actions' }));
  await user.click(screen.getByRole('menuitemradio', { name: 'Alias…' }));
  const fresh = await screen.findByRole('dialog', { name: 'Alias to Lattice' });
  expect(within(fresh).queryByRole('button', { name: 'Alias company' })).toBeNull();
  expect(within(fresh).queryByText(/will count as Lattice/)).toBeNull();
  expect(
    recorded.filter((r) => r.method === 'POST' && r.path === '/v1/organisations/aliases'),
  ).toHaveLength(0);
});

it('offers neither alias nor exclusion in the phone menu once the organization is excluded', async () => {
  server.use(
    http.get('/v1/organisations/:id', () =>
      HttpResponse.json({
        ...company,
        exclusion: {
          excludedAt: '2026-10-22T10:00:00Z',
          excludedBy: { type: 'user', id: 'u1' },
          reason: 'Agency',
        },
      }),
    ),
  );
  const { user } = mountAt('/organisations/domain:lattice.com');
  await screen.findByText('Agency');
  await user.click(screen.getByRole('button', { name: 'Organization actions' }));
  const menu = screen.getByRole('menu');
  expect(within(menu).getByRole('menuitemradio', { name: 'Include team' })).toBeVisible();
  expect(within(menu).queryByRole('menuitemradio', { name: 'Alias…' })).toBeNull();
  expect(within(menu).queryByRole('menuitemradio', { name: 'Not an organization…' })).toBeNull();
});
