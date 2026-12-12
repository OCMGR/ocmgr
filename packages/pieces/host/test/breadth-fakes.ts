/**
 * Fakes for the reviewed mappings: a piece runtime that answers each request
 * from a table of recorded vendor shapes, and records what it was asked.
 *
 * Nothing here runs a piece. The shapes are the vendors' documented response
 * bodies, wrapped the way the pinned `custom_api_call` returns them
 * (`{status, headers, body}`), so what is under test is the mapping and the host,
 * which is the part this repository owns.
 */
import type { ConnectorContext } from '@ocmgr/core';
import type { PieceInvocation, PieceOutcome } from '@ocmgr/pieces-runner';
import type { PieceConfig, PieceRuntime } from '../src/runtime.js';

export interface Asked {
  kind: string;
  name: string | undefined;
  url: string | undefined;
  query: Record<string, unknown>;
  propsValue: Record<string, unknown>;
}

export type Route = (
  url: string,
  query: Record<string, unknown>,
  invocation: PieceInvocation,
) => PieceOutcome | { status: number; body: unknown } | undefined;

export function fakeRuntime(route: Route): PieceRuntime & { asked: Asked[] } {
  const asked: Asked[] = [];
  return {
    asked,
    invoke: async (_mapping, invocation) => {
      const props = invocation.propsValue as Record<string, unknown>;
      const url = (props.url as { url?: string } | undefined)?.url;
      const query = (props.queryParams as Record<string, unknown> | undefined) ?? {};
      asked.push({ kind: invocation.kind, name: invocation.name, url, query, propsValue: props });
      const answer = route(url ?? '', query, invocation);
      if (answer === undefined) return { ok: false, error: 'http', httpStatus: 404 };
      if ('ok' in answer) return answer;
      if (answer.status >= 400) return { ok: false, error: 'http', httpStatus: answer.status };
      return {
        ok: true,
        result: { status: answer.status, headers: {}, body: answer.body },
        store: {},
      };
    },
  };
}

export function context(config: PieceConfig): ConnectorContext<PieceConfig> {
  return {
    connectionId: 'connection-1',
    ingestRunId: 'run-1',
    config,
    credentials: {
      access_token: 'token',
      secret: 'gateway-secret-of-at-least-32-chars',
      clientSecret: 'oauth',
    },
    now: () => '2026-10-01T00:00:00.000Z',
  };
}

/** Everything a page would put in the database, as one string to search. */
export function stored(page: {
  fragments: unknown[];
  activities: { body?: unknown }[];
  events?: unknown[] | undefined;
  labels?: unknown[] | undefined;
}): string {
  return JSON.stringify({
    fragments: page.fragments,
    // The transient body is the one thing that may carry words, and it never
    // reaches a table (ADR 0038): it is what the tone pass is handed and then
    // dropped. Everything else here is a row.
    activities: page.activities.map(({ body: _transient, ...rest }) => rest),
    events: page.events ?? [],
    labels: page.labels ?? [],
  });
}
