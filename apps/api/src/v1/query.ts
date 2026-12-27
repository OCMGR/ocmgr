import type { Context } from 'hono';
import { badRequest } from '../errors.js';
import type { ApiEnv } from '../principal.js';
import { singleQueryValue } from '../query-value.js';
import { sessionQueryFields } from '../workspace-precondition.js';
import { type RouteBinding, TAG_PARAMS } from './bindings/shared.js';

/**
 * Elsewhere a blank filter can mean "no filter". On an export that hands over
 * every row when a script's variable was unset, so it has to be left out.
 * Checks what the binding reads: a single filter's first value, or whether a
 * list selects anything at all.
 */
function refuseBlankExportFilter(
  c: Context<ApiEnv>,
  name: string,
  value: string | string[] | undefined,
): void {
  // These shape the file, and never which rows are in it.
  if (value === undefined || name === 'format' || name === 'sort' || name === 'tz') return;
  if (Array.isArray(value)) {
    if (value.some((v) => /[^\s,]/.test(v))) return;
    if ((TAG_PARAMS as readonly string[]).includes(name) && value.some((v) => v.includes(','))) {
      // A tag can be named ",". The router looks the names up, then reads again.
      const whole = c.get('wholeTagNames');
      if (whole === undefined || value.some((v) => whole.has(v.trim()))) return;
    }
  } else if (value.trim() !== '') return;
  throw badRequest(
    `No value was given for: ${name}. Nothing was exported.`,
    `Give ${name} a value, or leave it out to export without that filter.`,
  );
}

/** Validate against the parameters the binding actually reads, including aliases.
 * Tracking the reads keeps a newly added filter and its allowlist inseparable. */
export function queryInput(c: Context<ApiEnv>, route: RouteBinding, body: unknown): unknown {
  const accepted = new Set<string>([
    ...(route.csvAttachment ? ['download'] : []),
    ...(route.csvAttachment || route.csvFile ? Object.keys(sessionQueryFields) : []),
  ]);
  const scalar = new Set<string>();
  const req = new Proxy(c.req, {
    get(target, key) {
      if (key === 'query' || key === 'queries')
        return (name: string) => {
          accepted.add(name);
          if (key === 'query') scalar.add(name);
          const value = target[key](name);
          if (route.tool.startsWith('export_')) refuseBlankExportFilter(c, name, value);
          return value;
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
  if (!readsBody(route)) rejectUnreadBody(body, [...accepted]);
  rejectUnknownQuery(c, [...accepted], scalar);
  return input;
}

/** Whether the binding reads a request body: one that ignores it declares no `body` parameter. */
const readsBody = (route: RouteBinding): boolean =>
  route.method === 'DELETE' ? route.optionalDeleteBody === true : route.input.length > 1;

/**
 * Refuse body fields that nothing would read. Ignoring them turned a preview
 * into the real thing: `DELETE /v1/tags/{id}` with `{"dry_run": true}` deleted
 * the tag. An empty object is what many clients send for "no body".
 */
export function rejectUnreadBody(body: unknown, accepted: readonly string[]): void {
  if (body === undefined || body === null) return;
  const fields = typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : undefined;
  if (fields?.length === 0) return;
  const inQuery = (fields ?? []).filter((field) => accepted.includes(field));
  throw badRequest(
    `This request takes no JSON body${fields ? `, but it had: ${fields.join(', ')}` : ''}. Nothing was changed.`,
    inQuery.length > 0
      ? `Send ${inQuery.join(' and ')} in the query string, for example ?${inQuery[0]}=true.`
      : 'Remove the body and send the request again.',
  );
}

export function rejectUnknownQuery(
  c: Context<ApiEnv>,
  accepted: readonly string[],
  scalar: ReadonlySet<string> = new Set(accepted),
): void {
  const query = c.req.queries();
  // A blank filter can mean "no filter". A blank or conflicting preview
  // flag must never fall back to executing the action.
  for (const key of ['dry_run', 'dryRun']) {
    const values = query[key];
    if (values?.some((value) => value === '' || value !== values[0]))
      throw badRequest(`Supply a single true or false value for ${key}.`);
  }
  for (const name of scalar) singleQueryValue(name, query[name]);
  const unknown = Object.keys(query).filter((key) => !accepted.includes(key));
  if (!unknown.length) return;
  const suggestions = unknown.flatMap((key) => {
    const normalize = (s: string) => s.replace(/[_-]/g, '').toLowerCase();
    // `sink` for `sink_id`, before a shorter name that only happens to look alike.
    const exact =
      accepted.find((name) => normalize(name) === normalize(key)) ??
      accepted.find((name) => normalize(name) === `${normalize(key)}id`);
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
