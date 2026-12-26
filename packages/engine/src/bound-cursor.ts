import { createHash } from 'node:crypto';
import { InvalidCursorError } from './errors.js';

/** Canonical query binding; a cursor is a position, never an authorization grant. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => [k, canonical(v)]),
    );
  return value;
}
/** Keep the existing keyset/offset private, bound to its workspace, read and filters.
 * Page size and output projection may change without changing the member set.
 */
export async function boundPage<
  O extends { cursor?: string; limit?: number },
  R extends { nextCursor?: string },
>(
  workspace: string,
  read: string,
  options: O,
  page: (options: O) => Promise<R>,
  normalize?: (options: O) => O,
): Promise<R> {
  const bindingFor = (input: O) => {
    const {
      cursor: _cursor,
      limit: _limit,
      include: _include,
      fields: _fields,
      ...filters
    } = input as Record<string, unknown>;
    return createHash('sha256')
      .update(JSON.stringify(canonical({ workspace, read, filters })))
      .digest('base64url');
  };
  const { cursor } = options;
  // Keep q compatible with older replicas during a rolling upgrade. Only
  // add a second binding when the normalized query differs from the original.
  const binding = bindingFor(options);
  const query = normalize ? bindingFor(normalize(options)) : binding;
  let position: string | undefined;
  if (cursor !== undefined) {
    try {
      if (cursor.length > 16 * 1024) throw new Error('size');
      const data = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
      if (data.v !== 1 || typeof data.q !== 'string' || typeof data.p !== 'string')
        throw new Error('cursor');
      if (data.q !== binding && (!normalize || (data.query ?? data.q) !== query))
        throw new Error('binding');
      position = data.p;
    } catch {
      throw new InvalidCursorError(
        cursor,
        'Cursor does not match this workspace, read, filters or sort; restart pagination',
      );
    }
  }
  const next = { ...options };
  delete next.cursor;
  if (position !== undefined) next.cursor = position;
  const result = await page(next);
  return result.nextCursor === undefined
    ? result
    : {
        ...result,
        nextCursor: Buffer.from(
          JSON.stringify({
            v: 1,
            q: binding,
            p: result.nextCursor,
            ...(query === binding ? {} : { query }),
          }),
        ).toString('base64url'),
      };
}
