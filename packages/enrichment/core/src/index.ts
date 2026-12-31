import { domainToASCII } from 'node:url';
import { canonicalHost, isFreemailDomain, stripIdnaIgnored } from '@ocmgr/core';
import { fetchForKind, readJsonBounded } from '@ocmgr/egress';
import { z } from 'zod';
export const ProviderId = z.enum(['pdl', 'apollo', 'mcp']);
export type ProviderId = z.infer<typeof ProviderId>;
/** An employer lookup key is a DNS name. Compare Unicode and A-label spellings in ASCII. */
export const EnrichmentDomain = z
  .string()
  .max(2048) // Provider text limit before IDNA. The DNS length applies to the ASCII result below.
  .transform(stripIdnaIgnored)
  // domainToASCII parses a host and can discard an ASCII path or query. Require
  // bare DNS syntax for ASCII input and let IDNA validate non-ASCII characters in context.
  .pipe(z.string().regex(/^(?:[A-Za-z0-9.-]|\P{ASCII})+$/u))
  .transform((domain) => domainToASCII(domain).replace(/\.$/, ''))
  .pipe(
    z
      .string()
      .max(253)
      .regex(
        /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{0,58}[a-z0-9])$/,
      ),
  )
  .refine((domain) => !isFreemailDomain(domain), 'Use an employer domain');
export const EnrichmentKey = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('domain'), value: EnrichmentDomain }),
  z.strictObject({ kind: z.literal('email'), value: z.email().max(320) }),
  z.strictObject({
    kind: z.literal('linkedin'),
    value: z
      .url()
      .max(2048)
      .refine((v) => {
        const u = new URL(v);
        return (
          u.protocol === 'https:' &&
          /^(www\.)?linkedin\.com$/.test(u.hostname) &&
          /^\/in\/[^/]+\/?$/.test(u.pathname) &&
          !u.username &&
          !u.password &&
          !u.search &&
          !u.hash
        );
      }, 'Use a canonical LinkedIn person URL'),
  }),
]);
export type EnrichmentKey = z.infer<typeof EnrichmentKey>;
export const EnrichmentField = z.enum([
  'email',
  'name',
  'title',
  'company',
  'location_city',
  'location_country',
  'url',
  'employees',
]);
export const EnrichmentProvenance = z.strictObject({
  server: z.string().max(253),
  tool: z.string().min(1).max(128),
});
export const EnrichmentObservation = EnrichmentProvenance.extend({ observedAt: z.iso.datetime() });
export type EnrichmentObservation = z.infer<typeof EnrichmentObservation>;
export const EnrichmentResult = z.strictObject({
  fragments: z
    .array(z.strictObject({ field: EnrichmentField, value: z.string().min(1).max(2048) }))
    .max(8),
  organisationDomain: z.string().max(253).optional(),
  provenance: EnrichmentProvenance.optional(),
});
export type EnrichmentResult = z.infer<typeof EnrichmentResult>;
export interface EnrichmentAdapter {
  id: ProviderId;
  /** Separate configurations cannot reuse each other's cached result or miss. */
  cacheNamespace?: string;
  costRank: number;
  keyKinds: readonly EnrichmentKey['kind'][];
  rateLimit: number;
  fieldsReturned: readonly z.infer<typeof EnrichmentField>[];
  supports(kind: EnrichmentKey['kind']): boolean;
  lookup(key: EnrichmentKey, apiKey: string): Promise<EnrichmentResult | null>;
  verify(apiKey: string): Promise<boolean>;
}
export class EnrichmentError extends Error {
  constructor(
    readonly kind: 'network' | 'http' | 'rate_limit' | 'invalid_response',
    readonly status?: number,
    readonly retryAfterSeconds?: number,
    /** Protocol setup failed before any lookup was sent; it cannot spend a lookup unit. */
    readonly beforeLookup = false,
  ) {
    super(
      kind === 'network'
        ? 'Enrichment provider could not be reached'
        : kind === 'rate_limit'
          ? 'Enrichment provider rate limit'
          : kind === 'invalid_response'
            ? 'Enrichment provider returned an invalid response'
            : 'Enrichment provider refused the request',
    );
    this.name = 'EnrichmentError';
  }
}
export interface ProviderOptions {
  egress?: 'allow' | 'deny';
  /** Injection seam for fake servers; production adapters pin their origin. */
  fetch?: typeof fetch;
  timeoutMs?: number;
}
export async function providerRequest(
  origin: string,
  path: string,
  apiKey: string,
  init: { method: 'GET' | 'POST' | 'HEAD'; body?: unknown },
  options: ProviderOptions,
): Promise<{ status: number; body: unknown; headers: Headers }> {
  if (!apiKey) throw new EnrichmentError('http', 401);
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), options.timeoutMs ?? 15000);
  try {
    const url = new URL(path, origin);
    if (url.origin !== origin || url.protocol !== 'https:')
      throw new EnrichmentError('invalid_response');
    let response: Response;
    try {
      response = await (options.fetch ?? fetchForKind('enrichment'))(url, {
        method: init.method,
        headers: {
          'x-api-key': apiKey,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        redirect: 'manual',
        signal: abort.signal,
      });
    } catch {
      throw new EnrichmentError('network');
    }
    if (response.status === 429) {
      // Cleanup must neither override the known refusal nor hold the request
      // beyond its deadline when the underlying stream's cancel never settles.
      void response.body?.cancel().catch(() => undefined);
      const raw = response.headers.get('retry-after');
      const seconds =
        raw && /^\d+(?:\.\d+)?$/.test(raw)
          ? Number(raw)
          : raw
            ? (Date.parse(raw) - Date.now()) / 1000
            : 60;
      throw new EnrichmentError(
        'rate_limit',
        429,
        Math.max(1, Math.min(86400, Number.isFinite(seconds) ? Math.ceil(seconds) : 60)),
      );
    }
    if (response.status >= 300 && response.status !== 404) {
      void response.body?.cancel().catch(() => undefined);
      throw new EnrichmentError('http', response.status);
    }
    if (response.status === 404 || init.method === 'HEAD') {
      // Cleanup cannot override a known miss or a headers-only response.
      void response.body?.cancel().catch(() => undefined);
      return { status: response.status, body: null, headers: response.headers };
    }
    const body = await readJsonBounded(response, { maxBytes: 1024 * 1024, signal: abort.signal });
    return { status: response.status, body, headers: response.headers };
  } catch (error) {
    if (error instanceof EnrichmentError) throw error;
    // Only fetch rejecting before a response is refundable. Once headers arrive,
    // an interrupted/aborted body is uncertain spend, just like malformed JSON.
    throw new EnrichmentError('invalid_response');
  } finally {
    clearTimeout(timer);
  }
}
export const object = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
export const textValue = (v: unknown): string | undefined =>
  typeof v === 'string' &&
  !v.includes('\0') &&
  Buffer.from(v, 'utf8').toString('utf8') === v &&
  v.trim().length > 0 &&
  v.trim().length <= 2048
    ? v.trim()
    : undefined;
