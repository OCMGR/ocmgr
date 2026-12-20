import { screen, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { mountAt } from './render.js';
import { reset, server, setAuth } from './server.js';

beforeEach(() => {
  reset();
});

function nothingSent() {
  server.use(
    http.get('/v1/events/outbox', () =>
      HttpResponse.json({ deliveries: [], nextCursor: null, remoteThrough: null }),
    ),
    http.get('/v1/sinks', () => HttpResponse.json({ sinks: [] })),
  );
}

it('explains Outbox, with steps and guides, before anything is connected', async () => {
  nothingSent();
  mountAt('/outbox');
  const empty = await screen.findByTestId('outbox-empty');
  expect(
    within(empty).getByRole('heading', { name: 'A receipt for everything Datum sends' }),
  ).toBeVisible();
  expect(within(empty).getByRole('link', { name: 'Connect a destination' })).toHaveAttribute(
    'href',
    '/destinations?add=all',
  );
  expect(within(empty).getByRole('link', { name: 'Read the Outbox guide' })).toHaveAttribute(
    'href',
    'https://ocmgr.com/docs/events/outbox',
  );
  expect(within(empty).getAllByRole('listitem')).toHaveLength(3);
  expect(
    within(within(empty).getByRole('navigation', { name: 'Guides' })).getAllByRole('link'),
  ).toHaveLength(4);
});

it('keeps the one-line empty view once a destination exists', async () => {
  nothingSent();
  server.use(
    http.get('/v1/destinations', () =>
      HttpResponse.json({
        configured: true,
        destinations: [{ id: 'd1', type: 'webhook', target: 'https://example.com/hook' }],
      }),
    ),
  );
  mountAt('/outbox');
  expect(await screen.findByText(/No deliveries in this view/)).toBeVisible();
  expect(screen.queryByTestId('outbox-empty')).toBeNull();
});

it('leaves the connect button out for someone who cannot add a destination', async () => {
  nothingSent();
  setAuth({ role: 'member' });
  mountAt('/outbox');
  const empty = await screen.findByTestId('outbox-empty');
  expect(within(empty).queryByRole('link', { name: 'Connect a destination' })).toBeNull();
  expect(within(empty).getByRole('link', { name: 'Read the Outbox guide' })).toBeVisible();
});

it('explains Automations before any run is reported', async () => {
  setAuth({ workflows: true });
  server.use(http.get('/v1/automations', () => HttpResponse.json({ runs: [], nextCursor: null })));
  mountAt('/automations');
  const empty = await screen.findByTestId('automations-empty');
  expect(
    within(empty).getByRole('heading', { name: 'See what happens after the trigger' }),
  ).toBeVisible();
  expect(within(empty).getByRole('link', { name: 'Set up workflow reporting →' })).toHaveAttribute(
    'href',
    'https://ocmgr.com/docs/agents/workflow-reporting',
  );
});

it('keeps the one-line view when a filter matches no run', async () => {
  setAuth({ workflows: true });
  server.use(http.get('/v1/automations', () => HttpResponse.json({ runs: [], nextCursor: null })));
  mountAt('/automations?state=failed');
  expect(await screen.findByText(/No matching runs/)).toBeVisible();
  expect(screen.queryByTestId('automations-empty')).toBeNull();
});

it('keeps the one-line view for someone who sees only their own runs', async () => {
  setAuth({ workflows: true, role: 'member' });
  server.use(http.get('/v1/automations', () => HttpResponse.json({ runs: [], nextCursor: null })));
  mountAt('/automations');
  expect(await screen.findByText(/No matching runs/)).toBeVisible();
  expect(screen.queryByTestId('automations-empty')).toBeNull();
});
