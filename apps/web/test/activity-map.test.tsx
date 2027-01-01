/**
 * The map's coastlines are an asset, not a bundle.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { screen, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Stats } from '../src/api/client.js';
import { mountAt } from './render.js';
import { reset, STATS, server, WORLD_RINGS } from './server.js';

const here = dirname(fileURLToPath(import.meta.url));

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

describe('the activity map', () => {
  it('draws its outlines from the fetched world asset, once', async () => {
    let fetched = 0;
    server.use(
      http.get('/v1/stats', () => HttpResponse.json({ ...STATS, pulse: pulse() })),
      http.get(/world[^/]*\.json$/, () => {
        fetched++;
        return HttpResponse.json(WORLD_RINGS);
      }),
    );
    mountAt('/reports');
    const map = await screen.findByRole('img', { name: /Approximate areas of recent member/ });
    await waitFor(() => expect(map.querySelectorAll('path').length).toBeGreaterThan(0));
    const drawn = map.querySelector('path')?.getAttribute('d') ?? '';
    // Both rings, closed, in SVG's y-down coordinates: -10,50 becomes M-10,-50.
    expect(drawn).toBe('M-10,-50L2,-50L2,-60L-10,-60ZM100,10L140,10L140,40Z');
    // Four copies of the world are drawn for the wrap; one request answers them.
    expect(fetched).toBe(1);
  });

  // The unreachable-asset case is `activity-map-offline.test.tsx`: the promise
  // is memoised for the life of the module, which is the point of it, so a
  // second test in this file would be handed the first one's answer.

  it('combines shared coordinates after applying the city threshold and keeps the list separate', async () => {
    const locations = [
      ['Mainz', 8, 3],
      ['Wiesbaden', 8, 4],
      ['Mannheim', 8, 2],
      ['Berlin', 13, 7],
    ] as const;
    const snapshot = pulse();
    snapshot.activeMembers = snapshot.mappedMembers = snapshot.events = 16;
    snapshot.locations = locations.map(([label, longitude, members]) => ({
      key: label,
      label,
      longitude,
      latitude: label === 'Berlin' ? 52 : 50,
      members,
      country: 'DE',
      precision: 'city',
    }));
    server.use(http.get('/v1/stats', () => HttpResponse.json({ ...STATS, pulse: snapshot })));
    const { user } = mountAt('/reports');
    const map = await screen.findByRole('img', { name: /Approximate areas of recent member/ });
    await waitFor(() => expect(map).toHaveTextContent('Mainz'));
    const points = map.querySelectorAll('g');
    expect(points).toHaveLength(2);
    const shared = [...points].find((point) => point.textContent?.includes('Mainz'));
    expect(shared).toHaveTextContent('7 active members across 2 areas');
    expect(shared).toHaveTextContent('Wiesbaden');
    expect(map).not.toHaveTextContent('Mannheim');
    const radii = [...points].map((point) => point.querySelector('circle')?.getAttribute('r'));
    expect(radii[0]).toEqual(radii[1]);
    await user.click(screen.getByText('View locations and member counts'));
    const list = screen.getByRole('list', { name: 'Mapped locations' });
    expect(list).toHaveTextContent('Mainz: 3 active members');
    expect(list).toHaveTextContent('Wiesbaden: 4 active members');
    expect(list).not.toHaveTextContent('Mannheim');
  });

  it('imports the rings as a URL, so they never re-enter the bundle', () => {
    // `?url` emits a hashed asset that `ocmgr serve` caches for a year. A plain
    // `import world from './world.json'` puts ten thousand coordinates into a
    // lazy chunk that is rehashed whenever any sibling changes.
    const source = readFileSync(join(here, '../src/ui/ActivityMap.tsx'), 'utf8');
    expect(source).toContain("import worldUrl from '../lib/world.json?url'");
    expect(source).not.toMatch(/from '\.\.\/lib\/world\.json'/);
  });

  it('will not draw a dot for one person, and no longer narrates the fold', async () => {
    server.use(
      http.get('/v1/stats', () =>
        HttpResponse.json({
          ...STATS,
          pulse: {
            ...pulse(),
            activeMembers: 9,
            mappedMembers: 9,
            countries: 3,
            locations: [
              {
                key: 'city:GB:london:51:0',
                label: 'London area, GB',
                country: 'GB',
                latitude: 51,
                longitude: 0,
                precision: 'city',
                members: 6,
              },
              {
                key: 'city:DE:munich:48:11',
                label: 'Munich area, DE',
                country: 'DE',
                latitude: 48,
                longitude: 11,
                precision: 'city',
                members: 1,
              },
              {
                key: 'country:DE',
                label: 'Germany',
                country: 'DE',
                latitude: 51,
                longitude: 10,
                precision: 'country',
                members: 1,
              },
              {
                key: 'city:AU:sydney:-33:151',
                label: 'Sydney area, AU',
                country: 'AU',
                latitude: -33,
                longitude: 151,
                precision: 'city',
                members: 1,
              },
            ],
          },
        }),
      ),
    );
    const { user } = mountAt('/reports');
    await user.click(await screen.findByText('View locations and member counts'));
    expect(screen.getByRole('region', { name: 'Member activity map' }).textContent).not.toContain(
      'fewer than',
    );
    expect(screen.queryByText(/active members mapped/)).toBeNull();
    const list = screen.getByRole('list', { name: 'Mapped locations' });
    // Munich's one member is inside Germany's two; Sydney's one is nowhere.
    expect(list).toHaveTextContent('London area, GB: 6 active members');
    expect(list).toHaveTextContent('Germany: 2 active members');
    expect(list.textContent).not.toContain('Munich');
    expect(list.textContent).not.toContain('Sydney');
  });
});
