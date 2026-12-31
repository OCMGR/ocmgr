import { type ConnectorContext, ConnectorRateLimitError, ConnectorRequestError } from '@ocmgr/core';
import {
  policyFetch,
  ResponseBodyTimeoutError,
  readJsonBounded,
  refusedDestination,
} from '@ocmgr/egress';
import { z } from 'zod';
import type { BettermodeConfig } from './config.js';
export type Fetch = typeof globalThis.fetch;
const envelope = z.object({
  data: z.record(z.string(), z.unknown()).nullish(),
  errors: z.array(z.unknown()).optional(),
});
export class BettermodeClient {
  private token: string | undefined;
  constructor(
    private readonly ctx: ConnectorContext<BettermodeConfig>,
    private readonly fetch: Fetch = policyFetch,
  ) {}
  private async request(query: string, variables: Record<string, unknown>, authorization: string) {
    let response: Response;
    try {
      response = await this.fetch(
        this.ctx.config.region === 'eu'
          ? 'https://api.bettermode.de'
          : 'https://api.bettermode.com',
        {
          method: 'POST',
          redirect: 'error',
          headers: { authorization, 'content-type': 'application/json' },
          body: JSON.stringify({ query, variables }),
          signal: this.ctx.signal
            ? AbortSignal.any([this.ctx.signal, AbortSignal.timeout(30000)])
            : AbortSignal.timeout(30000),
        },
      );
    } catch (error) {
      throw new ConnectorRequestError(
        'network',
        'Bettermode API request failed.',
        refusedDestination(error),
      );
    }
    if (response.status === 429) {
      // `Retry-After` is delta-seconds *or* an HTTP-date (RFC 9110 §10.2.3).
      // Parsing dates as numbers would use the 60s fallback and exhaust retries
      // before a longer rate-limit window ends.
      const raw = response.headers.get('retry-after');
      const numeric = raw === null ? Number.NaN : Number(raw);
      const now = Date.now();
      const seconds = Number.isFinite(numeric)
        ? numeric
        : raw !== null && Number.isFinite(Date.parse(raw))
          ? Math.ceil((Date.parse(raw) - now) / 1000)
          : Number.NaN;
      throw new ConnectorRateLimitError(
        Number.isFinite(seconds) && seconds > 0 ? Math.min(86400, Math.ceil(seconds)) : 60,
      );
    }
    if (!response.ok)
      throw new ConnectorRequestError(
        response.status,
        `Bettermode API returned HTTP ${response.status}.`,
      );
    let data: z.infer<typeof envelope>;
    try {
      data = envelope.parse(await readJsonBounded(response));
    } catch (error) {
      throw new ConnectorRequestError(
        error instanceof ResponseBodyTimeoutError ? 'network' : 'response',
        'Bettermode returned an invalid GraphQL response.',
      );
    }
    // Partial GraphQL success may hide permission failures. Never checkpoint it.
    if (data.errors?.length || !data.data)
      throw new Error(
        'Bettermode GraphQL query failed; check app installation, permissions and schema compatibility.',
      );
    return data.data;
  }
  async query(query: string, variables: Record<string, unknown> = {}) {
    if (!this.token) {
      const { clientId, clientSecret } = this.ctx.credentials;
      if (!clientId || !clientSecret)
        throw new Error(
          'Bettermode clientId and clientSecret must be stored in the connection vault.',
        );
      const result = await this.request(
        'query OcmgrToken($id: String!) { limitedToken(context: NETWORK, networkId: $id, entityId: $id) { accessToken } }',
        { id: this.ctx.config.networkId },
        `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
      );
      this.token = z
        .object({ accessToken: z.string().min(1) })
        .parse(result.limitedToken).accessToken;
    }
    // Token lives only for one bounded page; the next page reauthenticates, so restart/expiry cannot strand a cursor.
    return this.request(query, variables, `Bearer ${this.token}`);
  }
}
