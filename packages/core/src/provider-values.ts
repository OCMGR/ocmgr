import { z } from 'zod';
import { filterInstant, preciseIsoTimestamp } from './filter-instant.js';
import { textPrefix } from './text-prefix.js';

const iso = z.iso.datetime({ offset: true });
type Format = 'flexible' | 'iso' | 'zoned';

// Preserve each source's wire contract. Bevy and Gradual require an explicit
// ISO zone but allow the seconds to be omitted. Other feeds use strict ISO.
function instant(value: unknown, format: Format) {
  if (typeof value !== 'string') return;
  if (format === 'iso' && !iso.safeParse(value).success) return;
  if (format === 'zoned' && !/T.*(?:Z|[+-]\d\d:\d\d)$/.test(value)) return;
  return filterInstant(value);
}

/** Preserve source precision. A missing zone in a flexible feed means UTC. */
export function providerTimestamp(value: unknown, format: Format = 'flexible'): string | undefined {
  if (typeof value !== 'string') return;
  const parsed = instant(value, format);
  return parsed && preciseIsoTimestamp(value, parsed.at.toISOString());
}

/** Only for existing keys and observations that used Date's millisecond spelling. */
export function providerMilliseconds(
  value: unknown,
  format: Format = 'flexible',
): string | undefined {
  const parsed = instant(value, format);
  if (!parsed || typeof value !== 'string') return;
  if (format === 'flexible') return parsed.at.toISOString();
  // Date can read long fractions differently from filterInstant. Existing
  // keys and observations used Date on the original explicitly zoned text.
  const legacy = new Date(value);
  return Number.isFinite(legacy.getTime()) ? legacy.toISOString() : undefined;
}

/** Connector text fields with no value when absent or all whitespace. */
export function providerText(value: unknown, max?: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return max === undefined ? trimmed : textPrefix(trimmed, max);
}
