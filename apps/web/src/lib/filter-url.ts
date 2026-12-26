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
 * select. The screen warns when it could not apply a supplied filter.
 */
import { safeParseOrganisationFilter } from '@ocmgr/core/organisation-filter';
import { safeParseSegmentFilter } from '@ocmgr/core/segment-filter';
import type { SegmentFilter } from './segment-filter.js';

function toBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return base64Url(binary).replace(/=+$/, '');
}

function base64Url(binary: string): string {
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_');
}

function fromBase64Url(value: string): string | undefined {
  try {
    // atob accepts unpadded input. Check the round trip so damaged links
    // cannot silently change a condition or its value.
    const binary = atob(value.replaceAll('-', '+').replaceAll('_', '/'));
    const padded = base64Url(binary);
    if (value !== padded && value !== padded.replace(/=+$/, '')) return undefined;
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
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
  // Accept plain JSON links (including older Presence bookmarks) as well
  // as the compact encoding written by the UI. Both use the same validator.
  const text = value.trimStart().startsWith('{') ? value : fromBase64Url(value);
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
