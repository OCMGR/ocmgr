import { fireEvent, screen, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { expect, it } from 'vitest';
import { mountAt } from './render.js';
import { MEMBER, recorded, server } from './server.js';

it('shows actual provider status and dated attribution on a member', async () => {
  server.use(
    http.get('/v1/enrichment/usage', () =>
      HttpResponse.json({
        month: '2026-09',
        providers: [
          {
            provider: 'pdl',
            connectionId: 'enrichment-pdl',
            hasKey: true,
            calls: 1,
            cap: 25,
            remaining: 24,
          },
        ],
      }),
    ),
    http.get('/v1/members/:id', () =>
      HttpResponse.json({
        ...MEMBER,
        provenance: [
          {
            field: 'title',
            value: ['Developer Advocate'],
            sentence: 'People Data Labs · 2026-09-11',
          },
        ],
      }),
    ),
  );
  const { user } = mountAt('/members/mem-1');
  expect(await screen.findByRole('button', { name: 'Enrich now' })).toBeInTheDocument();
  await user.click(await screen.findByText('Profile sources'));
  expect(await screen.findByText('People Data Labs · 2026-09-11')).toBeInTheDocument();
  expect(screen.queryByText(/No provider connected/)).not.toBeInTheDocument();
});

/*
 * `enrichment_caps` replaces all three caps. Read the stored values first,
 * or editing one cap could save zeros over the other providers' caps and
 * switch them off.
 */
it('does not offer caps for editing until the stored caps are read', async () => {
  server.use(
    http.get('/v1/settings', () =>
      HttpResponse.json({ error: { code: 'INTERNAL', message: 'down' } }, { status: 500 }),
    ),
    http.get('/v1/enrichment/usage', () =>
      HttpResponse.json({
        month: '2026-09',
        providers: [
          {
            provider: 'pdl',
            connectionId: 'enrichment-pdl',
            hasKey: true,
            calls: 0,
            cap: 40,
            remaining: 40,
          },
          {
            provider: 'apollo',
            connectionId: 'enrichment-apollo',
            hasKey: true,
            calls: 0,
            cap: 60,
            remaining: 60,
          },
        ],
      }),
    ),
  );
  mountAt('/settings?section=enrichment');
  expect(await screen.findByText('Could not read the stored caps.')).toBeVisible();
  expect(screen.getByRole('spinbutton', { name: 'pdl monthly cap' })).toBeDisabled();
  expect(screen.getByRole('spinbutton', { name: 'apollo monthly cap' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Save caps' })).toBeDisabled();
});

it('shows provider presence and saves explicit owner caps', async () => {
  server.use(
    http.get('/v1/events', () => HttpResponse.json({ events: [], total: 0, limit: 5 })),
    http.get('/v1/enrichment/usage', () =>
      HttpResponse.json({
        month: '2026-09',
        providers: [
          {
            provider: 'pdl',
            connectionId: 'enrichment-pdl',
            hasKey: true,
            calls: 0,
            cap: 0,
            remaining: 0,
          },
          { provider: 'apollo', connectionId: null, hasKey: false, calls: 0, cap: 0, remaining: 0 },
          { provider: 'mcp', connectionId: null, hasKey: false, calls: 0, cap: 0, remaining: 0 },
        ],
      }),
    ),
  );
  const { user } = mountAt('/settings?section=enrichment');
  // A provider with no key cannot be given a cap: the row reads as off and
  // points at where a key is connected.
  const apollo = await screen.findByRole('spinbutton', { name: 'apollo monthly cap' });
  expect(apollo).toBeDisabled();
  expect(screen.getAllByRole('link', { name: 'Connect one' })[0]).toHaveAttribute(
    'href',
    '/sources/connect/enrichment',
  );
  const cap = await screen.findByRole('spinbutton', { name: 'pdl monthly cap' });
  expect(cap).toHaveValue(0);
  expect(screen.getAllByText(/No key connected/)).toHaveLength(2);
  expect(screen.getByText(/Key stored/)).toBeVisible();
  fireEvent.change(cap, { target: { value: '25' } });
  await user.click(screen.getByRole('button', { name: 'Save caps' }));
  await waitFor(() =>
    expect(recorded.find((r) => r.method === 'PATCH' && r.path === '/v1/settings')?.body).toEqual({
      enrichment_caps: { pdl: 25, apollo: 0, mcp: 0 },
    }),
  );
});
