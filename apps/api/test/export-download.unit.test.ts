import type { TenantDb } from '@ocmgr/db';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { describe, expect, it, vi } from 'vitest';
import { openApiDocument } from '../src/openapi.js';
import { contractRouter } from './contract-harness.js';

type ExportResponse = {
  content: { 'application/json': { schema: object } };
  headers: { 'Content-Disposition': { description: string } };
};
const { paths } = openApiDocument() as {
  paths: Record<string, { get: { responses: { 200: ExportResponse } } }>;
};
const ajv = new Ajv2020({ strict: false });
addFormats.default(ajv);
const id = '00000000-0000-4000-8000-000000000001';

describe.each([
  ['/v1/export', 'members'],
  ['/v1/export/activity', 'events'],
  ['/v1/export/organisations', 'organisations'],
  ['/v1/export/event-attendance', 'records'],
] as const)('%s', (path, key) => {
  const url = `${path}?format=json${key === 'records' ? `&member_id=${id}` : ''}`;
  const tenant = vi.fn(async () => ({ rows: [], [key]: [] }));
  const app = contractRouter({ tenant } as unknown as TenantDb);

  it('publishes both the JSON download and its envelope', async () => {
    const response = paths[path]?.get.responses[200];
    if (!response) throw new Error('missing export response');
    const validate = ajv.compile(response.content['application/json'].schema);
    const download = await app.request(`${url}&download=1`);
    expect(download.status).toBe(200);
    expect(download.headers.get('Content-Disposition')).toMatch(/attachment; filename=".*\.json"/);
    const document = await download.json();
    expect(document).toMatchObject({ workspaceId: expect.any(String), [key]: [] });
    expect(validate(document), ajv.errorsText(validate.errors)).toBe(true);
    expect(validate({ workspaceId: id })).toBe(false);
    expect(validate(await (await app.request(url)).json())).toBe(true);
    expect(response.headers['Content-Disposition'].description).toContain('JSON');
  });

  it.each(['download=', 'download=1&download=bogus', 'download=bogus'])(
    'refuses %s before exporting',
    async (query) => {
      tenant.mockClear();
      const response = await app.request(`${url}&${query}`);
      expect(response.status).toBe(400);
      expect(await response.text()).toMatch(/download.*true.*false.*1.*0/);
      expect(tenant).not.toHaveBeenCalled();
    },
  );
});
