/**
 * The identity provider's everyday name for the "Via …" chip. The issuer URL is
 * what Datum trusts; the chip only has to be recognisable, so unknown hosts
 * show their hostname.
 */
export function idpLabel(issuer: string): string {
  let host: string;
  try {
    host = new URL(issuer).hostname;
  } catch {
    return issuer;
  }
  if (/(^|\.)okta(preview)?\.com$/.test(host) || /(^|\.)okta-emea\.com$/.test(host)) return 'Okta';
  if (host === 'login.microsoftonline.com' || host.endsWith('.ciamlogin.com')) return 'Entra ID';
  if (host === 'accounts.google.com') return 'Google';
  if (/(^|\.)auth0\.com$/.test(host)) return 'Auth0';
  if (/(^|\.)onelogin\.com$/.test(host)) return 'OneLogin';
  if (/(^|\.)pingone\.(com|eu|asia|ca)$/.test(host)) return 'PingOne';
  return host;
}
