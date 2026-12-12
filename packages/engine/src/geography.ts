/** Offline place-name matching. Never geocode a person's address or send their profile out. */
import data from './geography/places.json' with { type: 'json' };

export interface ApproximatePlace {
  key: string;
  label: string;
  country: string;
  latitude: number;
  longitude: number;
  precision: 'city' | 'country';
}

const normalise = (s: string) =>
  s
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
type Row = [string, string, number, number, string[]];
const countries = new Map<string, Row>();
const cities = new Map<string, Row[]>();
for (const row of data.countries as Row[]) {
  for (const alias of [row[0], row[1], ...row[4]]) countries.set(normalise(alias), row);
}
for (const [alias, code] of Object.entries({
  uk: 'GB',
  usa: 'US',
  'u s a': 'US',
  'u k': 'GB',
  'south korea': 'KR',
  russia: 'RU',
})) {
  const row = countries.get(normalise(code));
  if (row) countries.set(alias, row);
}
for (const row of data.cities as Row[]) {
  for (const alias of new Set([row[0], ...row[4].flatMap((s) => s.split('|'))].map(normalise))) {
    cities.set(alias, [...(cities.get(alias) ?? []), row]);
  }
}
for (const [alias, city] of Object.entries({
  'san francisco bay area': 'san francisco',
  nyc: 'new york',
  'new york city': 'new york',
  bengaluru: 'bangalore',
})) {
  const rows = cities.get(city);
  if (rows) cities.set(alias, rows);
}

export function approximatePlace(
  city: string | null,
  country: string | null,
): ApproximatePlace | undefined {
  const parts = (city ?? '').split(',').map(normalise).filter(Boolean);
  const countryName = normalise(country ?? '');
  const explicitCountry = countries.get(countryName);
  // An unrecognised country must not silently relocate a uniquely named city.
  if (countryName && !explicitCountry) return undefined;
  const suffix = parts.at(-1) ?? '';
  // Short suffixes can be state codes (CA, DE, IN), not country evidence.
  // Prefer an unmapped profile over guessing which meaning the author intended.
  const inferredCountry =
    parts.length > 1 && !/^[a-z]{2,3}$/.test(suffix) ? countries.get(suffix) : undefined;
  if (parts.length > 1 && !explicitCountry && !inferredCountry) return undefined;
  const c = explicitCountry ?? inferredCountry;
  const candidates = (cities.get(parts[0] ?? '') ?? []).filter(
    (row) => c === undefined || row[1] === c[1],
  );
  // An ambiguous city is not a licence to pick whichever entry was first.
  const unique = new Map(candidates.map((r) => [`${r[1]}:${normalise(r[0])}:${r[2]}:${r[3]}`, r]));
  const found = unique.size === 1 ? [...unique.values()][0] : undefined;
  if (found)
    return {
      key: `city:${found[1]}:${normalise(found[0])}:${found[2]}:${found[3]}`,
      label: `${found[0]} area, ${found[1]}`,
      country: found[1],
      latitude: found[2],
      longitude: found[3],
      precision: 'city',
    };
  // A suffix alone is weak evidence when the city does not exist there
  // (for example, Augusta, Georgia can refer to the US state).
  if (!explicitCountry && inferredCountry && candidates.length === 0) return undefined;
  const fallback = c ?? countries.get(normalise(city ?? ''));
  if (!fallback) return undefined;
  return {
    key: `country:${fallback[1]}`,
    label: fallback[0],
    country: fallback[1],
    latitude: fallback[2],
    longitude: fallback[3],
    precision: 'country',
  };
}
