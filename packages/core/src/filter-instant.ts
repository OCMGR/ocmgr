/**
 * The instant a filter's `before` / `after` value names, the same on every
 * host.
 *
 * The filter parsers admit any value `Date.parse` reads, which is more than
 * ISO 8601: `June 1, 2026`, `2026/06/01`, `6/1/2026`. V8 reads those, when
 * they carry no zone, in the *process's* local time, so a Docker worker on
 * UTC and a CLI on a London or Los Angeles laptop could compile one saved
 * segment to instants hours apart. `liveSegments` compiles every segment on
 * every hook, so members near the boundary could flip in and out, emitting
 * `segment.member_entered` / `member_left`. Postgres reads these as UTC (the
 * tenant transaction runs at `timezone = 'UTC'`), and so does this:
 *
 * - an ISO date is UTC midnight already (ECMAScript), and an ISO date-time
 *   with no offset is read as UTC;
 * - any other form with no zone is read with ` UTC` appended, which V8 honours
 *   for every legacy form it parses. A form that names a zone keeps it: V8
 *   knows only `Z`, `UT`, `UTC`, `GMT` (optionally with an offset), the eight
 *   US zones and a numeric offset, which {@link NAMED_ZONE} matches.
 *
 * A calendar date that does not exist is refused, where `Date` rolls it over
 * (`2026-02-30` becomes 2 March; Postgres refuses it): the date part's fields
 * must survive the round trip.
 */

import { stripTrailingCharacters } from './normalise/suffix.js';

const ISO_DATE = /^(\d{4}|[+-]\d{6})-(\d{2})-(\d{2})Z?$/i;
const ISO_DATE_TIME =
  /^(\d{4}|[+-]\d{6})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?(Z|[+-]\d{2}(?::?\d{2})?)?$/i;
/**
 * A zone V8's legacy date parser understands. A numeric offset is one either
 * after whitespace (`+0100`, `-07:00`) or after a time of day (including AM/PM), where
 * the hour alone is enough (`10:00:00+01`, Postgres's own timestamptz text in
 * a session an hour east of UTC).
 */
const NAMED_ZONE =
  /\b(?:UTC?|GMT)(?:[+-]\d{1,2}(?::?\d{2})?)?\b|\b[ECMP][SD]T\b|\bZ\b|\s[+-]\d{2}:?\d{2}\b|(?<=\d:\d{2}(?::\d{2}(?:\.\d+)?)?(?:\s*[ap]\.?m\.?)?\s*)[+-]\d{1,2}(?::?\d{2})?\b/i;
/** A time of day, and a numeric offset attached to it, which go together. */
const TIME_OF_DAY =
  /\b\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:\s*[ap]\.?m\.?)?(?:\s*[+-]\d{1,2}(?::?\d{2})?\b)?/gi;
const MONTHS = [
  'jan',
  'feb',
  'mar',
  'apr',
  'may',
  'jun',
  'jul',
  'aug',
  'sep',
  'oct',
  'nov',
  'dec',
] as const;

/**
 * No date is written in more characters than this, apart from an ISO date's
 * fraction and repeated spaces: `Date.toString()` with its zone name takes
 * about 90. The patterns for the other forms look back and forth over runs of
 * spaces and digits, so their time grows with the square of the text, and one
 * long value from a request would hold the process for minutes.
 */
const MAX_DATE_LENGTH = 256;

/** The text of a value that can be a date, trimmed. */
function dateText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (text.length <= MAX_DATE_LENGTH || ISO_DATE_TIME.test(text)) return text;
  const spaced = text.replace(/\s+/g, ' ');
  return spaced.length <= MAX_DATE_LENGTH ? spaced : undefined;
}

/** Keep an ISO source's fractional seconds without changing how the caller parsed legacy dates. */
export function preciseIsoTimestamp(source: string, parsedIso?: string): string {
  if (parsedIso !== undefined && !/\.\d{4}/.test(source)) return parsedIso;
  const instant = filterInstant(source);
  if (!instant) return parsedIso ?? new Date(source).toISOString();
  // Zeros past the millisecond add no precision. Dropping them keeps a source
  // that pads to microseconds (Calendly's `.000000Z`) on the familiar spelling.
  const iso = instant.at.toISOString();
  const extra = stripTrailingCharacters(instant.text.slice(iso.length - 1, -1), '0');
  // Legacy input can use the caller's local timezone. Keep its interpretation
  // of the date and second. Take all fractional digits from the source,
  // including milliseconds that Date may have shifted on long fractions.
  const base = parsedIso ?? iso;
  return `${base.slice(0, -4)}${iso.slice(-4, -1)}${extra}Z`;
}

