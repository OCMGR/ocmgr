/**
 * The map with its asset unreachable — its own file, because the fetch is
 * memoised for the life of the module and a successful one in the same file
 * would answer this test too.
 */
import { screen, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Stats } from '../src/api/client.js';
import { mountAt } from './render.js';
import { reset, STATS, server } from './server.js';

const pulse = (): NonNullable<Stats['pulse']> => ({
  asOf: new Date().toISOString(),
  since: new Date(Date.now() - 3600_000).toISOString(),
  windowMinutes: 60,
  activeMembers: 4,
  events: 4,
  previousEvents: 0,
  mappedMembers: 4,
  countries: 1,
  histogram: [...Array<number>(29).fill(0), 4],
  sources: [],
  locations: [
    {
      key: 'city:GB:london:51:0',
      label: 'London area, GB',
      country: 'GB',
      latitude: 51,
      longitude: 0,
      precision: 'city',
      members: 4,
    },
  ],
  recentEvents: [],
});

beforeEach(() => reset());

describe('the activity map with no world', () => {
  it('still plots members when the asset cannot be fetched', async () => {
    server.use(
      http.get('/v1/stats', () => HttpResponse.json({ ...STATS, pulse: pulse() })),
      http.get(/world[^/]*\.json$/, () => HttpResponse.error()),
    );
    mountAt('/reports');
    const map = await screen.findByRole('img', { name: /Approximate areas of recent member/ });
    // No coastlines, but the dots and their counts are the answer to the
    // question the panel asks, and an unreachable decoration must not take
    // Home's figures down with it.
    await waitFor(() => expect(map.querySelectorAll('circle').length).toBeGreaterThan(0));
    expect(map.querySelector('path')?.getAttribute('d')).toBe('');
    expect(await screen.findByText('View locations and member counts')).toBeVisible();
  });
});
