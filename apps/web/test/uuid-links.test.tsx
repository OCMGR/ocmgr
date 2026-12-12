import { screen, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { mountAt } from './render.js';
import { ITEMS, reset, server } from './server.js';

beforeEach(reset);
const id = 'abcdefab-1234-4567-89ab-abcdefabcdef';

it('canonicalizes a member UUID before merge selection excludes that member', async () => {
  const { router } = mountAt(`/members/${id.toUpperCase()}`);
  await waitFor(() => expect(router.state.matches.at(-1)?.params).toMatchObject({ id }));
});

it.each([
  ['/reports', 'open'],
  ['/sources', 'connected'],
  ['/review', 'item'],
] as const)('%s canonicalizes the UUID in %s', async (path, key) => {
  const { router } = mountAt(`${path}?${key}=${id.toUpperCase()}`);
  await waitFor(() => expect(router.state.matches.at(-1)?.search).toMatchObject({ [key]: id }));
});

it.each([
  ['/reports', 'open', 'MixedCaseReport'],
  ['/sources', 'connected', 'MixedCaseSource'],
  ['/review', 'item', 'MixedCaseItem'],
] as const)('%s preserves non-UUID %s references', async (path, key, value) => {
  const { router } = mountAt(`${path}?${key}=${value}`);
  await waitFor(() => expect(router.state.matches.at(-1)?.search).toMatchObject({ [key]: value }));
});

/* Legacy `?open=` links redirect to the source page. */
it.each([
  [id.toUpperCase(), id],
  ['MixedCaseSource', 'MixedCaseSource'],
])('/sources?open=%s lands on the page for %s', async (given, expected) => {
  const { router } = mountAt(`/sources?open=${given}`);
  await waitFor(() => expect(router.state.location.pathname).toBe(`/sources/${expected}`));
  expect(router.state.matches.at(-1)?.params).toMatchObject({ id: expected });
});

it('an uppercase review deep link selects its pair instead of the first pair', async () => {
  server.use(
    http.get('/v1/review', () =>
      HttpResponse.json({
        items: [ITEMS[0], { ...ITEMS[1], id }],
        total: 2,
        statusCounts: {},
      }),
    ),
  );
  mountAt(`/review?item=${id.toUpperCase()}`);
  await screen.findByTestId('queue-scroller');
  await waitFor(() =>
    expect(
      screen.getByTestId('queue-scroller').querySelector('[aria-current="true"]'),
    ).toHaveAttribute('id', `queue-${id}`),
  );
});
