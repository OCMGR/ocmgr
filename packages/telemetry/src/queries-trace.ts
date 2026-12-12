/** pg's pool.query acquires a client through connect, so wrapping clients covers both paths. */
import { AsyncLocalStorage } from 'node:async_hooks';
import { DB_OPERATIONS, MAX_QUERY_TEXT_LENGTH, type SpanAttributes } from './attributes.js';
import { activeTraceId, tracingEnabled, withSpan } from './spans.js';
export function queryAttributes(text: string, pool: string): SpanAttributes {
  const keyword = /^\s*([a-z]+)/i.exec(text)?.[1]?.toUpperCase();
  const operation =
    keyword && (DB_OPERATIONS as readonly string[]).includes(keyword) ? keyword : 'OTHER';
  const attributes: SpanAttributes = {
    pool,
    'db.system.name': 'postgresql',
    'db.operation.name': operation,
    'db.query.text': text,
  };
  // Deliberately omit quoted identifiers, comments, strings, joins, subqueries and multiple statements.
  if (text.length <= MAX_QUERY_TEXT_LENGTH && !/['"`;(),]|--|\/\*|\$(?!\d)|\bJOIN\b/i.test(text)) {
    const tables = [...text.matchAll(/\b(?:FROM|INTO|UPDATE)\s+([^\s,]+)/gi)];
    const table = tables.length === 1 ? tables[0]?.[1] : undefined;
    if (table && /^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)?$/.test(table))
      attributes['db.collection.name'] = table;
  }
  return attributes;
}
interface Client {
  query: (...args: never[]) => unknown;
}
interface QueryScope {
  pool: string;
  active: boolean;
}
const clients = new WeakMap<object, { scope: QueryScope }>();
export function instrumentClient(value: unknown, scope: QueryScope): void {
  if (
    !value ||
    typeof value !== 'object' ||
    !('query' in value) ||
    typeof value.query !== 'function'
  )
    return;
  const client = value as Client;
  const existing = clients.get(client);
  if (existing) {
    existing.scope = scope;
    return;
  }
  const registration = { scope };
  const original = client.query;
  const wrapped = new Proxy(original, {
    apply(target, self, args: unknown[]) {
      if (!registration.scope.active || !tracingEnabled()) return Reflect.apply(target, self, args);
      const input = args[0];
      // Submittables (Query/cursors/streams) and config-embedded callbacks keep pg's exact behaviour.
      if (input && typeof input === 'object' && ('submit' in input || 'callback' in input))
        return Reflect.apply(target, self, args);
      const text =
        typeof input === 'string'
          ? input
          : input && typeof input === 'object' && 'text' in input
            ? input.text
            : undefined;
      if (typeof text !== 'string') return Reflect.apply(target, self, args);
      // Only inside a request or job trace: pg-boss polling and other
      // background statements would otherwise each start an orphan trace.
      if (!activeTraceId()) return Reflect.apply(target, self, args);
      const attributes = queryAttributes(text, registration.scope.pool);
      const callback = args.at(-1);
      // pg runs callbacks on its socket. User code belongs to the submitting
      // context, even when another request originally opened that connection.
      const runInCaller = typeof callback === 'function' ? AsyncLocalStorage.snapshot() : undefined;
      let returned: unknown;
      let syncFailure: { error: unknown } | undefined;
      const submit = (queryArgs: unknown[]) => {
        try {
          return Reflect.apply(target, self, queryArgs);
        } catch (error) {
          syncFailure = { error };
          throw error;
        }
      };
      const traced = withSpan(
        `db ${attributes['db.operation.name']}`,
        'CLIENT',
        attributes,
        (span) => {
          if (!runInCaller || typeof callback !== 'function') return Promise.resolve(submit(args));
          return new Promise<void>((resolve) => {
            const done = function (this: unknown, ...results: unknown[]) {
              if (results[0])
                span.recordErrorClass(results[0] instanceof Error ? results[0].name : 'Error');
              resolve();
              return runInCaller(() => Reflect.apply(callback, this, results));
            };
            returned = submit([...args.slice(0, -1), done]);
          });
        },
      );
      if (syncFailure) {
        // The span has recorded the failure. Preserve pg's synchronous throw.
        void traced.catch(() => {});
        throw syncFailure.error;
      }
      return runInCaller ? returned : traced;
    },
  });
  clients.set(client, registration);
  client.query = wrapped;
}
