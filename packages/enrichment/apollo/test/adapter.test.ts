import { describe, expect, it } from 'vitest';
import { fakeProvider } from '../../core/test/server.js';
import { createApollo } from '../src/index.js';

describe('Apollo adapter', () => {
  it('checks authentication and disables email and phone purchases', async () => {
    const server = await fakeProvider((req) =>
      req.url === '/api/v1/auth/health'
        ? { body: { healthy: true, is_logged_in: true } }
        : {
            body: {
              match_confidence: 'high',
              person: {
                title: 'Engineer',
                email: 'private@acme.test',
                phone_numbers: ['123'],
                organization: {
                  name: 'Acme',
                  estimated_num_employees: 70,
                  primary_domain: 'acme.test',
                },
              },
            },
          },
    );
    try {
      const adapter = createApollo({ fetch: server.fetch });
      expect(await adapter.verify('key')).toBe(true);
      const result = await adapter.lookup(
        { kind: 'linkedin', value: 'https://www.linkedin.com/in/ada' },
        'key',
      );
      expect(result).toEqual({
        fragments: [
          { field: 'title', value: 'Engineer' },
          { field: 'company', value: 'Acme' },
          { field: 'employees', value: '70' },
        ],
        organisationDomain: 'acme.test',
      });
      expect(result?.fragments.every((f) => adapter.fieldsReturned.includes(f.field))).toBe(true);
      expect(server.requests[1]).toMatchObject({
        path: '/api/v1/people/match',
        body: {
          linkedin_url: 'https://www.linkedin.com/in/ada',
          reveal_personal_emails: false,
          reveal_phone_number: false,
          run_waterfall_email: false,
          run_waterfall_phone: false,
        },
      });
    } finally {
      await server.close();
    }
  });
  it('rejects unauthenticated health and low-confidence matches', async () => {
    const server = await fakeProvider((req) =>
      req.url === '/api/v1/auth/health'
        ? { body: { healthy: true, is_logged_in: false } }
        : { body: { match_confidence: 'low', person: { title: 'Wrong' } } },
    );
    try {
      const adapter = createApollo({ fetch: server.fetch });
      expect(await adapter.verify('key')).toBe(false);
      expect(await adapter.lookup({ kind: 'email', value: 'ada@acme.test' }, 'key')).toBeNull();
    } finally {
      await server.close();
    }
  });
});