/**
 * Project a validated UTC ISO cutoff (e.g. filterInstant().text) onto PostgreSQL's
 * microsecond clock. For a stored timestamp on the left, >= and < need the
 * ceiling, while <= and > need the floor. Casting directly rounds to nearest.
 */
export function microsecondBound(iso: string, rounding: 'ceil' | 'floor'): string {
  const extra = /\.(\d{6})(\d+)Z$/.exec(iso);
  if (!extra) return iso;
  const prefix = iso.slice(0, extra.index);
  if (rounding === 'floor' || !/[1-9]/.test(extra[2] as string)) {
    return `${prefix}.${extra[1]}Z`;
  }
  return nextMicrosecond(iso);
}

/** The first PostgreSQL tick strictly after a UTC ISO timestamp with seconds. */
export function nextMicrosecond(iso: string): string {
  const [prefix, fraction = ''] = iso.slice(0, -1).split('.');
  const micros = Number(fraction.slice(0, 6).padEnd(6, '0'));
  if (micros === 999_999) return new Date(Date.parse(`${prefix}.999Z`) + 1).toISOString();
  return `${prefix}.${String(micros + 1).padStart(6, '0')}Z`;
}

/** SQL binding for a UTC ISO bound. PostgreSQL writes expanded AD years
 * unsigned, and astronomical year zero is 1 BC. */
export function postgresMicrosecondBound(iso: string, rounding: 'ceil' | 'floor'): string {
  const bound = microsecondBound(iso, rounding);
  const unusual = /^([+-]\d{6}|0000)(-.*)$/.exec(bound);
  if (!unusual) return bound;
  const year = Number(unusual[1]);
  const rest = unusual[2] as string;
  if (year > 0) return `${year}${rest}`;
  // The first finite PostgreSQL timestamp is Julian day zero in UTC.
  if (year < -4713 || (year === -4713 && rest.slice(0, 6) < '-11-24'))
    return rounding === 'ceil' ? '4714-11-24T00:00:00Z BC' : '-infinity';
  return `${String(1 - year).padStart(4, '0')}${rest} BC`;
}

/** UTC midnight on a calendar date, any year (`Date.UTC` maps 0–99 to 1900s). */
function utcDay(year: number, month: number, day: number): Date {
  const at = new Date(0);
  at.setUTCFullYear(year, month - 1, day);
  return at;
}

function calendarDateExists(year: number, month: number, day: number): boolean {
  const at = utcDay(year, month, day);
  // Expanded ISO years spell year zero +000000; -000000 is invalid.
  return (
    !Object.is(year, -0) &&
    at.getUTCFullYear() === year &&
    at.getUTCMonth() === month - 1 &&
    at.getUTCDate() === day
  );
}

/**
 * Whether a legacy-form date names the day it was read as. `June 31` and
 * `2/30` roll over to the next month in `Date`; the month (by name, or among
 * the short numbers) and the day (among the short numbers) of the reading
 * must be ones the text actually wrote.
 */
function writtenDay(text: string, read: Date): boolean {
  const words = text.replace(TIME_OF_DAY, ' ').replace(NAMED_ZONE, ' ');
  const named = (words.toLowerCase().match(/[a-z]{3,}/g) ?? []).flatMap((w) => {
    const i = MONTHS.indexOf(w.slice(0, 3) as (typeof MONTHS)[number]);
    return i === -1 ? [] : [i];
  });
  // Compare an all-number date in the order `Date` reads it: a short year can
  // otherwise double as the rolled-over month and day (2/31/03 becomes March 3).
  const [first, second, third] = (words.match(/\d+/g) ?? []).map(Number);
  if (named.length === 0 && first !== undefined && second !== undefined && third !== undefined) {
    const yearFirst = first === 0 || first > 31;
    return (
      read.getUTCMonth() + 1 === (yearFirst ? second : first) &&
      read.getUTCDate() === (yearFirst ? third : second)
    );
  }
  const small = (words.match(/\b\d{1,2}\b/g) ?? []).map(Number);
  const month = read.getUTCMonth();
  const day = read.getUTCDate();
  if (named.length > 0) {
    if (!named.includes(month)) return false;
    return small.length === 0 || small.includes(day);
  }
  if (small.length >= 2) return small.includes(month + 1) && small.includes(day);
  return true;
}

/** An ISO zone as `Date` reads it strictly: `Z`, or `+hh:mm` (`+01` and `+0100` spelled out). */
function isoOffset(zone: string | undefined): string {
  if (zone === undefined || zone.toUpperCase() === 'Z') return 'Z';
  const digits = zone.slice(1).replace(':', '');
  return `${zone[0]}${digits.slice(0, 2)}:${digits.slice(2) || '00'}`;
}

/**
 * `{ at, text }`: the instant, and the same instant as Postgres should be
 * given it, which keeps an ISO value's sub-millisecond digits (`Date` keeps
 * three; `timestamptz` keeps six). `undefined` for a value that names no
 * instant.
 */
