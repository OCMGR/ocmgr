/**
 * Every query parameter `/openapi.json` documents is one the route
 * actually reads.
 *
 * Nothing 400s when a binding forgets a filter: the tool's schema sees the
 * field absent and answers for everything. Ignoring `organisation_id` on
 * `GET /v1/sink-deliveries` would return every delivery in the workspace to a
 * caller asking about one company. Each binding is driven with a context that
 * records which names it asks the query string for.
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { openApiDocument, queryParams } from '../src/openapi.js';
import { boundRoutes, openApiPath } from '../src/v1/bindings.js';

function recordingContext(read: Set<string>) {
  return {
    req: {
      query: (name: string) => {
        read.add(name);
        return undefined;
      },
      queries: (name: string) => {
        read.add(name);
        return undefined;
      },
      param: () => 'p',
      header: () => undefined,
    },
    get: () => ({ kind: 'api_key', scopes: ['admin'], workspaceId: 'w' }),
  };
}

it('marks a POST body optional when the path alone supplies a valid input', () => {
  const { paths } = openApiDocument() as {
    paths: Record<string, { post?: { requestBody?: { required?: boolean } } }>;
  };
  const context = recordingContext(new Set());
  context.req.param = () => '018f0000-0000-7000-8000-000000000010';
  const mismatches: string[] = [];
  for (const route of boundRoutes()) {
    // A raw payload (such as a push) is checked by the receiving connector.
    if (route.method !== 'POST' || route.bodyKey) continue;
    let input: unknown;
    try {
      input = route.input(context as never, undefined);
    } catch {
      // The binding itself requires a body.
    }
    const acceptsEmpty = input !== undefined && route.definition.input.safeParse(input).success;
    const body = paths[`/v1${openApiPath(route.path)}`]?.post?.requestBody;
    if (!body || body.required !== !acceptsEmpty) mismatches.push(route.route);
  }
  expect(mismatches).toEqual([]);
});

describe('documented query parameters', () => {
  it('preserves numeric bounds and list items for generated clients', () => {
    const { paths } = openApiDocument() as {
      paths: Record<string, { get: { parameters: { name: string; schema: unknown }[] } }>;
    };
    const schema = (path: string, name: string) =>
      paths[path]?.get.parameters.find((p) => p.name === name)?.schema;
    expect(schema('/v1/members', 'limit')).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: 200,
    });
    expect(schema('/v1/events', 'limit')).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: 500,
    });
    expect(schema('/v1/review', 'max_score')).toMatchObject({
      type: 'number',
      minimum: 0,
      maximum: 1,
    });
    expect(schema('/v1/export', 'member_ids')).toMatchObject({
      type: 'array',
      items: { type: 'string', format: 'uuid' },
      minItems: 1,
      maxItems: 500,
    });
    // Labels are sent as JSON, unlike the flat lists above.
    expect(schema('/v1/activity/tone-eval', 'labels')).toMatchObject({ type: 'string' });
  });

  it('keep every value when a generated client repeats a list parameter', () => {
    const lost: string[] = [];
    let lists = 0;
    for (const route of boundRoutes()) {
      if (route.method !== 'GET' && route.method !== 'DELETE') continue;
      for (const { name, schema } of queryParams(route.definition.input, route.provides ?? [])) {
        if ((z.toJSONSchema(schema, { io: 'input' }) as { type?: unknown }).type !== 'array')
          continue;
        lists++;
        const context = {
          ...recordingContext(new Set()),
          get: () => undefined,
        };
        context.req.queries = (asked: string) =>
          asked === name ? (['first', 'second'] as never) : undefined;
        const input = JSON.stringify(route.input(context as never, undefined));
        if (!input.includes('first') || !input.includes('second'))
          lost.push(`${route.route}?${name}=`);
      }
    }
    expect(lost).toEqual([]);
    expect(lists).toBeGreaterThan(30);
  });

  it('are all read by their GET or DELETE binding', () => {
    const unread: string[] = [];
    for (const route of boundRoutes()) {
      if (route.method !== 'GET' && route.method !== 'DELETE') continue;
      const read = new Set<string>();
      route.input(recordingContext(read) as never, undefined);
      // A path-supplied value the route fixes itself (`/reports/{id}.png`
      // always renders PNG) is not something the query string can change.
      const fixed = route.responseFormat !== undefined ? ['format'] : [];
      for (const q of queryParams(route.definition.input, route.provides ?? [], {
        treesAsStrings: route.method === 'GET',
      })) {
        if (read.has(q.name) || fixed.includes(q.name)) continue;
        unread.push(`${route.method} /v1${route.path} ?${q.name}`);
      }
    }
    expect(unread).toEqual([]);
  });

  it('are not also claimed for a write, whose input is its body', () => {
    const doc = openApiDocument() as {
      paths: Record<string, Record<string, { parameters?: { name: string; in: string }[] }>>;
    };
    const query = (path: string, method: string) =>
      (doc.paths[path]?.[method]?.parameters ?? [])
        .filter((p) => p.in === 'query')
        .map((p) => p.name);
    // Every field of these is in the body; the binding reads none of them from
    // the query string, so documenting `?name=` sends a generated client wrong.
    expect(query('/v1/segments', 'post')).toEqual([]);
    expect(query('/v1/members/{id}/tags', 'post')).toEqual([]);
    // Where the body is one field of the input, the rest really is a query
    // parameter, and only that.
    expect(query('/v1/sources/{id}/push', 'post')).toEqual(['live']);
    expect(query('/v1/members/{id}/fragments', 'post')).toEqual([]);
  });

  it('include organisation_id on sink deliveries, and pass it to the tool', () => {
    const route = boundRoutes().find((r) => r.method === 'GET' && r.path === '/sink-deliveries');
    const id = '0b6f3c1e-8a4d-4f2a-9c1e-2f6b8d4a7c3e';
    const input = route?.input(
      {
        req: {
          query: (name: string) => (name === 'organisation_id' ? id : undefined),
          queries: () => undefined,
          param: () => undefined,
          header: () => undefined,
        },
      } as never,
      undefined,
    );
    expect(input).toEqual({ organisation_id: id });
    expect(route?.definition.input.parse(input)).toMatchObject({ organisation_id: id });
  });
});

it.each(['png', 'svg'])('passes compact rendering through the %s image alias', (format) => {
  const route = boundRoutes().find(
    (r) => r.method === 'GET' && r.path === `/reports/:id.${format}`,
  );
  const id = '0b6f3c1e-8a4d-4f2a-9c1e-2f6b8d4a7c3e';
  const input = route?.input(
    {
      req: {
        query: (name: string) => (name === 'compact' ? 'true' : undefined),
        param: () => `${id}.${format}`,
      },
    } as never,
    undefined,
  );
  expect(input).toEqual({ id, format, compact: true });
});

it('passes sink delivery time and pagination filters through REST to the shared schema', () => {
  const route = boundRoutes().find((r) => r.method === 'GET' && r.path === '/sink-deliveries');
  const query: Record<string, string> = {
    since: '2026-10-15T00:00:00.000Z',
    offset: '100',
    limit: '100',
    status: 'failed',
  };
  const input = route?.input({ req: { query: (name: string) => query[name] } } as never, undefined);
  expect(input).toEqual({ since: query.since, offset: 100, limit: 100, status: 'failed' });
  expect(route?.definition.input.parse(input)).toEqual(input);
  expect(route?.definition.input.safeParse({ since: 'yesterday' }).success).toBe(false);
  expect(route?.definition.input.safeParse({ offset: -1 }).success).toBe(false);
});

it('passes member merge windows and selected organisation IDs through REST', () => {
  const id = '0b6f3c1e-8a4d-4f2a-9c1e-2f6b8d4a7c3e';
  for (const [path, query, expected] of [
    [
      '/links',
      { connection_id: id, until: '2026-11-07T00:00:00Z' },
      { connection_id: id, until: '2026-11-07T00:00:00Z' },
    ],
    ['/export/organisations', { organisation_ids: id }, { filter: { organisation_ids: [id] } }],
  ] as const) {
    const route = boundRoutes().find((r) => r.method === 'GET' && r.path === path);
    const params: Record<string, string> = query;
    const input = route?.input(
      {
        req: {
          query: (name: string) => params[name],
          queries: (name: string) => (params[name] ? [params[name]] : undefined),
        },
        get: () => undefined,
      } as never,
      undefined,
    );
    expect(input).toEqual(expected);
    expect(route?.definition.input.parse(input)).toEqual(expected);
  }
});

it('normalizes REST selector aliases and refuses conflicting spellings', () => {
  const first = '0b6f3c1e-8a4d-4f2a-9c1e-2f6b8d4a7c3e';
  const second = '1b6f3c1e-8a4d-4f2a-9c1e-2f6b8d4a7c3e';
  for (const [path, alias, canonical] of [
    ['/presence', 'member_id', 'memberId'],
    ['/presence', 'connection_id', 'connectionId'],
    ['/activity', 'memberId', 'member_id'],
    ['/review', 'connectionId', 'connection'],
    ['/review', 'connection_id', 'connection'],
  ]) {
    const route = boundRoutes().find((r) => r.method === 'GET' && r.path === path);
    if (!route || !alias || !canonical) throw new Error('missing selector binding');
    const input = (query: Record<string, string>) =>
      route.input(
        {
          get: () => undefined,
          req: {
            query: (name: string) => query[name],
            queries: (name: string) => (query[name] ? [query[name]] : undefined),
            header: () => undefined,
          },
        } as never,
        undefined,
      );
    const parsed = route.definition.input.parse(input({ [alias]: first }));
    expect(parsed).toMatchObject({ [canonical]: first });
    expect(parsed).not.toHaveProperty(alias);
    expect(
      route.definition.input.safeParse(input({ [alias]: first, [canonical]: second })).success,
    ).toBe(false);
  }
});

it('takes member-scoped activity and explanations only from the path', () => {
  const id = '0b6f3c1e-8a4d-4f2a-9c1e-2f6b8d4a7c3e';
  for (const path of ['/members/:id/activity', '/members/:id/explain']) {
    const route = boundRoutes().find((r) => r.method === 'GET' && r.path === path);
    if (!route) throw new Error('missing member binding');
    const input = route.input(
      {
        get: () => undefined,
        req: {
          query: (name: string) =>
            ['memberId', 'member_id'].includes(name) ? 'ignored' : undefined,
          queries: () => undefined,
          param: () => id,
        },
      } as never,
      undefined,
    );
    expect(route.definition.input.parse(input)).toMatchObject({ member_id: id });
    const names = queryParams(route.definition.input, route.provides ?? []).map((p) => p.name);
    expect(names).not.toContain('member_id');
    expect(names).not.toContain('memberId');
  }
});

it('documents SSO domain removal only as a path parameter', () => {
  const doc = openApiDocument() as {
    paths: Record<string, Record<string, { parameters?: { name: string; in: string }[] }>>;
  };
  expect(
    doc.paths['/v1/sso/domains/{domain}']?.delete?.parameters?.filter((p) => p.name === 'domain'),
  ).toEqual([expect.objectContaining({ name: 'domain', in: 'path' })]);
});

it('preserves both protocol variants in the SSO request body', () => {
  const document = openApiDocument() as {
    paths: Record<string, { put?: { requestBody?: unknown } }>;
  };
  const body = document.paths['/v1/sso/provider']?.put?.requestBody;
  expect(JSON.stringify(body)).toContain('metadataUrl');
  expect(JSON.stringify(body)).toContain('clientId');
  expect(JSON.stringify(body)).toContain('saml');
  expect(JSON.stringify(body)).toContain('oidc');
});

it('says admin for every route whose tool only an admin may use', () => {
  const document = openApiDocument() as {
    paths: Record<string, Record<string, { description?: string }>>;
  };
  const adminOnly = boundRoutes().filter((route) => route.definition.adminOnly);
  expect(adminOnly.map((route) => route.tool)).toContain('exclude_organisation');
  const descriptions = Object.values(document.paths).flatMap((path) =>
    Object.values(path).map((operation) => operation.description ?? ''),
  );
  for (const route of adminOnly) {
    const said = descriptions.filter((text) => text.includes(`is \`${route.tool}\` over MCP`));
    for (const text of said) expect(text, route.tool).toContain('Needs the `admin` scope');
  }
});
