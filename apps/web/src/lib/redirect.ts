import { bindNavigation } from '../api/browser-session.js';

/** Parse a navigation once, without inferring a scheme or resolving a bare
 * path against the current screen. Only an explicit local path may omit its origin. */
function destination(value: unknown): URL | null {
  if (
    typeof value !== 'string' ||
    value.trim() !== value ||
    /[\\<>]/.test(value) ||
    value.startsWith('//') ||
    !(value.startsWith('/') || /^https?:\/\/[^/]/i.test(value)) ||
    Array.from(value).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
  )
    return null;
  const url = URL.parse(value, globalThis.location.origin);
  return url && !url.username && !url.password ? url : null;
}

/** Connector and gateway authorization starts on this instance. The server
 * binds the attempt to the session before redirecting to the provider. */
export function connectionHref(raw: unknown): string | undefined {
  const url = destination(raw);
  if (
    url?.origin !== globalThis.location.origin ||
    !/^\/connect\/[a-z0-9-]+(?:(?:%3a|:)[a-z0-9-]+)?\/start$/i.test(url.pathname)
  )
    return undefined;
  bindNavigation(url);
  return url.href;
}

/** The control plane's billing page. Another site, so https and nothing else about it is assumed. */
export function manageHref(raw: unknown): string | undefined {
  const url = destination(raw);
  return url?.protocol === 'https:' && url.origin !== globalThis.location.origin
    ? url.href
    : undefined;
}

const SOCIAL_ENDPOINTS = {
  github: 'https://github.com/login/oauth/authorize',
  slack: 'https://slack.com/openid/connect/authorize',
};

export function providerHref(
  raw: unknown,
  purpose: 'connect' | 'sso' | 'github' | 'slack',
): string {
  if (purpose === 'connect') {
    const href = connectionHref(raw);
    if (href) return href;
  } else {
    const url = destination(raw);
    const endpoint =
      purpose === 'sso'
        ? `${globalThis.location.origin}/auth/sso/start`
        : SOCIAL_ENDPOINTS[purpose];
    if (url && url.origin + url.pathname === endpoint) return url.href;
  }
  throw new Error('The provider returned an invalid authorization URL.');
}

/** Match localLanding in the API. Re-check after dot-segment normalization,
 * since the path is parsed again by location.assign. Tracked links leave the app. */
export function localCallback(value: string | null, fallback = '/') {
  const safe = (candidate: string) => {
    if (candidate.length > 8192) return null;
    const url = destination(candidate);
    if (
      !url ||
      url.origin !== globalThis.location.origin ||
      /^\/(?:\/|%(?:25)*(?:2f|5c)|l\/)/i.test(url.pathname)
    )
      return null;
    return url.pathname + url.search + url.hash;
  };
  return safe(value ?? fallback) ?? safe(fallback) ?? '/';
}
