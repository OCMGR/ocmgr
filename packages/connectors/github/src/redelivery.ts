/** App-level recovery with tenant-bound claim dispatch. No installation tokens. */
import { policyFetch, readJsonBounded, readTextBounded } from '@ocmgr/egress';
import { z } from 'zod';
import { githubAppJwt } from './app.js';
import { GitHubAppError } from './errors.js';

/**
 * GitHub's delivery ids are 64-bit integers past 2^53, so `JSON.parse` rounds
 * them to the id of a delivery that does not exist. Keep the digits GitHub sent.
 * `context` (JSON.parse source text access) is in every supported Node, but not
 * yet in TypeScript's library types.
 */
const exactDeliveryId = (key: string, value: unknown, context?: { source?: string }) =>
  key === 'id' && typeof value === 'number' ? (context?.source ?? String(value)) : value;

const Delivery = z.object({
  id: z.string().regex(/^[1-9]\d{0,19}$/),
  guid: z.string().min(1).max(200),
  installation_id: z.number().nullable(),
  delivered_at: z.iso.datetime({ offset: true }),
  status_code: z.number().int().nullable(),
});
export type GitHubHookDelivery = z.infer<typeof Delivery>;
export const GITHUB_REDELIVERY_MAX_PAGES = 5;
export const GITHUB_REDELIVERY_LOOKBACK_MS = 24 * 60 * 60 * 1000;

export async function redeliverGitHubFailures(options: {
  appId: string;
  pem: string;
  installationId?: number;
  since: string;
  limit: number;
  dryRun: boolean;
  /** Internal automatic-recovery checkpoint; public results remain counts only. */
  cursor?: string | undefined;
  onTruncated?: (reason: 'requests' | 'pages' | 'time', cursor?: string) => void;
  /** Atomically skip received/previously claimed GUIDs and persist intent before POST. */
  claim: (
    delivery: GitHubHookDelivery,
    dryRun: boolean,
    readPayload: () => Promise<unknown>,
  ) => Promise<boolean>;
  fetch?: typeof fetch;
  now?: () => number;
}) {
  const now = options.now ?? Date.now;
  const started = now();
  const since = Date.parse(options.since);
  if (!Number.isFinite(since) || since < started - GITHUB_REDELIVERY_LOOKBACK_MS || since > started)
    throw new GitHubAppError('Redelivery lookback must be within the last 24 hours.');
  const limit = Math.max(1, Math.min(50, options.limit));
  const token = githubAppJwt(options.appId, options.pem, started);
  const fetcher = options.fetch ?? policyFetch;
  const signal = AbortSignal.timeout(60_000);
  const request = async (path: string, method = 'GET') => {
    let response: Response;
    try {
      response = await fetcher(`https://api.github.com${path}`, {
        method,
        headers: {
          accept: 'application/vnd.github+json',
          authorization: `Bearer ${token}`,
          'x-github-api-version': '2022-11-28',
        },
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
      });
    } catch {
      throw new GitHubAppError('GitHub hook delivery request could not be completed.');
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw new GitHubAppError(`GitHub hook delivery request failed (${response.status}).`);
    }
    return response;
  };
  const result = {
    scanned: 0,
    eligible: 0,
    requested: 0,
    skipped: 0,
    failed: 0,
    pages: 0,
    truncated: false,
    dryRun: options.dryRun,
  };
  let cursor = options.cursor;
  let path: string | undefined = '/app/hook/deliveries?per_page=100';
  if (cursor) path += `&cursor=${encodeURIComponent(cursor)}`;
  const truncate = (reason: 'requests' | 'pages' | 'time') => {
    result.truncated = true;
    options.onTruncated?.(reason, cursor);
    return result;
  };
  const seen = new Set<string>();
  while (path && result.pages < GITHUB_REDELIVERY_MAX_PAGES && now() - started < 55_000) {
    const response = await request(path);
    const text = await readTextBounded(response);
    let body: unknown;
    try {
      body = JSON.parse(text, exactDeliveryId);
    } catch {
      throw new GitHubAppError('GitHub returned unreadable hook deliveries.');
    }
    const parsed = z.array(Delivery).max(100).safeParse(body);
    if (!parsed.success) throw new GitHubAppError('GitHub returned invalid hook deliveries.');
    result.pages++;
    for (const delivery of parsed.data) {
      if (now() - started >= 55_000) {
        return truncate('time');
      }
      result.scanned++;
      if (
        (options.installationId !== undefined &&
          delivery.installation_id !== options.installationId) ||
        Date.parse(delivery.delivered_at) < since ||
        Date.parse(delivery.delivered_at) > started ||
        (delivery.status_code !== null &&
          delivery.status_code !== 429 &&
          (delivery.status_code < 500 || delivery.status_code >= 600)) ||
        seen.has(delivery.guid)
      )
        continue;
      seen.add(delivery.guid);
      if (
        !(await options.claim(delivery, options.dryRun, async () => {
          const detail = z
            .object({
              guid: z.string(),
              installation_id: z.number().nullable(),
              request: z.object({ payload: z.unknown() }),
            })
            .safeParse(await readJsonBounded(await request(`/app/hook/deliveries/${delivery.id}`)));
          if (
            !detail.success ||
            detail.data.guid !== delivery.guid ||
            detail.data.installation_id !== delivery.installation_id
          )
            throw new GitHubAppError('GitHub returned an invalid hook delivery.');
          return detail.data.request.payload;
        }))
      ) {
        result.skipped++;
        continue;
      }
      result.eligible++;
      if (!options.dryRun) {
        try {
          const accepted = await request(`/app/hook/deliveries/${delivery.id}/attempts`, 'POST');
          void accepted.body?.cancel().catch(() => undefined);
          result.requested++;
        } catch {
          // The outcome may be uncertain. The durable intent prevents a repeat.
          result.failed++;
        }
      }
      if (result.eligible >= limit || now() - started >= 55_000) {
        return truncate(result.eligible >= limit ? 'requests' : 'time');
      }
    }
    const next = /<([^>]+)>;\s*rel="next"/.exec(response.headers.get('link') ?? '')?.[1];
    path = undefined;
    if (next) {
      const url = new URL(next);
      if (url.origin !== 'https://api.github.com' || url.pathname !== '/app/hook/deliveries')
        throw new GitHubAppError('GitHub returned an invalid delivery pagination link.');
      cursor = url.searchParams.get('cursor') ?? undefined;
      if (cursor) path = `/app/hook/deliveries?per_page=100&cursor=${encodeURIComponent(cursor)}`;
    }
  }
  return path ? truncate(result.pages >= GITHUB_REDELIVERY_MAX_PAGES ? 'pages' : 'time') : result;
}
