/**
 * "N days ago", truncated to the day.
 *
 * These strings are query filters and part of TanStack Query's cache key.
 * A value derived from a bare `Date.now()` changes on every render, so the
 * query would re-issue on every render and never finish loading.
 *
 * Truncating to UTC midnight makes the value stable for the whole day, which is
 * far finer than any window measured in days or weeks needs.
 */
const DAY_MS = 24 * 60 * 60 * 1000;

export function daysAgo(days: number, now: number = Date.now()): string {
  const at = new Date(now - days * DAY_MS);
  at.setUTCHours(0, 0, 0, 0);
  return at.toISOString();
}

// Interpret date filters in the same time zone as the displayed timestamps.
export function localDate(at: Date) {
  return `${String(at.getFullYear()).padStart(4, '0')}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`;
}

/** Convert a date input to the start of that local day or the following one.
 * Calendar days can be shorter or longer than 24 hours at a clock change. */
export function localMidnight(day: string, next = false): string {
  const at = new Date(`${day}T00:00:00`);
  if (next) at.setHours(24, 0, 0, 0);
  return at.toISOString();
}

/** Keep the wall time the user entered and require a four-digit UTC year. */
export function localInstant(value: string): string | undefined {
  if (!value || value.startsWith('0000')) return undefined;
  const at = new Date(value);
  const year = at.getUTCFullYear();
  if (!Number.isFinite(year) || year < 1 || year > 9999) return undefined;
  // Date silently advances through a spring clock change or an impossible day.
  if (
    localDate(at) !== value.slice(0, 10) ||
    at.getHours() !== Number(value.slice(11, 13)) ||
    at.getMinutes() !== Number(value.slice(14, 16))
  )
    return undefined;
  return at.toISOString();
}

/** The 90-day window the review detail and the member page both read. */
export const NINETY_DAYS = 90;

/**
 * "2h", "9m", "3d" — the compact age the tables and the feed use.
 *
 * Deliberately not `Intl.RelativeTimeFormat`: the artboard's column is 80px and
 * "3 days ago" does not fit in it, while "3d" is what a person scanning a
 * hundred rows actually reads. The feed spells it out ("9m ago") by appending
 * the word, so there is one function and one set of thresholds rather than two
 * that drift.
 */
export function shortAgo(iso: string | undefined, now: number = Date.now()): string {
  if (iso === undefined) return '—';
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return '—';
  const seconds = Math.max(0, Math.round((now - then) / 1000));
  if (seconds < 60) return 'now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days}d`;
  const months = Math.round(days / 30);
  if (months < 12) return `${months}mo`;
  return `${Math.round(months / 12)}y`;
}

/**
 * The same age as a phrase: "9m ago", "just now", "not seen".
 *
 * The feed and the account rows want the word on the end, and two of
 * `shortAgo`'s answers are not durations — appending "ago" would produce
 * "now ago" for anything under a minute and "— ago" for an account with no last
 * seen at all. One function so the thresholds cannot drift; the three sentences
 * it can make are spelled here rather than at four call sites.
 */
export function ago(iso: string | undefined, now: number = Date.now()): string {
  const short = shortAgo(iso, now);
  if (short === '—') return 'not seen';
  if (short === 'now') return 'just now';
  return `${short} ago`;
}

// Date's locale methods build a formatter per row. Reuse each format within
// a render, then let the next task pick up any change to the local time zone.
export function localFormatter(locale: string | undefined, options: Intl.DateTimeFormatOptions) {
  let formatter: Intl.DateTimeFormat | undefined;
  return (date: Date) => {
    if (Number.isNaN(date.getTime())) return 'Invalid Date';
    if (!formatter) {
      formatter = new Intl.DateTimeFormat(locale, options);
      queueMicrotask(() => {
        formatter = undefined;
      });
    }
    return formatter.format(date);
  };
}

export const localDayMonth = localFormatter('en-GB', { day: 'numeric', month: 'short' });
export const localHourMinute = localFormatter('en-GB', { hour: '2-digit', minute: '2-digit' });

const longDay = { weekday: 'long', day: 'numeric', month: 'long' } as const;
const thisYear = localFormatter('en-GB', longDay);
const otherYear = localFormatter('en-GB', { ...longDay, year: 'numeric' });

/**
 * "Today", "Yesterday", or "Tuesday 2 September" — the feed's day divider.
 *
 * Grouping is done in the client, on the browser's own timezone, because "what
 * did the community do today" means the reader's today. The server sends
 * instants and stays out of it.
 */
export function dayKey(iso: string, now: number = Date.now()): string {
  const at = new Date(iso);
  const today = new Date(now);
  const sameDay = (a: Date, b: Date) =>
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate();
  if (sameDay(at, today)) return 'Today';
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (sameDay(at, yesterday)) return 'Yesterday';
  return at.getFullYear() === today.getFullYear() ? thisYear(at) : otherYear(at);
}

/** Rows under the day they happened on, in the order they came. */
export function byDay<T>(rows: readonly T[], at: (row: T) => string): [string, T[]][] {
  const days = new Map<string, T[]>();
  for (const row of rows) {
    const day = dayKey(at(row));
    const group = days.get(day);
    if (group) group.push(row);
    else days.set(day, [row]);
  }
  return [...days];
}

/** The time of day a log row happened, to the second. */
const logTime = localFormatter(undefined, {
  hour12: false,
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});
export const clock = (iso: string) => logTime(new Date(iso));

/** The reader's time zone, for a log's Time header: "GMT". */
export const zone = () =>
  new Intl.DateTimeFormat(undefined, { timeZoneName: 'short' })
    .formatToParts(new Date())
    .find((part) => part.type === 'timeZoneName')?.value ?? 'local';

/** The same zone by name, for a log's footer: "Europe/London". */
export const zoneName = () => Intl.DateTimeFormat().resolvedOptions().timeZone.replaceAll('_', ' ');

// Imports store a day without a time at UTC midnight. Other first sightings
// belong on the same local calendar as the activity that recorded them.
function joinDate(options: Intl.DateTimeFormatOptions) {
  const local = localFormatter('en-GB', options);
  const utc = localFormatter('en-GB', { ...options, timeZone: 'UTC' });
  return (value?: string) => {
    if (!value) return '—';
    const date = new Date(value);
    return date.getTime() % DAY_MS === 0 ? utc(date) : local(date);
  };
}

export const monthYear = joinDate({ month: 'short', year: 'numeric' });
export const joinedDay = joinDate({ day: 'numeric', month: 'short', year: 'numeric' });

// Keep in sync with engine/time-zones.ts. Postgres reads these as fixed offsets.
const ABBREVIATIONS = new Set(
  'ACT ART AST BST CET CST EAT EET EST HST IST JST MET MST NST PST WET'.split(' '),
);

const canonicalZone = (zone: string) => {
  try {
    return new Intl.DateTimeFormat('en-GB', { timeZone: zone }).resolvedOptions().timeZone;
  } catch {
    return zone;
  }
};
/** Whether two names mean one zone: Asia/Kolkata and Asia/Calcutta do. */
export function sameZone(a: string, b: string) {
  if (a === b) return true;
  if (ABBREVIATIONS.has(a.toUpperCase()) || ABBREVIATIONS.has(b.toUpperCase())) return false;
  return canonicalZone(a) === canonicalZone(b);
}