function enrichmentUrl(v: unknown): URL | undefined {
  const raw = textValue(v);
  if (!raw) return;
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return;
    return url;
  } catch {
    return;
  }
}
export function linkedin(v: unknown): string | undefined {
  const url = enrichmentUrl(v);
  if (!url || canonicalHost(url) !== 'linkedin.com') return;
  const path = /^\/in\/([^/]+)\/?$/.exec(url.pathname);
  // Percent encoding can expand a short Unicode slug past the fragment limit.
  if (path) return textValue(`https://www.linkedin.com/in/${path[1]}`);
}
export function companyDomain(v: unknown): string | undefined {
  const url = enrichmentUrl(v);
  // EnrichmentDomain removes one root dot itself; a second one is a malformed label.
  if (url) return EnrichmentDomain.safeParse(url.hostname.replace(/^www\./, '')).data;
}
export function mappedResult(
  values: Partial<Record<z.infer<typeof EnrichmentField>, unknown>>,
  domain?: unknown,
): EnrichmentResult | null {
  const organisationDomain = companyDomain(domain);
  const fragments: EnrichmentResult['fragments'] = [];
  for (const field of EnrichmentField.options) {
    const raw = values[field];
    const value =
      field === 'url'
        ? linkedin(raw)
        : field === 'employees'
          ? organisationDomain &&
            typeof raw === 'number' &&
            Number.isSafeInteger(raw) &&
            raw > 0 &&
            raw <= 2147483647
            ? String(raw)
            : undefined
          : textValue(raw);
    if (value !== undefined) fragments.push({ field, value });
  }
  return fragments.length
    ? EnrichmentResult.parse({ fragments, ...(organisationDomain ? { organisationDomain } : {}) })
    : null;
}
