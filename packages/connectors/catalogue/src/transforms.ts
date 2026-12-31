/**
 * The named value transforms a mapping may ask for.
 *
 * Every one returns `null` for a value it cannot make sense of, and the caller
 * drops the fragment rather than storing the junk. That is the whole point of
 * the CSV path: a column called "GitHub" in a real export holds logins, profile
 * URLs, `@handles`, `n/a`, and the occasional email address, and an importer
 * that faithfully stores all of them as cross-references gives the matcher four
 * kinds of nonsense to block on.
 */
import {
  filterInstant,
  profileRef as loginRef,
  normaliseEmail,
  profileRefFromUrl,
} from '@ocmgr/core';

/** Placeholders an export writes where a human meant "nothing". */
const EMPTY_VALUES: ReadonlySet<string> = new Set([
  '',
  '-',
  '--',
  'n/a',
  'na',
  'none',
  'null',
  'nil',
  'unknown',
  'undefined',
]);

export function isEmptyValue(raw: string): boolean {
  return EMPTY_VALUES.has(raw.trim().toLowerCase());
}

export function text(raw: string): string | null {
  const v = raw.replace(/\s+/g, ' ').trim();
  return v.length === 0 ? null : v;
}

export function email(raw: string): string | null {
  const v = raw.trim();
  // `normaliseEmail` is the matcher's own notion of an address, so a value it
  // refuses would never have matched anything anyway.
  return normaliseEmail(v) === null ? null : v.toLowerCase();
}

export function handle(raw: string): string | null {
  const v = raw.trim().replace(/^@+/, '').trim();
  return v.length === 0 ? null : v;
}

/**
 * A profile ref from either a bare id or a full URL.
 *
 * The URL branch goes through core's `profileRefFromUrl` so a `github.com/foo`
 * cell produces exactly the ref a GitHub connector's `profile_url` produces —
 * which is the entire reason the two ever meet on the `url` blocking key. A
 * URL that resolves to a *different* platform is refused rather than coerced:
 * a LinkedIn URL sitting in the GitHub column is a mapping or export error, and
 * rewriting it as `github:<slug>` would invent an account.
 */
