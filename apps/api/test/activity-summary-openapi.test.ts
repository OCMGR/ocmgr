import { afterAll, beforeAll, expect, expectTypeOf, it } from 'vitest';
import type { operations } from '../../web/src/api/schema.js';
import { openApiDocument } from '../src/openapi.js';
import { type ApiHarness, apiHarness } from './harness.js';

let h: ApiHarness;
beforeAll(async () => {
  h = await apiHarness();
});
afterAll(async () => {
  await h?.close();
});
it('documents the member id required by the new activity summary route', async () => {
  expectTypeOf<operations['get_activity_summary']['parameters']['query']>().toMatchTypeOf<{
    member_id: string;
  }>();
  expect((await h.request('/v1/activity/summary')).status).toBe(400);
  const doc = openApiDocument() as {
    paths: Record<string, { get: { parameters: { name: string; required: boolean }[] } }>;
  };
  expect(
    doc.paths['/v1/activity/summary']?.get.parameters.find((p) => p.name === 'member_id')?.required,
  ).toBe(true);
});
