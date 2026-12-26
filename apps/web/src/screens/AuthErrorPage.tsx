/**
 * Where a failed sign-in or agent authorisation lands.
 *
 * Better Auth sends errors it cannot hand back to a client to
 * `/?error=<code>&error_description=…`. This page explains the failure using
 * words chosen by code: the library's own description can mislead (an unknown
 * client is reported as "client_id is required"), so it is never shown.
 */
import { useQuery } from '@tanstack/react-query';
import { ssoLookupOptions } from '../api/auth.js';
import { docsUrl } from '../lib/docs.js';
import { usePageTitle } from '../lib/page-title.js';
import { ssoProviderInfo } from '../lib/sso.js';

/** The error code from `/?error=…`, when the page was reached by one. */
export function authErrorCode(search: string): string | null {
  const params = new URLSearchParams(search);
  if (params.has('client_id')) return null; // An authorization request, not its failure.
  const code = params.get('error');
  return code !== null && /^[A-Za-z0-9_'-]{1,100}$/.test(code) ? code : null;
}

const AGENT_CODES = new Set([
  'invalid_client',
  'client_disabled',
  'unauthorized_client',
  'invalid_request',
  'invalid_target',
  'invalid_scope',
  'unsupported_response_type',
  'access_denied',
  'consent_required',
  'login_required',
]);

function explain(
  code: string,
  domain: string | null,
  label: string,
): { title: string; body: string; agent: boolean } {
  switch (code) {
    case 'SSO_REQUIRED':
      return {
        title: `Sign in with ${label}`,
        body: domain
          ? `${domain} requires single sign-on for Datum.`
          : 'Your domain requires single sign-on for Datum.',
        agent: false,
      };
    case 'SIGN_IN_LIMIT':
      return {
        title: 'Too many people are signing in right now',
        body: 'Your sign-in link still works. Wait a minute, then open it from your email again.',
        agent: false,
      };
    case 'INVALID_TOKEN':
    case 'EXPIRED_TOKEN':
    case 'ATTEMPTS_EXCEEDED':
      return {
        title: 'That sign-in link no longer works',
        body: 'Each link works once and for a short time. Enter your email on the sign-in page to get a new one.',
        agent: false,
      };
    case 'sso_request_expired':
      return {
        title: 'That sign-in took too long to finish',
        body: 'Start again to finish signing in to your workspace.',
        agent: false,
      };
    case 'UNVERIFIED_SSO_EMAIL':
      return {
        title: 'Signing in didn’t finish',
        body: 'Verify your email with your identity provider, then sign in again.',
        agent: false,
      };
    case 'MISSING_SSO_EMAIL':
    case 'MISSING_SSO_NAME_ID':
      return {
        title: 'Signing in didn’t finish',
        body: 'Your identity provider did not send an email address or NameID. Ask a workspace owner to check the SAML attribute settings.',
        agent: false,
      };
    case 'SAML_DEPRECATED_ALGORITHM':
      return {
        title: 'Signing in didn’t finish',
        body: 'Your identity provider signed this sign-in with SHA-1, which Datum does not accept. Ask a workspace owner to switch the SAML app to SHA-256.',
        agent: false,
      };
    case 'SSO_DOMAIN_MISMATCH':
      return {
        title: 'Signing in didn’t finish',
        body: domain
          ? `This address isn't on ${domain}, the domain this sign-in is set up for.`
          : "This address isn't on the domain this sign-in is set up for.",
        agent: false,
      };
    case 'UNVERIFIED_SSO_DOMAIN':
      return {
        title: 'Signing in didn’t finish',
        body: "Your workspace's SSO domain isn't verified yet. Ask a workspace owner to verify it, then sign in again.",
        agent: false,
      };
    case 'invalid_client':
      return {
        title: 'This agent isn’t registered with Datum',
        body: 'The agent sent a client ID this instance doesn’t know, often because its registration expired. Remove the Datum connector from your agent, add it again with the same address, and connect.',
        agent: true,
      };
    case 'client_disabled':
    case 'unauthorized_client':
      return {
        title: 'This agent can’t connect',
        body: 'Its registration doesn’t allow signing in this way. Remove the Datum connector from your agent and add it again.',
        agent: true,
      };
    case 'invalid_target':
      return {
        title: 'The agent asked for the wrong address',
        body: 'Connect one workspace at a time, with the address from Settings → Access → Agents & connectors → Connect an agent.',
        agent: true,
      };
    case 'access_denied':
      return {
        title: 'Connection cancelled',
        body: 'Nothing was connected. Start again from your agent when you’re ready.',
        agent: true,
      };
    default:
      return AGENT_CODES.has(code)
        ? {
            title: 'The agent couldn’t connect',
            body: 'Its request wasn’t one Datum can accept. Remove the Datum connector from your agent, add it again, and connect.',
            agent: true,
          }
        : {
            title: 'Signing in didn’t finish',
            body: 'Nothing changed. Go back and try again; if it keeps happening, try another sign-in method.',
            agent: false,
          };
  }
}

export function AuthErrorPage({ code, search = '' }: { code: string; search?: string }) {
  const params = new URLSearchParams(search);
  const providerId = params.get('providerId') ?? '';
  const domain = params.get('ssoDomain') ?? '';
  const validDomain =
    domain.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain);
  const validProvider = /^[A-Za-z0-9_-]{1,128}$/.test(providerId);
  // The label comes from the cell's own public lookup, never from the URL: a
  // crafted link must not be able to put its own words in this heading.
  const { data } = useQuery({
    ...ssoLookupOptions(domain),
    enabled: code === 'SSO_REQUIRED' && validDomain && validProvider,
  });
  const label = data?.sso && data.providerId === providerId ? ssoProviderInfo(data).name : 'SSO';
  const { title, body, agent } = explain(code, validDomain ? domain : null, label);
  usePageTitle(title);
  const restart = validProvider
    ? `/auth/sso/start?providerId=${encodeURIComponent(providerId)}`
    : '/';
  return (
    <div className="flex min-h-screen w-full items-center justify-center bg-ground px-6 py-16">
      <div role="alert" className="flex w-full max-w-[440px] flex-col gap-4">
        <h1 className="text-title font-semibold text-ink">{title}</h1>
        <p className="text-base text-muted">{body}</p>
        <p className="text-fine text-muted">
          Error code: <code className="font-mono">{code}</code>
        </p>
        <div className="flex flex-wrap gap-4 text-base">
          {code === 'sso_request_expired' || code === 'SSO_REQUIRED' ? (
            <a href={restart} className="rounded-control bg-ink px-4 py-2 font-medium text-ground">
              {code === 'SSO_REQUIRED' ? `Continue with ${label}` : 'Start again'}
            </a>
          ) : (
            <a href="/" className="text-accent-text hover:underline">
              Continue to Datum
            </a>
          )}
          {agent && (
            <a
              href={docsUrl('agents/mcp', 'troubleshooting')}
              target="_blank"
              rel="noreferrer"
              className="text-accent-text hover:underline"
            >
              Connection troubleshooting ↗
            </a>
          )}
        </div>
      </div>
    </div>
  );
}
