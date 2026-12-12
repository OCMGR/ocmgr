import { z } from 'zod';

// The base URL is ordinary configuration. It is shown to readers and can be
// used to build profile links. Authentication belongs in the connection vault.
export const ConnectorBaseUrl = z.url().refine(
  (raw) => {
    const url = URL.parse(raw);
    return (
      url !== null &&
      (url.protocol === 'https:' || url.protocol === 'http:') &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    );
  },
  { message: 'Use an HTTP(S) base URL without credentials, a query or a fragment.' },
);

/** Limit credential-bearing API calls to vendor hosts, or a local test server. */
export function vendorBaseUrl(hosts: readonly string[], fallback: string) {
  return ConnectorBaseUrl.refine(
    (raw) => {
      const url = URL.parse(raw);
      if (!url) return false;
      const host = url.hostname.toLowerCase();
      if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]') return true;
      return url.protocol === 'https:' && hosts.some((h) => host === h || host.endsWith(`.${h}`));
    },
    { message: `baseUrl must be HTTPS on ${hosts.join(' or ')} or a loopback test address.` },
  ).default(fallback);
}
