import type pg from 'pg';

export function measurePool(pool: pg.Pool) {
  const statements: { text: string; rows: number; values: unknown[] }[] = [];
  const bind = <T extends object>(target: T): T =>
    new Proxy(target, {
      get(t, prop, receiver) {
        const value = Reflect.get(t, prop, receiver);
        if (prop === 'query' && typeof value === 'function') {
          return async (...args: unknown[]) => {
            const result = await value.apply(t, args);
            const config = args[0] as string | { text: string; values?: unknown[] };
            statements.push({
              text: typeof config === 'string' ? config : config.text,
              rows: result.rowCount ?? 0,
              values:
                (Array.isArray(args[1])
                  ? args[1]
                  : typeof config === 'string'
                    ? []
                    : config.values) ?? [],
            });
            return result;
          };
        }
        if (prop === 'connect' && typeof value === 'function')
          return async () => bind(await value.call(t));
        return typeof value === 'function' ? value.bind(t) : value;
      },
    });
  return { pool: bind(pool), statements };
}

/** Check the read after tenant role setup, including parameterised set_config calls. */
export function changesPlan({ text }: { text: string }) {
  return /\bset_config\s*\(|\b(?:set\s+(?:local\s+|session\s+)?|reset\s+)"?(?:jit|enable_nestloop)\b/i.test(
    text,
  );
}
