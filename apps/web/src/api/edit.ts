import type { QueryClient, QueryKey } from '@tanstack/react-query';
import { ApiError, api, unwrap } from './client.js';

/** Read the saved fields that this patch replaces, including untouched members
 * of a group. Missing properties need an explicit null to survive JSON. */
export function expectedFor<P extends object, T extends object>(patch: P, saved: T) {
  const keys = Object.keys(patch) as (keyof T)[];
  if (!keys.length) return {};
  return {
    expected: Object.fromEntries(keys.map((key) => [key, saved[key] ?? null])) as Partial<{
      [K in keyof T & keyof P]: Exclude<T[K], undefined> | null;
    }>,
  };
}

// A failed background read must not unmount the editor and throw away
// the draft. Access changes and erased or missing records still take priority.
export function transientReadFailure(error: unknown) {
  return !(error instanceof ApiError) || error.status >= 500;
}

export function isConflict(error: unknown): error is ApiError {
  return error instanceof ApiError && error.code === 'CONFLICT';
}

/** A conflict is a failed submit, never a retry. Refresh the same query the
 * editor observes. useEditForm reconciles only the fields that actually moved.
 * Rethrow the original error for ordinary refusals and unsuccessful reads. */
export async function unwrapEdit<T>(
  client: QueryClient,
  queryKey: QueryKey,
  result: Parameters<typeof unwrap<T>>[0],
) {
  try {
    return unwrap(result);
  } catch (error) {
    if (isConflict(error)) {
      await client.refetchQueries({ queryKey, type: 'active' });
    }
    throw error;
  }
}

type Config = Record<string, unknown>;
/** Connection config merges recursively. Protect the leaves being written
 * plus settings used to derive them, never engine bookkeeping or secrets. */
function configBase(patch: Config, saved: Config): Config {
  return Object.fromEntries(
    Object.entries(patch).map(([key, next]) => {
      const prior = saved[key];
      const record = (v: unknown): v is Config => !!v && typeof v === 'object' && !Array.isArray(v);
      return [
        key,
        record(next) && record(prior) && Object.keys(next).length
          ? configBase(next, prior)
          : (prior ?? null),
      ];
    }),
  );
}

export function connectionEdit(saved: Config, config: Config, dependencies: string[] = []) {
  const base = configBase(config, saved);
  for (const key of dependencies) base[key] = saved[key] ?? null;
  return { config, ...(Object.keys(base).length ? { expected: { config: base } } : {}) };
}

export async function saveConnectionSettings(
  client: QueryClient,
  id: string,
  saved: Config,
  config: Config,
  options: { dependencies?: string[]; credentials?: Record<string, string>; failure?: string } = {},
) {
  try {
    return await unwrapEdit(
      client,
      ['connection', id],
      await api.PATCH('/v1/connections/{id}', {
        params: { path: { id } },
        body: {
          ...connectionEdit(saved, config, options.dependencies),
          ...(options.credentials ? { credentials: options.credentials } : {}),
        },
      }),
    );
  } catch (error) {
    // Some providers need a fixed local message for non-conflict failures.
    if (!options.failure || isConflict(error)) throw error;
    throw new Error(options.failure);
  }
}
