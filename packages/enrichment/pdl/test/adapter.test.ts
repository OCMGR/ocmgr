import { describe, expect, it } from 'vitest';
import { fakeProvider } from '../../core/test/server.js';
import { createPdl } from '../src/index.js';

describe('PDL adapter', () => {
  it.each([
    ['5', false],
    [' 2 ', false],
    ['5.5', false],
    ['6', true],
    ['10', true],
    ['6 out of 10', false],
    [[9], false],
    [undefined, true],
  ] as const)(
    'checks returned likelihood %j against the requested threshold',
    async (likelihood, accepted) => {
      const adapter = createPdl({
        fetch: async () => Response.json({ likelihood, data: { job_title: 'Engineer' } }),
      });
      const result = await adapter.lookup({ kind: 'email', value: 'ada@acme.test' }, 'key');
      expect(result).toEqual(
        accepted ? { fragments: [{ field: 'title', value: 'Engineer' }] } : null,
      );
    },
  );
  it('uses a free verification call and retains only allowed profile values', async () => {
    const server = await fakeProvider((req) =>
      req.url?.startsWith('/v5/autocomplete')
        ? { body: { data: [] } }
        : {
            body: {
              likelihood: 6,
              data: {
                job_title: 'Engineer',
                job_company_name: 'Acme',
                job_company_employee_count: 900,
                job_company_website: 'acme.test',
                linkedin_url: 'linkedin.com/in/ada',
                emails: ['private@acme.test'],
                phone_numbers: ['123'],
              },
            },
          },
    );
    try {
      const adapter = createPdl({ fetch: server.fetch });
      expect(await adapter.verify('test-key')).toBe(true);
      const result = await adapter.lookup({ kind: 'email', value: 'ada@acme.test' }, 'test-key');
      expect(result?.fragments.map((f) => f.field)).toEqual(['title', 'company', 'url']);
      expect(result?.fragments.every((f) => adapter.fieldsReturned.includes(f.field))).toBe(true);
      expect(JSON.stringify(result)).not.toContain('private@');
      expect(JSON.stringify(result)).not.toContain('900');
      expect(server.requests[1]).toMatchObject({
        path: '/v5/person/enrich',
        key: 'test-key',
        body: { email: 'ada@acme.test', min_likelihood: 6 },
      });
    } finally {
      await server.close();
    }
  });
  it('treats a miss and a weak match as no enrichment', async () => {
    for (const response of [
      { status: 404 },
      { body: { likelihood: 2, data: { job_title: 'Wrong person' } } },
    ]) {
      const server = await fakeProvider(() => response);
      try {
        expect(
          await createPdl({ fetch: server.fetch }).lookup(
            { kind: 'email', value: 'ada@acme.test' },
            'key',
          ),
        ).toBeNull();
      } finally {
        await server.close();
      }
    }
  });
});
