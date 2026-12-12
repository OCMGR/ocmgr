import { describe, expect, it } from 'vitest';
import { openApiDocument } from '../src/openapi.js';

describe('member list total OpenAPI contract', () => {
  it('documents the required cap flag and optional hourly estimate', () => {
    const doc = openApiDocument() as {
      paths: Record<
        string,
        {
          get: {
            responses: Record<
              string,
              {
                content: Record<
                  string,
                  { schema: { required: string[]; properties: Record<string, unknown> } }
                >;
              }
            >;
          };
        }
      >;
    };
    const response = doc.paths?.['/v1/members']?.get?.responses?.['200'];
    if (!response || !('content' in response)) throw new Error('missing member response');
    const schema = response.content?.['application/json']?.schema;
    if (!schema || !('properties' in schema)) throw new Error('missing member schema');
    expect(schema.required).toContain('totalCapped');
    expect(schema.required).not.toContain('estimatedTotal');
    expect(schema.required).not.toContain('estimatedAt');
    expect(schema.properties?.total).toMatchObject({
      description: 'Exact up to 10,000; above that it is 10,000 and totalCapped is true.',
    });
    expect(schema.properties?.totalCapped).toMatchObject({ type: 'boolean' });
    expect(schema.properties?.estimatedAt).toMatchObject({ type: 'string', format: 'date-time' });
  });
});
