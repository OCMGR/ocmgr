/**
 * The decided lists are a record, not a queue.
 *
 * `/review?status=accepted` and `?status=rejected` used to read "12 pairs
 * waiting · oldest waiting 9 days" and "12 left": the open queue's words over
 * a list of pairs somebody has already answered (launch QA finding 10).
 */
import { screen, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { mountAt } from './render.js';
import { ITEMS, reset, server } from './server.js';

beforeEach(() => {
  reset();
});

function queueOf(total: number) {
  server.use(
    http.get('*/v1/review', () =>
      HttpResponse.json({
        items: total === 0 ? [] : ITEMS.slice(0, 2),
        total,
        oldestOpenAt: '2026-01-01T00:00:00Z',
        statusCounts: {},
      }),
    ),
  );
}

it.each([
  ['accepted', '12 pairs decided the same person'],
  ['rejected', '12 pairs decided not the same'],
] as const)('counts the %s list in its own words', async (status, words) => {
  queueOf(12);
  mountAt(`/review?status=${status}`);
  await waitFor(() => expect(screen.getByTestId('page-summary')).toHaveTextContent(words));
  const summary = screen.getByTestId('page-summary').textContent ?? '';
  expect(summary).not.toMatch(/waiting/);
  // The footer under the list says the same, and nothing is "left".
  expect(await screen.findAllByText(new RegExp(`^${words}`))).toHaveLength(2);
  expect(screen.queryByText(/\d+ left/)).toBeNull();
});

it('says an empty decided list is empty, not that nothing is waiting', async () => {
  queueOf(0);
  mountAt('/review?status=rejected');
  await waitFor(() =>
    expect(screen.getByTestId('page-summary')).toHaveTextContent('No pairs decided not the same.'),
  );
  expect(screen.queryByText('Nothing waiting.')).toBeNull();
});

it('keeps the open queue’s words for the open queue', async () => {
  queueOf(12);
  mountAt('/review');
  await waitFor(() =>
    expect(screen.getByTestId('page-summary')).toHaveTextContent(
      /^12 pairs waiting.*oldest waiting \d+ days$/,
    ),
  );
  expect(await screen.findByText(/^12 left/)).toBeVisible();
});
