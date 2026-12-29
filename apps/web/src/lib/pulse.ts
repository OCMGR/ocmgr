import type { Connection } from '../api/client.js';

/** Smallest longitude arc, so Tokyo + California fit across the Pacific. */
export function activityBounds(points: readonly { latitude: number; longitude: number }[]) {
  if (points.length === 0) return { x: -180, y: -80, width: 360, height: 160, centre: 0 };
  const lons = [...new Set(points.map((p) => ((p.longitude % 360) + 360) % 360))].sort(
    (a, b) => a - b,
  );
  let gap = -1;
  let start = lons[0] ?? 0;
  for (let i = 0; i < lons.length; i++) {
    const here = lons[i] ?? 0;
    const next = lons[(i + 1) % lons.length] ?? 0;
    const distance = (i === lons.length - 1 ? next + 360 : next) - here;
    if (distance > gap) {
      gap = distance;
      start = next;
    }
  }
  const centre = start + (360 - gap) / 2;
  const latitudes = points.map((p) => p.latitude);
  const lo = Math.min(...latitudes),
    hi = Math.max(...latitudes);
  let width = Math.min(360, Math.max(40, (360 - gap) * 1.35));
  let height = Math.min(180, Math.max(24, (hi - lo) * 1.4));
  width = Math.min(360, Math.max(width, height * 2.25));
  height = Math.max(height, width / 2.25);
  const cy = Math.max(-90 + height / 2, Math.min(90 - height / 2, (hi + lo) / 2));
  return { x: centre - width / 2, y: -cy - height / 2, width, height, centre };
}
export const nearLongitude = (longitude: number, centre: number) =>
  longitude + Math.round((centre - longitude) / 360) * 360;
export function windowLabel(minutes: number): string {
  if (minutes < 60) return `${minutes} minutes`;
  if (minutes < 1440) return `${minutes / 60} hours`;
  const days = minutes / 1440;
  return `${days} ${days === 1 ? 'day' : 'days'}`;
}

/** Connection recipes and fixture adapters can emit a different identity source. */
export function connectionActivitySource({
  kind,
  source,
}: Pick<Connection, 'kind' | 'source'>): string {
  // Tightknit and Slack workflows are stored as `generic` under kinds of their own.
  if (source !== undefined) return source;
  if (kind.startsWith('piece:')) return 'generic';
  if (kind === 'slack-export') return 'slack';
  return kind.replace(/^fixture-/, '');
}

/**
 * A city area needs three active members before it is a dot of its own.
 *
 * The Pulse map aggregates `location_city`/`location_country` profile
 * observations to gazetteer areas, and on a small community that leaves cities
 * with a single member: no name is attached and the coordinates are rounded to
 * whole degrees, but "one active member in Munich" is a sentence about a
 * person when the community has four people in Germany, and "reads are minimal
 * by default" is the standing rule. Three is the smallest floor
 * at which a dot cannot be one person or one pair; `https://ocmgr.com/docs/activity/presence-imports` carries
 * the decision.
 *
 * Folding is the *display* rule. `/v1/stats?pulse=true` still returns the areas
 * as counted, and the same authenticated reader can see a member's city through
 * `get_member --fields profile`, so this is about what a screen-shared
 * dashboard shows over somebody's shoulder rather than about access.
 */
export const LOCATION_FLOOR = 3;

export interface MappedArea {
  key: string;
  country: string;
  members: number;
  precision: 'city' | 'country';
}

/**
 * Small city areas merge into their country's dot, and are withheld when there
 * is none.
 *
 * A country dot exists only when somebody's profile named a country and no
 * city, so most small cities have nothing to merge into — and inventing a
 * position for them would be inventing geography. Withheld is then the honest
 * answer, and the count of what was withheld is reported rather than quietly
 * dropped: a map that is missing members should say how many.
 */
export function applyLocationFloor<T extends MappedArea>(
  areas: readonly T[],
  floor: number = LOCATION_FLOOR,
): { areas: T[]; merged: number; withheld: number } {
  const kept = new Map<string, T>();
  for (const area of areas)
    if (area.precision !== 'city' || area.members >= floor) kept.set(area.key, { ...area });
  let merged = 0;
  let withheld = 0;
  for (const area of areas) {
    if (area.precision !== 'city' || area.members >= floor) continue;
    const country = [...kept.values()].find(
      (candidate) => candidate.precision === 'country' && candidate.country === area.country,
    );
    if (country === undefined) {
      withheld += 1;
      continue;
    }
    merged += 1;
    kept.set(country.key, { ...country, members: country.members + area.members });
  }
  return {
    areas: [...kept.values()].sort((a, b) => b.members - a.members || a.key.localeCompare(b.key)),
    merged,
    withheld,
  };
}
