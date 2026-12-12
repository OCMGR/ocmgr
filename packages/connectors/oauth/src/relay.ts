import { isIP } from 'node:net';
import { getDomain } from 'tldts';
import { z } from 'zod';
import { OAuthStateError } from './state.js';

export const CellSlug = z
  .string()
  .max(63)
  .regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/, {
    message:
      'must start with a lowercase letter and use lowercase letters, digits or single internal hyphens',
  });
export const OAuthRelayOrigin = z.string().refine((value) => {
  try {
    const url = new URL(value);
    return (
      /^https?:\/\/[^/?#\\]+\/?$/.test(value) &&
      !/[\s@]/.test(value) &&
      !url.username &&
      !url.password &&
      (url.protocol === 'https:' ||
        (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
    );
  } catch {
    return false;
  }
}, 'must be an https origin without path, query, fragment or credentials (loopback http is allowed)');

export interface OAuthRelay {
  origin: string;
  slug: string;
}

export function oauthRelayFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): OAuthRelay | undefined {
  const origin = env.OCMGR_OAUTH_RELAY_URL || undefined;
  const slug = env.OCMGR_CELL_SLUG || undefined;
  if (origin === undefined && slug === undefined) return undefined;
  if (origin === undefined || slug === undefined)
    throw new Error('OCMGR_OAUTH_RELAY_URL and OCMGR_CELL_SLUG must be set together.');
  return { origin: OAuthRelayOrigin.parse(origin), slug: CellSlug.parse(slug) };
}

export function relayState(slug: string | undefined, state: string): string {
  return slug === undefined ? state : `${CellSlug.parse(slug)}.${state}`;
}

export function stripRelayState(raw: string, slug: string | undefined): string {
  if (!raw.includes('.')) return raw;
  const match = /^([a-z][a-z0-9-]{0,62})\.([A-Za-z0-9_-]{43})$/.exec(raw);
  if (!match || match[1] !== slug) throw new OAuthStateError('not_found');
  return match[2] as string;
}

/** Narrowest cookie domain shared by the cell and its relay. */
export function oauthRelayCookieDomain(publicUrl: string, relay?: OAuthRelay): string | undefined {
  if (!relay) return undefined;
  const hosts = [new URL(publicUrl).hostname, new URL(relay.origin).hostname];
  if (
    hosts.some(
      (host) =>
        host.endsWith('.') ||
        host === 'localhost' ||
        host.endsWith('.localhost') ||
        isIP(host.replace(/^\[|\]$/g, '')),
    )
  )
    return undefined;
  const [cellDomain, controlDomain] = hosts.map((host) =>
    getDomain(host, { allowPrivateDomains: true }),
  );
  if (!cellDomain || cellDomain !== controlDomain) return undefined;
  const [cell, control] = hosts.map((host) => host.split('.').reverse());
  const shared: string[] = [];
  for (let i = 0; cell?.[i] && cell[i] === control?.[i]; i++) shared.push(cell[i] as string);
  return `.${shared.reverse().join('.')}`;
}
