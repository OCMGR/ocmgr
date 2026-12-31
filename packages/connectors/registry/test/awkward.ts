import type {
  BackfillPage,
  Connector,
  ConnectorContext,
  WebhookRequest,
  WebhookResult,
} from '@ocmgr/core';

export interface Row {
  id: string;
  author: string;
  name: string | null;
  given: string | null;
  family: string | null;
  fallback: string;
  title: string | null;
  text: string;
  url: string;
  time: string | null;
  seconds: string | null;
  unix: number | string | null;
  whole: number | string | null;
  micros: number | string | null;
  upper: boolean;
}
export interface Input {
  rows: Row[];
  size: number;
}
export interface Output {
  walk: BackfillPage[];
  hook: WebhookResult[];
  errors: string[];
  migration?: {
    records: {
      id: string;
      contactId?: string | undefined;
      occurredAt?: string | undefined;
      attributes: Record<string, string>;
    }[];
  }[];
  enrichment?: Record<string, unknown>;
}
export type PresenceChange = {
  input: string;
  source: 'walk' | 'hook';
  reason: string;
  action: 'remove' | 'add';
  activities?: [string, string, string[] | null][];
  fragments?: (string | [string, 'joined_at', string])[];
};
export interface Case {
  changes?: PresenceChange[];
  repeatStops?: { inputs: string[]; error: string; reason: string }[];
  jobTitlePlaceholder?: string;
  kind: string;
  variant?: string;
  read(input: Input): Promise<Output>;
  limits?: number[];
  spelling?: boolean;
  fallback?: boolean;
  title?: boolean;
  name?: boolean;
  profileOnly?: string;
  hookOnly?: string;
  unrelatedHook?: string;
  // An exception changes exactly one expectation. It must still disagree with the normal check.
  exception?:
    | { check: 1; provider: string }
    | { check: 7; known: string; source: 'walk' | 'hook'; input: 'offset' | 'case' };
  // Strict pages are an alternative contract of check 2, not a skip.
  stop?: { reason: string; error: RegExp; inputs: string[] };
  newest?: boolean;
}
export const now = '2026-10-01T12:00:00.000Z';
export const baseUrl = 'https://community.example.com';
export function context<C>(
  config: C,
  credentials: Record<string, string> = {},
): ConnectorContext<C> {
  return {
    config,
    credentials,
    connectionId: '11111111-1111-4111-8111-111111111111',
    ingestRunId: 'run',
    now: () => now,
    webhookVerified: true,
  };
}
export function request(
  body: unknown,
  headers: Record<string, string> = {},
  url = 'https://example.com/hook',
): WebhookRequest {
  return { method: 'POST', url, headers, rawBody: JSON.stringify(body) };
}
export function transport(route: (url: URL, body: string) => unknown): typeof fetch {
  return async (input, init) => Response.json(route(new URL(String(input)), String(init?.body)));
}
export function page<T>(rows: T[], size: number, n: number) {
  return rows.slice(size * (n - 1), size * n);
}

// Keep whole pages (including transient bodies, events and state) for the deep checks.
// A rejected page still has a prefix of successfully emitted pages. Keep that too.
export async function collect<C, P, D>(
  connector: Connector<C, P, D>,
  ctx: ConnectorContext<C>,
  requests: WebhookRequest[] = [],
): Promise<Output> {
  const out: Output = { walk: [], hook: [], errors: [] };
  const live = { ...ctx };

  let cursor: P | null = null;
  try {
    do {
      if (out.walk.length >= 100) throw RangeError('walk exceeded 100 pages');
      const result = await connector.backfill(ctx, cursor);
      out.walk.push(result);
      if (result.pieceStore) ctx.pieceStore = result.pieceStore;
      cursor = result.nextCursor;
    } while (cursor !== null);
  } catch (e) {
    if (e instanceof RangeError || e instanceof TypeError) throw e;
    out.errors.push(`walk ${String(e)}`);
  }
  for (const req of requests) {
    if (!connector.handleWebhook) throw Error('missing webhook');
    try {
      out.hook.push(await connector.handleWebhook(live, req));
    } catch (e) {
      if (e instanceof RangeError || e instanceof TypeError) throw e;
      out.errors.push(`hook ${String(e)}`);
    }
  }
  return out;
}
