import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { STATUS } from '../apps/api/src/errors.js';
import { openApiDocument } from '../apps/api/src/openapi.js';
import { bindingToneEval } from '../apps/api/src/v1/bindings/tone.js';
import { QueryInput } from '../packages/engine/src/analytics-guard.js';
import { sinkView } from '../packages/engine/src/sinks/shared.js';
import { SetWorkspaceSettingsInput } from '../packages/mcp/src/schemas/operations.js';
import { CreateSinkInput } from '../packages/mcp/src/schemas/sinks.js';
import { sinkFilterFor } from '../packages/mcp/src/tools/shared.js';

// Inspect the wire document, including references, as an OpenAPI client does.
const doc = openApiDocument() as {
  info: { description: string };
  paths: Record<string, Record<string, Operation>>;
  components: { schemas: Record<string, Schema>; responses: Record<string, Response> };
};
type Schema = {
  type?: string;
  pattern?: string;
  enum?: string[];
  items?: Schema;
  properties?: Record<string, Schema>;
  required?: string[];
};
type Response = {
  $ref?: string;
  headers?: Record<string, unknown>;
  content?: Record<string, { schema: Schema }>;
};
type Operation = {
  operationId: string;
  security: unknown;
  description: string;
  parameters?: {
    name: string;
    in: string;
    description?: string;
    schema?: Schema;
    content?: Record<string, { schema: Schema }>;
    style?: string;
    explode?: boolean;
  }[];
  responses: Record<string, Response>;
  requestBody?: { content: Record<string, { schema: Schema }> };
};
function operation(path: string, method = 'get'): Operation {
  const found = doc.paths[path]?.[method];
  if (!found) throw new Error(`${method} ${path}`);
  return found;
}
function param(path: string, name: string, method = 'get') {
  return operation(path, method).parameters?.find((p) => p.name === name);
}
function response(path: string, status: string, method = 'get') {
  const value = operation(path, method).responses[status];
  return value?.$ref ? doc.components.responses[value.$ref.split('/').at(-1) ?? ''] : value;
}

describe('OpenAPI accuracy findings', () => {
  it('derives the error vocabulary and statuses from the shared classifier', () => {
    expect(
      doc.components.schemas.ApiError?.properties?.error?.properties?.code?.enum?.sort(),
    ).toEqual(Object.keys(STATUS).sort());
    for (const [path, methods] of Object.entries(doc.paths)) {
      if (!path.startsWith('/v1')) continue;
      for (const [method, op] of Object.entries(methods)) {
        for (const status of [400, 401, 403, 404, 409, 429, 500, 501, 502, 503])
          expect(op.responses[status], `${method} ${path}: ${status}`).toBeDefined();
        expect(response(path, '429', method)?.headers).toHaveProperty('Retry-After');
      }
    }
    expect(operation('/v1/tags', 'post').responses).toHaveProperty('402');
    expect(operation('/v1/tags', 'post').responses).toHaveProperty('413');
    expect(response('/v1/members', '200')?.headers).toHaveProperty('X-RateLimit-Remaining');
  });

  it('uses unique operation ids and declares session-only key creation', () => {
    const ids = Object.values(doc.paths).flatMap((methods) =>
      Object.values(methods).map((op) => op.operationId),
    );
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain('render_report_png');
    expect(ids).toContain('render_report_svg');
    expect(ids.some((id) => id.endsWith('_by_member'))).toBe(false);
    expect(operation('/v1/api-keys', 'post').security).toEqual([{ Session: [] }]);
  });

  it('preserves validation constraints on paths and cursors', () => {
    const pattern = param('/v1/events/subscriptions/{id}', 'id', 'delete')?.schema?.pattern;
    expect(pattern).toBe('^sub_[a-f0-9]{64}$');
    const cursorPattern = param('/v1/inbound', 'cursor')?.schema?.pattern;
    expect(
      new RegExp(cursorPattern ?? 'NEVER').test(`2026-11-01T00:00:00.000Z|${randomUUID()}`),
    ).toBe(true);
    expect(cursorPattern).not.toContain('/i');
  });

  it('documents JSON report params, positional binding and CSV negotiation', () => {
    for (const extension of ['png', 'svg']) {
      expect(
        param(`/v1/reports/{id}.${extension}`, 'params')?.content?.['application/json']?.schema
          .type,
      ).toBe('object');
      expect(param(`/v1/reports/{id}.${extension}`, 'format')).toBeUndefined();
    }
    expect(QueryInput.shape.sql.description).toContain('$1');
    expect(JSON.stringify(doc)).not.toContain('use :name');
    expect(response('/v1/export', '200')?.content).toHaveProperty('text/csv');
    expect(operation('/v1/export').description).toContain('Accept: text/csv');
    expect(param('/v1/export', 'tag')).toBeDefined();
    expect(operation('/v1/presence/export').description).toContain('Over REST, streams');
    expect(param('/v1/digest', 'sections')).toMatchObject({
      style: 'form',
      explode: false,
      schema: { type: 'array', items: { enum: ['needs_you', 'kpis'] } },
    });
    expect(param('/v1/digest', 'format')?.schema).toBeDefined();
    expect(
      operation('/v1/sink-deliveries/{id}/retry', 'post').requestBody?.content['application/json']
        ?.schema.properties,
    ).not.toHaveProperty('delivery_id');
    expect(doc.info.description).toContain('/api/v2');
    expect(doc.info.description).toContain('https://api.commonroom.io/docs/community.html');
    expect(doc.info.description).not.toContain('docs/reference/');
  });
});

