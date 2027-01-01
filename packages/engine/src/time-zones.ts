/**
 * The zone names browsers and Node still report that Debian ships apart from
 * the rest of the zone data (`tzdata-legacy`), so that the `postgres:17` image
 * refuses them. Chrome says `Asia/Calcutta` to everybody in India.
 */
const RENAMED_ZONES: Readonly<Record<string, string>> = {
  'Africa/Asmera': 'Africa/Asmara',
  'America/Buenos_Aires': 'America/Argentina/Buenos_Aires',
  'America/Catamarca': 'America/Argentina/Catamarca',
  'America/Cordoba': 'America/Argentina/Cordoba',
  'America/Godthab': 'America/Nuuk',
  'America/Indianapolis': 'America/Indiana/Indianapolis',
  'America/Jujuy': 'America/Argentina/Jujuy',
  'America/Louisville': 'America/Kentucky/Louisville',
  'America/Mendoza': 'America/Argentina/Mendoza',
  'Asia/Calcutta': 'Asia/Kolkata',
  'Asia/Katmandu': 'Asia/Kathmandu',
  'Asia/Rangoon': 'Asia/Yangon',
  'Asia/Saigon': 'Asia/Ho_Chi_Minh',
  'Atlantic/Faeroe': 'Atlantic/Faroe',
  'Europe/Kiev': 'Europe/Kyiv',
  'Pacific/Enderbury': 'Pacific/Kanton',
  'Pacific/Ponape': 'Pacific/Pohnpei',
  'Pacific/Truk': 'Pacific/Chuuk',
};

/**
 * Abbreviations Postgres reads by itself, as a fixed offset. The runtime makes
 * a place of them, with that place's summer time (`CST` is `America/Chicago`),
 * or another zone altogether (`BST` is `Asia/Dhaka`), so they stay as given.
 */
const ABBREVIATIONS = new Set(
  'ACT ART AST BST CET CST EAT EET EST HST IST JST MET MST NST PST WET'.split(' '),
);

export function isDatabaseAbbreviation(zone: string): boolean {
  return ABBREVIATIONS.has(zone.toUpperCase());
}

/**
 * The name Postgres knows a zone by. Every other alias (`US/Pacific`) is
 * resolved by the runtime first. Throws a RangeError on an unknown zone.
 */
export function databaseTimeZone(zone: string): string {
  const known = new Intl.DateTimeFormat('en', { timeZone: zone }).resolvedOptions().timeZone;
  if (isDatabaseAbbreviation(zone)) return zone;
  return RENAMED_ZONES[known] ?? known;
}
