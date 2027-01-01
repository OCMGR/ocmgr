import { use, useId, useMemo } from 'react';
import type { Stats } from '../api/client.js';
import { counted } from '../lib/counted.js';
import { activityBounds, applyLocationFloor, LOCATION_FLOOR, nearLongitude } from '../lib/pulse.js';
// Natural Earth public-domain boundaries. No external tile requests or device coordinates.
import worldUrl from '../lib/world.json?url';
import { Disclosure } from './Disclosure.js';

type Location = NonNullable<Stats['pulse']>['locations'][number];
type Ring = [number, number][];

// Different areas can share whole-degree coordinates. Group only the areas
// that survived the display threshold, at their final wrapped positions.
function mapMarkers(areas: readonly Location[], centre: number) {
  const markers = new Map<
    string,
    { key: string; x: number; y: number; members: number; areas: Location[] }
  >();
  for (const area of areas) {
    const x = nearLongitude(area.longitude, centre);
    const y = -area.latitude;
    const key = `${x},${y}`;
    const marker = markers.get(key) ?? { key, x, y, members: 0, areas: [] };
    marker.members += area.members;
    marker.areas.push(area);
    markers.set(key, marker);
  }
  return [...markers.values()];
}

function markerTitle(areas: Location[], members: number) {
  const lines = areas.map(
    (area) =>
      `${area.label}: ${counted(area.members, 'active member')} · Approximate ${area.precision} location`,
  );
  if (areas.length > 1)
    lines.unshift(`${counted(members, 'active member')} across ${counted(areas.length, 'area')}`);
  return lines.join('\n');
}

/**
 * Fetch the rings as a separate hashed asset. Inlining ten thousand
 * coordinates would bloat the lazy JavaScript chunk and tie their cache to
 * unrelated code changes. `?url` lets `ocmgr serve` cache the coastlines
 * `immutable` for a year without JavaScript parsing. The file is minified
 * because the static mount serves it without compression.
 *
 * One promise for the life of the tab, resolved through `use()`, keeps the
 * map behind Home's "Loading map…" until the outlines arrive. A failure
 * resolves to no outlines: dots on a blank field still show where members
 * are, without an error boundary hiding the figures with the decoration.
 */
let outlines: Promise<string> | undefined;
function worldOutlines(): Promise<string> {
  outlines ??= fetch(worldUrl)
    .then((response) => (response.ok ? (response.json() as Promise<Ring[]>) : []))
    .then((rings) =>
      rings
        .map(
          (ring) =>
            `${ring.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x},${-(y ?? 0)}`).join('')}Z`,
        )
        .join(''),
    )
    .catch(() => '');
  return outlines;
}

export function ActivityMap({ locations }: { locations: readonly Location[] }) {
  const world = use(worldOutlines());
  const titleId = useId();
  const floored = useMemo(() => applyLocationFloor(locations), [locations]);
  const mapped = floored.areas;
  const bounds = useMemo(() => activityBounds(mapped), [mapped]);
  const markers = useMemo(() => mapMarkers(mapped, bounds.centre), [mapped, bounds.centre]);
  const scale = bounds.width / 720;
  const max = Math.max(1, ...markers.map((p) => p.members));
  return (
    <div>
      <svg
        role="img"
        aria-labelledby={titleId}
        viewBox={`${bounds.x} ${bounds.y} ${bounds.width} ${bounds.height}`}
        className="block aspect-[2.25] w-full rounded-chip bg-panel"
        style={{ minHeight: 180 }}
      >
        <title id={titleId}>
          Approximate areas of recent member activity, fitted to available profile locations
        </title>
        {[-360, 0, 360, 720].map((offset) => (
          <path
            key={offset}
            d={world}
            transform={`translate(${offset} 0)`}
            className="fill-rule stroke-panel"
            strokeWidth={0.4 * scale}
          />
        ))}
        {markers.map(({ key, x, y, members, areas }) => {
          const radius = (5 + Math.sqrt(members / max) * 10) * scale;
          const shared = areas.length > 1;
          return (
            <g key={key}>
              <title>{markerTitle(areas, members)}</title>
              <circle
                cx={x}
                cy={y}
                r={radius}
                className="fill-accent/15 stroke-accent/40"
                strokeWidth={scale}
              />
              <circle
                cx={x}
                cy={y}
                r={Math.max(2.5 * scale, radius * 0.35)}
                className={shared ? 'fill-panel stroke-accent' : 'fill-accent'}
                strokeWidth={2 * scale}
              />
            </g>
          );
        })}
      </svg>
      {markers.length < mapped.length && (
        <p className="pt-2 text-fine text-muted">
          Hollow dots combine areas at the same map position.
        </p>
      )}
      {/*
       * `applyLocationFloor` merges areas below `LOCATION_FLOOR` active members
       * into their country's dot or leaves them off (see `https://ocmgr.com/docs/activity/presence-imports`).
       */}
      {mapped.length === 0 && floored.withheld > 0 && (
        <p className="pt-2 text-base text-muted">
          Cities appear on the map when at least {LOCATION_FLOOR} members are active there.
        </p>
      )}
      {mapped.length > 0 && (
        <Disclosure title="View locations and member counts" inset={false} className="pt-1">
          <ul
            className="max-h-48 space-y-1 overflow-auto pt-1 pl-5 text-fine text-muted"
            aria-label="Mapped locations"
          >
            {mapped.map((place) => (
              <li key={place.key}>
                {place.label}: {place.members} active {place.members === 1 ? 'member' : 'members'}
                {' · '}Approximate {place.precision} area
              </li>
            ))}
          </ul>
        </Disclosure>
      )}
    </div>
  );
}
