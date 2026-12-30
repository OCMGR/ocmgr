import { canonicalUrl } from './normalise/url.js';

/** Polling and webhook URLs can differ by campaign parameters. Keep explicit
 * event selectors, including the spelling and case of their values. A null
 * result leaves ordinary path-based event IDs on their original keys. */
export function gradualQueryEventKey(resource: string): string | null {
  if (!resource.includes('?')) return null;
  const url = URL.parse(resource);
  if (!url || !['https:', 'http:'].includes(url.protocol)) return null;
  const selectors = new URLSearchParams();
  for (const [name, value] of url.searchParams)
    if (/^(?:event[_-]?)?id$/i.test(name) && value) selectors.append(name, value);
  if (!selectors.size) return null;
  selectors.sort();
  const base = canonicalUrl(url.origin + url.pathname);
  return base ? `site:${base}?${selectors}` : null;
}
