import type { Context } from 'hono';
import { badRequest } from '../errors.js';
import type { ApiEnv } from '../principal.js';
import { sessionQueryFields } from '../workspace-precondition.js';
import type { RouteBinding } from './bindings/shared.js';

/** Validate against the parameters the binding actually reads, including aliases.
 * Tracking the reads keeps a newly added filter and its allowlist inseparable. */
export function queryInput(c: Context<ApiEnv>, route: RouteBinding, body: unknown): unknown {
  const accepted = new Set<string>([
    ...(route.csvAttachment ? ['download'] : []),
    ...(route.csvAttachment || route.csvFile ? Object.keys(sessionQueryFields) : []),
  ]);
  const req = new Proxy(c.req, {
    get(target, key) {
      if (key === 'query' || key === 'queries')
        return (name: string) => {
          accepted.add(name);
          return target[key](name);
        };
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const context = new Proxy(c, {
    get(target, key) {
      if (key === 'req') return req;
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const input = route.input(context, body);
  rejectUnknownQuery(c, [...accepted]);
  return input;
}

export function rejectUnknownQuery(c: Context<ApiEnv>, accepted: readonly string[]): void {
  const query = c.req.queries();
  // A blank filter can mean "no filter". A blank or conflicting preview
  // flag must never fall back to executing the action.
  for (const key of ['dry_run', 'dryRun']) {
    const values = query[key];
    if (values?.some((value) => value === '' || value !== values[0]))
      throw badRequest(`Supply a single true or false value for ${key}.`);
  }
  const unknown = Object.keys(query).filter((key) => !accepted.includes(key));
  if (!unknown.length) return;
  const suggestions = unknown.flatMap((key) => {
    const normalize = (s: string) => s.replace(/[_-]/g, '').toLowerCase();
    const exact = accepted.find((name) => normalize(name) === normalize(key));
    const nearest = [...accepted].sort((a, b) => distance(key, a) - distance(key, b))[0];
    const match = exact ?? (nearest && distance(key, nearest) <= 2 ? nearest : undefined);
    return match ? [`${key}: did you mean ${match}?`] : [];
  });
  throw badRequest(
    `Unknown query parameter(s): ${unknown.join(', ')}. Accepted parameters: ${[...accepted].sort().join(', ') || '(none)'}. ${suggestions.join(' ')}`.trim(),
    'Use the listed query parameters; write fields belong in the JSON request body.',
  );
}

function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 0; i < a.length; i++) {
    const next = [i + 1];
    for (let j = 0; j < b.length; j++)
      next.push(
        Math.min(
          (next[j] as number) + 1,
          (row[j + 1] as number) + 1,
          (row[j] as number) + (a[i] === b[j] ? 0 : 1),
        ),
      );
    row = next;
  }
  return row[b.length] as number;
}