function platformRef(
  platform: 'github' | 'twitter' | 'linkedin',
  raw: string,
  idPattern: RegExp,
): string | null {
  const v = raw.trim().replace(/^@+/, '');
  if (v.length === 0) return null;
  const hasScheme = /^https?:\/\//i.test(v);
  if (hasScheme || /^[a-z0-9.-]+\.[a-z]{2,}\//i.test(v)) {
    const ref = profileRefFromUrl(hasScheme ? v : `https://${v}`);
    if (ref === null || ref.platform !== platform) return null;
    return ref.ref;
  }
  // Common Room also exports relative LinkedIn profiles. Validate the slug
  // as a bare ID so a nested URL or an extra path segment cannot qualify.
  const id = (platform === 'linkedin' ? v.replace(/^in\//i, '') : v).toLowerCase();
  return idPattern.test(id) ? loginRef(platform, id) : null;
}

export const githubRef = (raw: string): string | null =>
  platformRef('github', raw, /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/);

export const twitterRef = (raw: string): string | null =>
  platformRef('twitter', raw, /^[a-z0-9_]{1,15}$/);

export const linkedinRef = (raw: string): string | null =>
  platformRef('linkedin', raw, /^[a-z0-9](?:[a-z0-9-]{1,98})?$/);

/**
 * `discord:<username>`.
 *
 * Discord is not one of core's four profile platforms, so there is no URL form
 * to canonicalise and the ref is built here. Legacy `name#1234` discriminators
 * are kept whole: two accounts differing only in the discriminator are two
 * accounts, and folding them would merge strangers.
 */
export function discordRef(raw: string): string | null {
  const v = raw.trim().replace(/^@+/, '').toLowerCase();
  if (v.length === 0) return null;
  return /^[a-z0-9._#-]{2,37}$/.test(v) ? `discord:${v}` : null;
}

export function url(raw: string): string | null {
  const v = raw.trim();
  if (v.length === 0) return null;
  const withScheme = /^https?:\/\//i.test(v) ? v : `https://${v}`;
  try {
    const u = new URL(withScheme);
    if (u.hostname.length === 0 || !u.hostname.includes('.')) return null;
    return u.toString();
  } catch {
    return null;
  }
}

/**
 * A bare host.
 *
 * A company-domain column arrives as `acme.com`, `https://acme.com`,
 * `www.acme.com/careers` and `ACME.com` in the same file — Common Room's own
 * upload template writes the sample value with a scheme — and they are one
 * company. Reducing them to the host is what lets two people who wrote it
 * differently still share a corporate domain.
 *
 * The path is dropped rather than kept: a domain is not a link, and
 * `acme.com/careers` would not equal `acme.com` on any comparison we make.
 */
export function domain(raw: string): string | null {
  const full = url(raw);
  if (full === null) return null;
  const host = new URL(full).hostname.toLowerCase().replace(/^www\./, '');
  // A single label is a hostname, not a domain: `localhost`, or a cell holding
  // a company *name* that happens to have made it through `url`.
  return host.includes('.') ? host : null;
}

/**
 * The instant a cell names, read as UTC unless the cell names a zone.
 *
 * An export has no timezone, and reading it locally would move a member's
 * first-seen date depending on where the import ran. That holds for every form
 * a spreadsheet writes (`2026-03-03`, `2026-03-03 10:00`, `3/3/2026 10:00:00`,
 * `Mar 3, 2026`), not only the ISO ones. A day that does not exist, such as
 * 30 February, is refused: `Date` would roll it over to 2 March, a date
 * nobody wrote.
 */
export function datetime(raw: string): string | null {
  const at = filterInstant(raw)?.at;
  return at && at.getUTCFullYear() >= 1 && at.getUTCFullYear() <= 9999 ? at.toISOString() : null;
}

/**
 * A profile ref from whatever profile URL a "profiles" column happens to hold.
 *
 * Unlike the per-platform transforms this one accepts any host, because that is
 * what the column is: Common Room's documented export writes one `profiles`
 * cell holding every social account it knows about, across platforms. A host
 * core does not recognise still yields `site:<host>`, which is a weaker but
 * real key — two people who both list the same niche forum profile are worth
 * comparing.
 */
export function profileRef(raw: string): string | null {
  const v = raw.trim();
  if (v.length === 0) return null;
  const ref = profileRefFromUrl(/^https?:\/\//i.test(v) ? v : `https://${v}`);
  return ref === null ? null : ref.ref;
}

/**
 * Common Room's export writes one combined `location` string. Its leading
 * segment is the city in every documented example; the trailing segment, when
 * there is more than one, is the country.
 *
 * A single-segment value goes to the city, not the country. It is a guess
 * either way, and the city is the safer place for one: `location_city` is not a
 * blocking key, so a country name landing there costs a weak scoring signal,
 * while a city landing in `location_country` would sit in the golden record as
 * a stated fact. The explicit `city` and `country` columns, which both the API
 * and the import vocabulary carry, map directly and need none of this.
 */
export function locationCity(raw: string): string | null {
  const head = raw.split(',')[0];
  return head === undefined ? null : text(head);
}

export function locationCountry(raw: string): string | null {
  const parts = raw
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (parts.length < 2) return null;
  const tail = parts[parts.length - 1];
  return tail === undefined ? null : text(tail);
}

export const TRANSFORMS = {
  email,
  handle,
  profile_ref: profileRef,
  location_city: locationCity,
  location_country: locationCountry,
  github_ref: githubRef,
  twitter_ref: twitterRef,
  linkedin_ref: linkedinRef,
  discord_ref: discordRef,
  url,
  domain,
  datetime,
  unix_seconds: (raw: string) => {
    const n = Number(raw);
    if (!(n > 0 && n < 8640000000000)) return null;
    // Keep decimal digits out of both floating-point multiplication and Date.
    // A JSON number has already been rendered as text by the record mapper.
    const decimal = /^\+?(\d*)\.(\d+)$/.exec(raw.trim());
    if (!decimal) return new Date(n * 1000).toISOString();
    const [, whole, fraction = ''] = decimal;
    const second = new Date(Number(whole) * 1000).toISOString().slice(0, -5);
    return `${second}.${fraction.padEnd(3, '0')}Z`;
  },
  text,
  /**
   * The last non-empty path segment of a URI: Calendly names every resource by
   * an absolute URI (`https://api.calendly.com/scheduled_events/<uuid>`), and
   * the uuid is the id. A value with nothing usable after the last `/` is
   * refused rather than kept whole, so a URI never becomes an id by accident.
   */
  last_segment: (raw: string) => lastSegment(raw),
} as const satisfies Record<string, (raw: string) => string | null>;

export function lastSegment(raw: string): string | null {
  // Strip the authority before splitting so a URI without a path cannot
  // supply a host as the ID. Keep relative paths and bare IDs unchanged.
  const v = raw
    .trim()
    .replace(/[?#].*$/s, '')
    .replace(/^(?:[a-z][a-z0-9+.-]*:)?\/\/[^/]*/i, '');
  const segment =
    v
      .split('/')
      .filter((part) => part.length > 0)
      .at(-1) ?? '';
  return /^[A-Za-z0-9._~-]{1,128}$/.test(segment) && !/^\.+$/.test(segment) ? segment : null;
}

export type TransformName = keyof typeof TRANSFORMS;
