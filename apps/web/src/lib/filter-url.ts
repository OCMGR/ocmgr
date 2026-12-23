/**
 * A filter tree in a URL (ADR 0036).
 *
 * The Members table's whole state is its search parameters, so a filtered list
 * is a link somebody can send. That state includes a tree in the segment
 * language (decision 2). It rides as compact JSON, base64url-encoded:
 * a tree is brackets, quotes and colons, and every chat client, mail client and
 * ticket tracker between two people re-escapes those differently. Base64url has
 * none of them. `GET /v1/members?filter=` takes it in this exact form, so the
 * screen hands the parameter to the API untouched.
 *
 * Decoding is forgiving in one direction only: a parameter that is not a tree
 * is `undefined`, never a guess. The table then shows everybody the other chips
 * select, and the chip that would have said "filtered" is simply absent — which
 * is visible, rather than a list silently narrowed by half a filter.
 */
import { safeParseOrganisationFilter } from '@ocmgr/core/organisation-filter';
import { safeParseSegmentFilter } from '@ocmgr/core/segment-filter';
import type { SegmentFilter } from './segment-filter.js';

function toBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function fromBase64Url(value: string): string | undefined {
  try {
    const padded = value.replaceAll('-', '+').replaceAll('_', '/');
    const binary = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  } catch {
    return undefined;
  }
}

/** A tree as the `filter` search parameter: compact JSON, base64url. */
export function encodeFilter(filter: SegmentFilter): string {
  return toBase64Url(JSON.stringify(filter));
}

/** The `filter` search parameter back into a tree, or `undefined` when it is not one. */
export function decodeFilter(
  value: string | undefined,
  language?: 'member' | 'organisation',
): SegmentFilter | undefined {
  if (value === undefined || value === '') return undefined;
  // Older Presence bookmarks carried the JSON string directly.
  const text = language === 'member' && value.startsWith('{') ? value : fromBase64Url(value);
  if (text === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    // Both screens share this codec, but each language owns its validation.
    // Checking only the root object lets malformed descendants crash the chip
    // or editor before the API can report the invalid filter.
    if (language !== 'organisation') {
      const member = safeParseSegmentFilter(parsed);
      if (member.ok) return member.filter;
      if (language === 'member') return undefined;
    }
    const organisation = safeParseOrganisationFilter(parsed);
    // The shared editor uses the segment presentation type for both languages;
    // organisation condition values have now passed their own runtime parser.
    return organisation.ok ? (organisation.filter as SegmentFilter) : undefined;
  } catch {
    return undefined;
  }
}
