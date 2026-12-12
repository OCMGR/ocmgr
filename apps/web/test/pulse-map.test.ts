import { describe, expect, it } from 'vitest';
import {
  activityBounds,
  applyLocationFloor,
  LOCATION_FLOOR,
  nearLongitude,
} from '../src/lib/pulse.js';

describe('activity map extent', () => {
  it('zooms to a local community while keeping the area broad', () => {
    const bounds = activityBounds([
      { latitude: 52, longitude: 0 },
      { latitude: 49, longitude: 2 },
    ]);
    expect(bounds.width).toBeLessThan(70);
    expect(bounds.height).toBeGreaterThanOrEqual(24);
    expect(bounds.x).toBeLessThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeGreaterThanOrEqual(2);
  });
  it('fits both sides of the date line instead of showing the whole world', () => {
    const points = [
      { latitude: -17, longitude: 178 },
      { latitude: -14, longitude: -172 },
    ];
    const bounds = activityBounds(points);
    expect(bounds.width).toBeLessThan(70);
    for (const p of points) {
      const x = nearLongitude(p.longitude, bounds.centre);
      expect(x).toBeGreaterThan(bounds.x);
      expect(x).toBeLessThan(bounds.x + bounds.width);
    }
  });
  it('has a stable world fallback for unknown locations and fits widely spread activity', () => {
    expect(activityBounds([])).toMatchObject({ width: 360, height: 160 });
    const points = [
      { latitude: 52, longitude: 0 },
      { latitude: -34, longitude: 151 },
      { latitude: 38, longitude: -122 },
    ];
    const b = activityBounds(points);
    for (const p of points) {
      expect(nearLongitude(p.longitude, b.centre)).toBeGreaterThanOrEqual(b.x);
      expect(nearLongitude(p.longitude, b.centre)).toBeLessThanOrEqual(b.x + b.width);
      expect(-p.latitude).toBeGreaterThanOrEqual(b.y);
      expect(-p.latitude).toBeLessThanOrEqual(b.y + b.height);
    }
  });
  it('keeps polar activity inside the view even when latitude span exceeds 160 degrees', () => {
    const points = [
      { latitude: 83, longitude: -62 },
      { latitude: -78, longitude: 167 },
    ];
    const bounds = activityBounds(points);
    for (const p of points) {
      expect(-p.latitude).toBeGreaterThan(bounds.y);
      expect(-p.latitude).toBeLessThan(bounds.y + bounds.height);
    }
    expect(bounds.width).toBeLessThanOrEqual(360);
  });
});

const area = (
  key: string,
  country: string,
  members: number,
  precision: 'city' | 'country' = 'city',
) => ({ key, country, members, precision });

describe('the map’s k-anonymity floor', () => {
  it('is three, and leaves an area that reaches it alone', () => {
    expect(LOCATION_FLOOR).toBe(3);
    const areas = [area('city:DE:munich', 'DE', 3), area('city:GB:london', 'GB', 12)];
    expect(applyLocationFloor(areas)).toEqual({ areas: expect.any(Array), merged: 0, withheld: 0 });
    expect(applyLocationFloor(areas).areas.map((a) => a.key)).toEqual([
      'city:GB:london',
      'city:DE:munich',
    ]);
  });

  it('folds a city under the floor into its country’s dot, members and all', () => {
    const { areas, merged, withheld } = applyLocationFloor([
      area('city:DE:munich', 'DE', 1),
      area('city:DE:berlin', 'DE', 2),
      area('country:DE', 'DE', 4, 'country'),
    ]);
    expect(merged).toBe(2);
    expect(withheld).toBe(0);
    // Nobody is lost in the fold: one Munich and two Berliners join the four.
    expect(areas).toEqual([area('country:DE', 'DE', 7, 'country')]);
  });

  it('withholds a small city that has no country dot to join, rather than inventing one', () => {
    const { areas, merged, withheld } = applyLocationFloor([
      area('city:AU:sydney', 'AU', 1),
      area('city:GB:london', 'GB', 9),
    ]);
    expect({ merged, withheld }).toEqual({ merged: 0, withheld: 1 });
    // Placing it at a country's centre would be inventing a location for one
    // person out of a gazetteer this side of the wire does not have.
    expect(areas.map((a) => a.key)).toEqual(['city:GB:london']);
  });

  it('does not fold country dots: a country is already the coarser answer', () => {
    const { areas, merged, withheld } = applyLocationFloor([
      area('country:IS', 'IS', 1, 'country'),
    ]);
    expect({ merged, withheld }).toEqual({ merged: 0, withheld: 0 });
    expect(areas).toHaveLength(1);
  });
});
