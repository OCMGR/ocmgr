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

import { bindNavigation } from '../api/browser-session.js';

/** Web destinations must be explicit. A provider response may also name
 * a local path such as /connect/slack/start. Never infer a host from an ID. */
export function webHref(raw: unknown, allowLocal = false): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim();
  if (
    !value ||
    /[\\<>]/.test(value) ||
    Array.from(value).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
  )
    return undefined;
  const local = allowLocal && value.startsWith('/') && !value.startsWith('//');
  if (!local && !/^https?:\/\/[^/]/i.test(value)) return undefined;
  const url = URL.parse(value, local ? globalThis.location.origin : undefined);
  if (!url || url.username || url.password || !['http:', 'https:'].includes(url.protocol))
    return undefined;
  return url.href;
}

/** Connector and gateway authorization always starts on the instance. The
 * server binds the attempt to the session before redirecting to the vendor. */
export function connectionHref(raw: unknown): string | undefined {
  const href = webHref(raw, true);
  if (!href) return undefined;
  const url = new URL(href);
  if (
    url.origin !== globalThis.location.origin ||
    !/^\/connect\/(?:[a-z0-9-]|%3a|:)+\/start$/i.test(url.pathname)
  )
    return undefined;
  bindNavigation(url);
  return url.href;
}

const SOCIAL_ENDPOINTS = {
  github: 'https://github.com/login/oauth/authorize',
  slack: 'https://slack.com/openid/connect/authorize',
};

/** The caller displays a retryable error if a response names another destination. */
export function providerHref(
  raw: unknown,
  purpose: 'connect' | 'sso' | 'github' | 'slack',
): string {
  const href = purpose === 'connect' ? connectionHref(raw) : webHref(raw, purpose === 'sso');
  if (href) {
    const url = new URL(href);
    if (purpose === 'connect') return href;
    const endpoint =
      purpose === 'sso'
        ? `${globalThis.location.origin}/auth/sso/start`
        : SOCIAL_ENDPOINTS[purpose];
    if (url.origin + url.pathname === endpoint) return href;
  }
  throw new Error('The provider returned an invalid authorization URL.');
}

/** Return only an absolute local path. Re-check after URL dot-segment
 * normalization, since the result will be parsed again by location.assign. */
export function localCallback(value: string | null, fallback = '/') {
  const safe = (candidate: string) => {
    const href = webHref(candidate, true);
    if (!href) return null;
    const url = new URL(href);
    if (
      url.origin !== globalThis.location.origin ||
      /^\/(?:\/|%(?:25)*(?:2f|5c)|l\/)/i.test(url.pathname)
    )
      return null;
    return url.pathname + url.search + url.hash;
  };
  return (value && safe(value)) || safe(fallback) || '/';
}

/** Profiles can also contain mailto links and bare websites such as example.com. */
export function safeHref(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim();
  if (/^mailto:/i.test(value)) return URL.parse(value)?.href;
  if (!value || /^[/?#]/.test(value)) return undefined;
  return webHref(/^[a-z][a-z0-9+.-]*:/i.test(value) ? value : `https://${value}`);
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
  return webHref(event.url) ?? webHref(event.ref);
}
