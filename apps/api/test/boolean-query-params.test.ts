/**
 * GET booleans and numbers use the shared helpers: `true` or `false`, a whole
 * number, or a 400. Values such as `1`, `yes` and `TRUE` must not silently
 * become false and reverse a requested filter. REST and MCP must agree.
 */
import { describe, expect, it } from 'vitest';
import { boundRoutes } from '../src/v1/bindings.js';

const route = (path: string) => {
  const found = boundRoutes().find((r) => r.method === 'GET' && r.path === path);
  if (found === undefined) throw new Error(`no GET ${path} binding`);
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

  it('reads presence numbers as whole numbers', () => {
    expect(
      route('/presence').input(context({ minDays: '7', limit: '50' }) as never, undefined),
    ).toEqual({ minDays: 7, limit: 50 });
    expect(() => route('/presence').input(context({ limit: '2.5' }) as never, undefined)).toThrow(
      /limit must be a whole number/,
    );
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
