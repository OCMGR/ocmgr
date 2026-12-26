import type { TenantDb } from '@ocmgr/db';
import { beforeEach, expect, it, vi } from 'vitest';
import { TAG_PARAMS } from '../src/v1/bindings/shared.js';
import { boundRoutes } from '../src/v1/bindings.js';
import { contractRouter } from './contract-harness.js';

const tenant = vi.fn();
const app = contractRouter({ tenant } as unknown as TenantDb);
beforeEach(() => tenant.mockReset());

// Discover filters from the bindings, so a new one is covered without a list here.
for (const route of boundRoutes().filter((route) => route.tool.startsWith('export_'))) {
  const filters = new Map<string, boolean>();
  route.input(
    {
      req: {
        query: (name: string) => void filters.set(name, false),
        queries: (name: string) => void filters.set(name, true),
      },
      get: () => undefined,
    } as never,
    undefined,
  );
  for (const [name, list] of filters) {
    if (['format', 'sort', 'tz'].includes(name)) continue;
    it(`refuses a blank ${name} on ${route.path}`, async () => {
      // No tag has any of these names.
      tenant.mockResolvedValue(new Set());
      for (const value of ['', '++', list ? `+,++&${name}=,,` : `&${name}=x`]) {
        const response = await app.request(`/v1${route.path}?${name}=${value}`);
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({
          error: {
            code: 'USAGE',
            message: `No value was given for: ${name}. Nothing was exported.`,
          },
        });
      }
      const looksUpNames = (TAG_PARAMS as readonly string[]).includes(name);
      expect(tenant).toHaveBeenCalledTimes(looksUpNames ? 1 : 0);
    });
  }
}

const exported = { rows: [], organisations: [] };

it('exports by a tag whose name is a comma', async () => {
  tenant.mockResolvedValueOnce(new Set([','])).mockResolvedValue(exported);
  expect((await app.request('/v1/export/organisations?tag=,')).status).toBe(200);
});

it.each(['tag=&tag=cohort', 'query=,', 'format=&sort=&expected_workspace=&expected_user='])(
  'still exports with %s',
  async (query) => {
    tenant.mockResolvedValue(exported);
    expect((await app.request(`/v1/export/organisations?${query}`)).status).toBe(200);
  },
);
