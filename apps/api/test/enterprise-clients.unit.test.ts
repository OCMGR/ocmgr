import { expect, it } from 'vitest';
import { openApiDocument } from '../src/openapi.js';
import { boundRoutes } from '../src/v1/bindings.js';

it('documents owner admin routes, path IDs and shown-once secrets', () => {
  const doc = openApiDocument() as {
    paths: Record<
      string,
      Record<
        string,
        {
          security: unknown;
          parameters?: { name: string; in: string }[];
          requestBody?: {
            content: Record<string, { schema: { properties?: Record<string, unknown> } }>;
          };
          responses: unknown;
        }
      >
    >;
  };
  for (const [path, method] of [
    ['/v1/idp/clients', 'get'],
    ['/v1/idp/clients', 'post'],
    ['/v1/idp/clients/{id}', 'get'],
    ['/v1/idp/clients/{id}', 'patch'],
    ['/v1/idp/clients/{id}', 'delete'],
    ['/v1/idp/clients/{id}/rotate-secret', 'post'],
  ] as const) {
    const operation = doc.paths[path]?.[method];
    expect.assert(operation);
    expect(operation.security).toEqual([{ Session: [] }]);
    if (path.includes('{id}')) {
      expect(operation.parameters).toContainEqual(
        expect.objectContaining({ name: 'id', in: 'path' }),
      );
      expect(
        operation.requestBody?.content['application/json']?.schema.properties ?? {},
      ).not.toHaveProperty('id');
    }
    const responses = JSON.stringify(operation.responses);
    const shape = (
      operation.responses as Record<
        string,
        {
          content: Record<
            string,
            {
              schema: {
                properties: {
                  client?: { required: string[]; properties: Record<string, unknown> };
                  clients?: { items: { required: string[]; properties: Record<string, unknown> } };
                };
              };
            }
          >;
        }
      >
    )['200']?.content['application/json']?.schema;
    const client = shape?.properties.client ?? shape?.properties.clients?.items;
    expect(client?.required).toContain('secretRotatedAt');
    expect(client?.properties.secretRotatedAt).toEqual({
      type: ['string', 'null'],
      format: 'date-time',
    });
    if (method === 'post') {
      expect(responses).toContain('clientSecret');
      expect(responses).toContain('Shown once');
    } else expect(responses).not.toContain('clientSecret');
  }
});
it('reads DELETE query previews and rejects conflicting optional bodies', () => {
  const route = boundRoutes().find((r) => r.path === '/idp/clients/:id' && r.method === 'DELETE');
  expect.assert(route);
  const ctx = { req: { query: () => 'true', param: () => 'registration' } } as never;
  expect(route.input(ctx, undefined)).toEqual({ id: 'registration', dry_run: true });
  expect(route.input(ctx, { dry_run: true })).toEqual({ id: 'registration', dry_run: true });
  expect(() => route.input(ctx, { dry_run: false })).toThrow('must agree');
});
