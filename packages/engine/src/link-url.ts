/** What a tracked link's addresses are: its own, and the one it sends a visitor to. */
import { type LinkSettings, setQueryValue } from '@ocmgr/core';

export function linkBase(settings: LinkSettings, host: string, slug: string): string {
  return host === settings.instanceHost
    ? `${settings.instanceScheme}://${host}/l/${slug}`
    : `https://${host}/${slug}`;
}

export function finalUrl(link: {
  targetUrl: string;
  utmPolicy: string;
  utmSource: string;
  utmMedium: string;
  utmCampaign: string | null;
  utmContent: string;
  utmTerm: string | null;
}): string {
  const url = new URL(link.targetUrl);
  // A pasted destination may contain a previous visitor's token. Only the
  // redirect can add a fresh one after checking GPC and the user agent.
  if (url.searchParams.has('oc_click')) setQueryValue(url, 'oc_click', null);
  if (link.utmPolicy === 'off') return url.href;
  const pairs: [string, string | null][] = [
    ['utm_source', link.utmSource],
    ['utm_medium', link.utmMedium],
    ['utm_campaign', link.utmCampaign],
    ['utm_content', link.utmContent],
    ['utm_term', link.utmTerm],
  ];
  for (const [key, value] of pairs) {
    // Campaigns can be explicitly cleared. A term, by contrast, is optional
    // at creation and an omitted term leaves the destination's own one intact.
    if (value === null && key !== 'utm_campaign') continue;
    if (link.utmPolicy === 'override' || (value !== null && !url.searchParams.has(key)))
      setQueryValue(url, key, value);
  }
  return url.href;
}
