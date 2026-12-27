/**
 * GET booleans and numbers use the shared helpers: `true` or `false`, a whole
 * number, or a 400. Values such as `1`, `yes` and `TRUE` must not silently
 * become false and reverse a requested filter. REST and MCP must agree.
 */
import { describe, expect, it } from 'vitest';
import { boundRoutes } from '../src/v1/bindings.js';

const route = (path: string, method = 'GET') => {
  const found = boundRoutes().find((r) => r.method === method && r.path === path);
  if (found === undefined) throw new Error(`no ${method} ${path} binding`);
  return found;
};

const context = (query: Record<string, string>) => ({
  req: {
    query: (name: string) => query[name],
    queries: (name: string) => (query[name] === undefined ? undefined : [query[name]]),
    param: () => undefined,
    header: () => undefined,
  },
  get: () => undefined,
});

describe('boolean query parameters', () => {
  it.each([
    ['/presence', 'quiet'],
    ['/presence', 'includeTeam'],
    ['/tags', 'include_deleted'],
    ['/links', 'include_removed'],
    ['/sink-deliveries', 'requested_erasures'],
    ['/sink-deliveries', 'held_erasures'],
  ])('GET %s refuses ?%s=1 rather than reading it as false', (path, name) => {
    for (const value of ['1', 'yes', 'TRUE']) {
      expect(() => route(path).input(context({ [name]: value }) as never, undefined)).toThrow(
        new RegExp(`${name} must be true or false`),
      );
    }
    expect(route(path).input(context({ [name]: 'true' }) as never, undefined)).toMatchObject({
      [name]: true,
    });
    expect(route(path).input(context({ [name]: 'false' }) as never, undefined)).toMatchObject({
      [name]: false,
    });
  });

  it('refuses a malformed relink flag before undoing a merge', () => {
    const undo = route('/links/:id', 'DELETE');
    expect(() => undo.input(context({ allow_relink: 'yes' }) as never, undefined)).toThrow(
      /allow_relink must be true or false/,
    );
    expect(
      undo.input(context({ allow_relink: 'false' }) as never, { allow_relink: true }),
    ).toMatchObject({ allow_relink: false });
    expect(undo.input(context({}) as never, { allow_relink: true })).toMatchObject({
      allow_relink: true,
    });
  });

  it('reads presence numbers as whole numbers', () => {
    expect(
      route('/presence').input(context({ minDays: '7', limit: '50' }) as never, undefined),
    ).toEqual({ minDays: 7, limit: 50 });
    expect(() => route('/presence').input(context({ limit: '2.5' }) as never, undefined)).toThrow(
      /limit must be a whole number/,
    );
  });

  it('keeps zero and fractional score bounds, including decimal exponents', () => {
    const review = route('/review');
    const input = review.input(
      context({ min_score: '0', max_score: '9.5e-1' }) as never,
      undefined,
    );
    expect(review.definition.input.parse(input)).toMatchObject({ min_score: 0, max_score: 0.95 });
  });

  it.each(['1e-400', '1.00000000000000001', '9.99999999999999999e-1'])(
    'refuses a fractional offset that rounds to an integer (%s)',
    (offset) => {
      expect(() =>
        route('/sink-deliveries').input(context({ offset }) as never, undefined),
      ).toThrow(/offset must be a whole number/);
    },
  );

  it.each(['.25e2', '25.00', '2500e-2'])('keeps the exact integer offset %s', (offset) => {
    expect(route('/sink-deliveries').input(context({ offset }) as never, undefined)).toMatchObject({
      offset: 25,
    });
  });
});

it('forwards opaque discovery cursors alongside child-resource IDs', () => {
  const discovery = route('/connections/:id/discover');
  const c = context({ resource_id: 'evt-1', cursor: 'opaque+/=&cursor', page_size: '1' });
  expect(
    discovery.input({ ...c, req: { ...c.req, param: () => 'connection-id' } } as never, undefined),
  ).toEqual({
    connection_id: 'connection-id',
    resource_id: 'evt-1',
    cursor: 'opaque+/=&cursor',
    page_size: 1,
  });
});
