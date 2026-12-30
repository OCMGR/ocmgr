/**
 * Email normalisation. Two levels:
 *
 * - `normaliseEmail`: what we store as `value_norm` and show to humans (lowercased,
 *   trimmed, angle brackets and `mailto:` removed). Nothing is folded.
 * - `emailKey`: what we match on. Plus-tags are dropped for every domain; Gmail
 *   additionally ignores dots in the local part and `googlemail.com` folds to
 *   `gmail.com`. Keys are never user-facing.
 */

/** Domains whose local part ignores dots; `googlemail.com` folds to `gmail.com`. */
export const GMAIL_DOMAINS: ReadonlySet<string> = new Set(['gmail.com', 'googlemail.com']);

import { asciiDnsSeparators } from './domain.js';
import { ROLE_ADDRESSES } from './role-addresses.generated.js';
import { stripTrailingCharacters } from './suffix.js';

export { ROLE_ADDRESSES };
export const ROLE_MAILBOXES: ReadonlySet<string> = new Set(ROLE_ADDRESSES.localParts);
const ROLE_LOCAL_PATTERNS = ROLE_ADDRESSES.localPatterns.map((pattern) => new RegExp(pattern));
const ROLE_DOMAIN_PATTERNS = ROLE_ADDRESSES.domainPatterns.map((pattern) => new RegExp(pattern));

const GITHUB_NOREPLY =
  /^(?:(\d+)\+)?([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:_[a-z0-9]+)?)@users\.noreply\.github\.com$/;

/**
 * Lowercased, trimmed email with `mailto:` and `<...>` stripped. Returns `null` when
 * the input does not look like `local@domain.tld`.
 *
 * The wrapping comes off in the order it goes on: the angle
 * brackets first, then a `mailto:` inside them (`<mailto:jane@acme.com>`), then
 * Slack's `|label` (`<mailto:jane@acme.com|jane@acme.com>`), then whatever
 * prose left at the ends — a stray bracket, or the `.`, `;` or `,` that ended
 * the sentence the address was copied from. Keeping them would produce keys
 * that match nothing and let `jane@gmail.com.` escape the freemail list.
 */
export function normaliseEmail(
  raw: string,
  options?: { storedSpelling?: boolean; preserveCase?: boolean },
): string | null {
  let s = options?.preserveCase ? raw.trim() : raw.trim().toLowerCase();
  const angle = s.match(/<([^<>]+)>/);
  if (angle?.[1]) s = angle[1].trim();
  if (/^mailto:/i.test(s)) s = s.slice(7);
  const bar = s.indexOf('|');
  if (bar !== -1) s = s.slice(0, bar);
  s = stripTrailingCharacters(s.trim(), '.;,>').replace(/^<+/, '');
  // Splitting the address first avoids overlapping domain quantifiers: a late
  // invalid character must not make a large connector field backtrack quadratically.
  const at = s.indexOf('@');
  if (at <= 0 || s.indexOf('@', at + 1) !== -1 || /\s/.test(s)) return null;
  const domain = s.slice(at + 1);
  // Preserve the stored fallback spelling for a domain with only IDNA
  // separators: value_norm names its organisation.
  const labels = options?.storedSpelling ? domain : asciiDnsSeparators(domain);
  if (labels !== domain && (labels.startsWith('.') || labels.includes('..'))) return null;
  const dot = labels.indexOf('.', 1);
  if (dot === -1 || dot === labels.length - 1) return null;
  if (s.startsWith('.') || s.includes('..')) return null;
  return s;
}

/** Split a normalised email into local and domain. */
export function splitEmail(email: string): { local: string; domain: string } | null {
  const at = email.lastIndexOf('@');
  if (at <= 0 || at === email.length - 1) return null;
  return { local: email.slice(0, at), domain: email.slice(at + 1) };
}

/**
 * Matching key for an email. Plus-tag folding everywhere; dot folding and
 * `googlemail.com` → `gmail.com` for Gmail. `null` when not an email.
 */
export function emailKey(raw: string): string | null {
  const email = normaliseEmail(raw);
  if (email === null) return null;
  const parts = splitEmail(email);
  if (parts === null) return null;
  let { local, domain } = parts;
  const plus = local.indexOf('+');
  if (plus > 0) local = local.slice(0, plus);
  if (GMAIL_DOMAINS.has(domain)) {
    local = local.replace(/\./g, '');
    domain = 'gmail.com';
  }
  if (local.length === 0) return null;
  return `${local}@${domain}`;
}

/** Local part of the matching key (after folding). */
export function emailLocalKey(raw: string): string | null {
  const key = emailKey(raw);
  if (key === null) return null;
  return splitEmail(key)?.local ?? null;
}

/** True when every character of the string is a digit. */
export function isAllDigits(s: string): boolean {
  return s.length > 0 && /^\d+$/.test(s);
}

/**
 * Role-mailbox detector. Accepts a full email or a bare local part. Matches the
 * known list, any `noreply`/`no-reply`/`do-not-reply` prefix, and any domain
 * containing `noreply`.
 */
export function isRoleMailbox(emailOrLocal: string): boolean {
  const s = normaliseEmail(emailOrLocal) ?? emailOrLocal.trim().toLowerCase();
  const at = s.indexOf('@');
  const local = (at >= 0 ? s.slice(0, at) : s).split('+')[0] ?? '';
  const domain = at >= 0 ? s.slice(at + 1) : '';
  if (ROLE_MAILBOXES.has(local)) return true;
  const stem = local.replace(/[-_.]/g, '');
  if (ROLE_MAILBOXES.has(stem)) return true;
  if (ROLE_LOCAL_PATTERNS.some((pattern) => pattern.test(stem) || pattern.test(local))) return true;
  if (ROLE_DOMAIN_PATTERNS.some((pattern) => pattern.test(domain))) return true;
  return false;
}

/**
 * Decode a GitHub noreply address to its login. Handles both the current
 * `ID+login@users.noreply.github.com` and the legacy `login@users.noreply.github.com`
 * forms. Returns the lowercased login, or `null`.
 */
export function decodeGithubNoreply(raw: string): string | null {
  const email = normaliseEmail(raw);
  if (email === null) return null;
  const m = GITHUB_NOREPLY.exec(email);
  return m?.[2] ?? null;
}

/** True when the address is a GitHub noreply address. */
export function isGithubNoreply(raw: string): boolean {
  return decodeGithubNoreply(raw) !== null;
}

/** Shared catalogue policy, also named for callers outside the matcher. */
export const isRoleAddress = isRoleMailbox;
