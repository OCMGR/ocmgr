import { expect, it } from 'vitest';
import { openApiDocument } from '../src/openapi.js';

it("describes trust path ids only in the path and reconnect's required ids", () => {
  const doc = openApiDocument() as {
    paths: Record<
      string,
      Record<
        string,
        {
          parameters?: { name: string; in: string }[];
          requestBody?: {
            content: Record<
              string,
              { schema: { required?: string[]; properties?: Record<string, unknown> } }
            >;
          };
        }
      >
    >;
  };
  for (const method of ['patch', 'delete']) {
    const operation = doc.paths['/v1/idp/trust/{id}']?.[method];
    expect.assert(operation);
    expect(operation.parameters).toContainEqual(
      expect.objectContaining({ name: 'id', in: 'path' }),
    );
    expect(
      operation.requestBody?.content['application/json']?.schema.properties,
    ).not.toHaveProperty('id');
  }
  const body =
    doc.paths['/v1/agent-connections/reconnect']?.post?.requestBody?.content['application/json']
      ?.schema;
  expect(body?.required).toEqual(expect.arrayContaining(['client_id', 'grant_id']));
});