export function filterInstant(value: unknown): { at: Date; text: string } | undefined {
  const text = dateText(value);
  if (text === undefined) return undefined;
  const date = ISO_DATE.exec(text);
  if (date) {
    const [, y, m, d] = date.map(Number) as [number, number, number, number];
    if (!calendarDateExists(y, m, d)) return undefined;
    const at = utcDay(y, m, d);
    return { at, text: at.toISOString() };
  }
  const dateTime = ISO_DATE_TIME.exec(text);
  if (dateTime) {
    const [, y, m, d] = dateTime.slice(0, 4).map(Number) as [number, number, number, number];
    if (!calendarDateExists(y, m, d)) return undefined;
    const fraction = dateTime[7] ?? '';
    // 24:00 is the end of the day only when the entire fractional second is zero.
    if (dateTime[4] === '24' && /[1-9]/.test(fraction)) return undefined;
    const zone = isoOffset(dateTime[8]);
    const at = new Date(
      `${dateTime[1]}-${dateTime[2]}-${dateTime[3]}T${dateTime[4]}:${dateTime[5]}:${dateTime[6] ?? '00'}${fraction.slice(0, 4)}${zone}`,
    );
    if (!Number.isFinite(at.getTime())) return undefined;
    const iso = at.toISOString();
    // Digits past the millisecond, which `Date` dropped, put back.
    return { at, text: fraction.length > 4 ? `${iso.slice(0, -1)}${fraction.slice(4)}Z` : iso };
  }
  // V8 also accepts partial expanded dates such as +010000-01.
  if (/^[+-]\d{6}-/.test(text)) {
    const ms = Date.parse(text);
    return Number.isFinite(ms) ? { at: new Date(ms), text: new Date(ms).toISOString() } : undefined;
  }
  const zoned = NAMED_ZONE.test(text);
  const ms = Date.parse(zoned ? text : `${text} UTC`);
  if (!Number.isFinite(ms)) return undefined;
  const at = new Date(ms);
  // The day as written: read without its time and zone, so a zone that moves
  // the instant across midnight is not taken for a rolled-over date.
  const wall = Date.parse(`${text.replace(TIME_OF_DAY, ' ').replace(NAMED_ZONE, ' ')} UTC`);
  if (Number.isFinite(wall) && !writtenDay(text, new Date(wall))) return undefined;
  return { at, text: at.toISOString() };
}

const MONTH_NAME = `(?:${MONTHS.join('|')})[a-z]*`;
const MONTH_FIRST = new RegExp(
  `^${MONTH_NAME}[ ./-](?:\\d{4}|\\d{1,2}[ ./-](?:\\d{2}|\\d{4}))$`,
  'i',
);
const DAY_FIRST = new RegExp(`^\\d{1,2}[ ./-]${MONTH_NAME}[ ./-](?:\\d{2}|\\d{4})$`, 'i');
const YEAR_FIRST = new RegExp(`^\\d{4}[ ./-]${MONTH_NAME}[ ./-]\\d{1,2}$`, 'i');

/** Only new bounds require a year. Saved filters can rely on V8 reading Dec 20 as 2001. */
export function requestInstant(value: unknown): ReturnType<typeof filterInstant> {
  const text = dateText(value);
  if (text === undefined) return undefined;
  if (ISO_DATE.test(text) || ISO_DATE_TIME.test(text)) return filterInstant(text);
  // Complete partial ISO dates before V8 can interpret a small year as a month.
  const partial = /^(\d{4}|[+-]\d{6})(?:-(\d{2}))?$/.exec(text);
  if (partial) return filterInstant(`${partial[1]}-${partial[2] ?? '01'}-01`);

  // V8 ignores comments, even when they contain the only year or zone.
  if (/[()]/.test(text)) return undefined;
  const date = text
    .replace(/(?<=\d)Z$/i, '')
    .replace(NAMED_ZONE, ' ')
    .replace(TIME_OF_DAY, ' ')
    .trim()
    .replace(/^(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*,?\s+/i, '')
    .replace(/,$/, '')
    .replace(/,\s*|\s+/g, ' ');
  // Outside ISO syntax V8 can read a small year as a day or month.
  if (/\b00\d{2}\b/.test(date)) return undefined;
  if (
    /^\d{4}(?:[ ./-]\d{1,2}){0,2}$/.test(date) ||
    /^\d{1,2}[ ./-]\d{1,2}[ ./-](?:\d{2}|\d{4})$/.test(date) ||
    MONTH_FIRST.test(date) ||
    DAY_FIRST.test(date) ||
    YEAR_FIRST.test(date)
  ) {
    return filterInstant(text);
  }
  return undefined;
}
