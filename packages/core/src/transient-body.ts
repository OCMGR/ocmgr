import { z } from 'zod';
import { textPrefix } from './text-prefix.js';
export const ToneLabel = z.enum(['positive', 'neutral', 'negative', 'mixed']);
export type ToneLabel = z.infer<typeof ToneLabel>;
/**
 * A label as it is read: one of the four when it is at least `TONE_CONFIDENT`
 * sure, `unclear` when it is not (`tone-confidence.ts`). What the activity
 * `tone` filter accepts and what busy threads report; never a routing label.
 */
export const ShownToneLabel = z.enum([...ToneLabel.options, 'unclear']);
export type ShownToneLabel = z.infer<typeof ShownToneLabel>;
/** Message words live only beside an in-memory activity, never in its payload. */
export function transientBody(value: unknown): { body?: string } {
  if (typeof value !== 'string') return {};
  const body = textPrefix(value.replace(/\s+/gu, ' ').trim(), 4000).trimEnd();
  return body === '' ? {} : { body };
}

const WORD_KEYS = new Set(['body', 'text', 'raw', 'content', 'message']);

/** Defence at the insert boundary, including nested catalogue metadata. */
export function activityMetadata(payload: Record<string, unknown>): Record<string, unknown> {
  const strip = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(strip);
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value)
          .filter(([key]) => !WORD_KEYS.has(key.toLowerCase()))
          .map(([key, child]) => [key, strip(child)]),
      );
    }
    return value;
  };
  return strip(payload) as Record<string, unknown>;
}