it('accepts tone labels as a JSON array or repeated JSON objects and validates each label', async () => {
  const labels = [
    { event_id: randomUUID(), label: 'positive' },
    { event_id: randomUUID(), label: 'negative' },
  ];
  for (const values of [[JSON.stringify(labels)], labels.map((label) => JSON.stringify(label))]) {
    const query = new URLSearchParams({ connection: randomUUID(), dryRun: 'true' });
    for (const value of values) query.append('labels', value);
    const context = {
      req: {
        queries: (key: string) => query.getAll(key),
        query: (key: string) => query.get(key) ?? undefined,
      },
    };
    const parsed = bindingToneEval.definition.input.parse(
      bindingToneEval.input(context as never, {}),
    );
    expect(parsed).toMatchObject({ labels, dryRun: true });
  }
  expect(param('/v1/activity/tone-eval', 'labels')?.description).toContain(
    'URL-encoded JSON array',
  );
});

it('accepts read casing for writable settings and sink filters without ambiguous duplicate spellings', () => {
  expect(SetWorkspaceSettingsInput.parse({ teamDomains: ['example.com'] })).toEqual({
    team_domains: ['example.com'],
  });
  expect(
    SetWorkspaceSettingsInput.safeParse({ teamDomains: ['example.com'], team_domains: [] }).success,
  ).toBe(false);
  expect(SetWorkspaceSettingsInput.parse({ teamDomains: [], team_domains: [] })).toEqual({
    team_domains: [],
  });
  const filter = { segmentId: randomUUID() };
  const input = CreateSinkInput.parse({
    name: 'roundtrip',
    mapping: 'salesforce',
    connection_id: randomUUID(),
    filter,
  });
  expect(sinkFilterFor(input.filter ?? {})).toEqual(filter);
  expect(
    CreateSinkInput.safeParse({ ...input, filter: { ...filter, segment_id: randomUUID() } })
      .success,
  ).toBe(false);
});

it('returns null verification time and a consistent sink state from the shared engine view', () => {
  const row = {
    id: randomUUID(),
    workspaceId: randomUUID(),
    name: 'new',
    kind: 'crm',
    subject: 'member',
    mapping: 'salesforce',
    mappingVersion: 1,
    connectionId: randomUUID(),
    topics: [],
    filter: {},
    config: {},
    fields: [],
    enabled: false,
    verifiedAt: null,
    deletedAt: null,
    lastError: null,
    backfillCursor: null,
    backfillStartedAt: null,
    backfillRun: null,
    backfillCompletedAt: null,
    lastTestAt: null,
    receiptsPrunedThrough: null,
    sweptThroughSeq: null,
    sweptTopics: null,
    sweptPosition: null,
    activityRefreshFrom: new Date(),
    activityExpiryPosition: null,
    createdByType: 'user',
    createdById: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  } satisfies Parameters<typeof sinkView>[0];
  expect(sinkView(row)).toMatchObject({ verifiedAt: null, status: 'not_verified' });
  expect(sinkView({ ...row, verifiedAt: new Date(), enabled: true }).status).toBe('active');
  expect(sinkView({ ...row, verifiedAt: new Date() }).status).toBe('disabled');
  expect(sinkView({ ...row, lastError: 'vendor failed' }).status).toBe('failing');
});
