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
// A translated alias can be another country's code or name. Keep conflicting
// aliases unresolved, then give canonical names and codes the final word.
const countries = new Map<string, Row | null>();
const cities = new Map<string, Row[]>();
for (const row of data.countries as Row[]) {
  for (const alias of row[4]) {
    const key = normalise(alias);
    const previous = countries.get(key);
    countries.set(key, previous === undefined || previous === row ? row : null);
  }
}
for (const row of data.countries as Row[]) countries.set(normalise(row[0]), row);
for (const row of data.countries as Row[]) countries.set(normalise(row[1]), row);
for (const [alias, code] of Object.entries({
  uk: 'GB',
  usa: 'US',
  'u s a': 'US',
  'u k': 'GB',
  'south korea': 'KR',
  russia: 'RU',
  // Russia's aliases carry this code too, which would leave it unresolved.
  nga: 'NG',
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
  // The city catalog includes territories missing from the country catalog.
  // A code on its own supplies no coordinates. It must match a city row.
  const cityOnlyCode =
    !explicitCountry && /^[a-z]{2}$/.test(countryName) ? countryName.toUpperCase() : undefined;
  if (countryName && !explicitCountry && !cityOnlyCode) return undefined;
  const suffix = parts.at(-1) ?? '';
  // Short suffixes can be state codes (CA, DE, IN), not country evidence.
  // Prefer an unmapped profile over guessing which meaning the author intended.
  const inferredCountry =
    parts.length > 1 && !/^[a-z]{2,3}$/.test(suffix) ? countries.get(suffix) : undefined;
  if (cityOnlyCode && inferredCountry) return undefined;
  const c = explicitCountry ?? inferredCountry;
  const code = cityOnlyCode ?? c?.[1];
  if (parts.length > 1 && !code) return undefined;
  const candidates = (cities.get(parts[0] ?? '') ?? []).filter(
    (row) => code === undefined || row[1] === code,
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
  if (cityOnlyCode) return undefined;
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
