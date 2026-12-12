/**
 * Every URL this app renders came from somewhere the customer does not control:
 * a Slack profile field, a GitHub blog link, a Discourse website, a CSV cell, a
 * caller's push to `/community/v1`. React escapes text, so a hostile display
 * name is only ever text — but an `href` is not text, and `javascript:alert(1)`
 * in a bio becomes script execution the moment somebody clicks the link.
 *
 * So there is exactly one way to turn a stored string into an `href`, and it is
 * an allowlist rather than a blocklist. `javascript:` is the famous one; the
 * ones that catch people out are `data:text/html,…` (same-origin document),
 * `vbscript:` (still alive in some embedders) and `blob:`. A list of schemes to
 * refuse is a list somebody has to keep up to date; a list of three to accept is
 * not.
 *
 * Two other boundaries:
 *
 * - It does not strip or rewrite the URL to make it safe. A URL that does not
 *   pass is rendered as *text*, which is the honest outcome: the operator can
 *   still read what the source claimed, and can still copy it if they mean to.
 *   Silently dropping it would hide data we hold about a member.
 * - Images use stored thumbnails from authenticated OCMGR endpoints. Source
 *   URLs are only followed by the server's bounded image fetcher.
 */

/** The only three schemes that may become an `href`. */
const ALLOWED = new Set(['http:', 'https:', 'mailto:']);

/**
 * The URL, if it is safe to put in an `href`; otherwise `undefined`.
 *
 * Leading control characters and whitespace are stripped before parsing,
 * because browsers strip them too — `"javascript:alert(1)"` is a live
 * `javascript:` URL to a browser and a mystery string to a naive parser, and
 * matching the browser's own leniency is the point of doing this at all. The
 * same goes for case and for embedded tabs and newlines, which browsers remove
 * from URLs entirely ("java\nscript:").
 */
export function safeHref(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  // Written as a codepoint filter rather than a regular expression: a character
  // class of literal control characters is exactly what the linter's
  // no-control-characters-in-regex rule exists to catch, and it is right to —
  // the class is unreadable and one stray byte off being wrong. This says what
  // it removes: everything below the space, and DEL.
  const trimmed = Array.from(raw)
    .filter((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return code > 0x1f && code !== 0x7f;
    })
    .join('')
    .trim();
  if (trimmed === '') return undefined;
  let parsed: URL;
  try {
    // A bare `example.com/x` has no scheme and is not a URL; it is also what a
    // Slack "website" field usually contains. Assume https rather than refuse,
    // which is what every browser address bar does with the same input.
    parsed = new URL(/^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? trimmed : `https://${trimmed}`);
  } catch {
    return undefined;
  }
  if (!ALLOWED.has(parsed.protocol)) return undefined;
  return parsed.href;
}

/**
 * What a link should read as: the host and path, without the scheme's noise.
 *
 * `https://github.com/priyar` → `github.com/priyar`. Long ones are cut in the
 * middle rather than the end, because the end of a profile URL is the part that
 * identifies the person.
 */
export function displayUrl(raw: string, max = 44): string {
  const href = safeHref(raw);
  const shown =
    href === undefined
      ? raw
      : href
          .replace(/^https?:\/\//, '')
          .replace(/\/$/, '')
          .replace(/^mailto:/, '');
  if (shown.length <= max) return shown;
  const head = Math.ceil((max - 1) / 2);
  return `${shown.slice(0, head)}…${shown.slice(shown.length - (max - 1 - head))}`;
}

/**
 * A profile value as a string, whatever the source actually put there.
 *
 * `profile` is `Record<string, string | string[]>` in the OpenAPI document, and
 * that is a promise about what the API *returns*, not about what a CSV column
 * or a `/community/v1` push may have stored under a less strict schema. A
 * number renders fine; an object throws "Objects are not valid as a React
 * child" and takes the whole page down with it, because a single uncaught
 * render error unmounts a React tree entirely. One coercion here is cheaper
 * than a blank member page.
 */
export function profileText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map((v) => profileText(v)).join(', ');
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/** Activity refs may be repo names or opaque IDs, never inferred hostnames. */
export function activityHref(event: { url?: string; ref?: string }): string | undefined {
  for (const candidate of [event.url, event.ref]) {
    if (candidate && /^https?:\/\//i.test(candidate.trim())) {
      const href = safeHref(candidate);
      if (href) return href;
    }
  }
  return undefined;
}
