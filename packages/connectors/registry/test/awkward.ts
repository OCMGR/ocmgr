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
  /** Why a repeated remote page is outside this connector’s contract. */
  trustsPage?: string;
  /**
   * A source that never serves a short or empty page before its last one
   * (`full`), or a connector that refuses such a page with an error (`refuses`).
   */
  gaps?: { full: string } | { refuses: RegExp; reason: string };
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
  const pages = replay<Response>();
  return async (input, init) => {
    const url = new URL(String(input));
    const body = String(init?.body);
    const query = Object.fromEntries(url.searchParams);
    let path = url.pathname;
    if (body.startsWith('{')) {
      const graphql = JSON.parse(body);
      path += graphql.query;
      Object.assign(query, graphql.variables);
    }
    const response = pages(path, query, () => {
      const answer = route(url, body);
      return answer instanceof Response ? answer : Response.json(answer);
    });
    return response.clone();
  };
}
const PAGE_KEY =
  /^(page|pageIndex|cursor|starting_after|pagination_cursor|after|before|offset|page_?token|next_?page_?token|page\[.*|discussionID)$/i;
/** Serves a list's first page again for every later one, while {@link walking} says so. */
export function replay<T>() {
  const pages = new Map<string, { position: string; answer: T }>();
  return (path: string, query: Record<string, unknown>, read: () => T): T => {
    if (!walking.repeat?.test(path)) return read();
    const position = JSON.stringify(Object.entries(query).filter(([key]) => PAGE_KEY.test(key)));
    const rest = Object.entries(query).filter(([key]) => !PAGE_KEY.test(key));
    const list = path + JSON.stringify(rest);
    const first = pages.get(list);
    if (first && first.position !== position) {
      walking.replayed = true;
      return first.answer;
    }
    const answer = read();
    pages.set(list, { position, answer });
    return answer;
  };
}
/** A row the source counts but does not list: deleted, hidden or filtered out. */
export const UNLISTED = '999';
const unlisted = new RegExp(`${UNLISTED}(?!\\d)`);
export function page<T>(rows: T[], size: number, n: number) {
  return rows.slice(size * (n - 1), size * n).filter((row) => !unlisted.test(JSON.stringify(row)));
}
/** How {@link collect} walks. Set for one suite, which runs its cases serially. */
export const walking = { readTwice: false, repeat: null as RegExp | null, replayed: false };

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
      const store = { ...ctx.pieceStore };
      let result = await connector.backfill(ctx, cursor);
      if (walking.readTwice) {
        // The process stopped after reading this page and before saving it, so
        // the next one starts from the saved cursor and the saved state.
        ctx.pieceStore = store;
        result = await connector.backfill({ ...ctx, ingestRunId: 'next-run' }, cursor);
      }
      out.walk.push(result);
      if (result.pieceStore) ctx.pieceStore = result.pieceStore;
      // A cursor is stored as JSON and parsed again before the next page.
      cursor =
        result.nextCursor === null
          ? null
          : connector.cursorSchema.parse(JSON.parse(JSON.stringify(result.nextCursor)));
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
