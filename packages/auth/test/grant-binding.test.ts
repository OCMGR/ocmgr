import type { Where } from 'better-auth/adapters';
import { expect, it } from 'vitest';
import {
  bindAuthorizationCode,
  findConsentForRequest,
  withRequestedResources,
} from '../src/connectors.js';

it('never gives a combined legacy row to a single-resource authorization, and leaves ordinary lookups alone', async () => {
  const when = new Date();
  const combined = {
    id: 'combined',
    userId: 'person',
    clientId: 'client',
    resources: ['A', 'B'],
    createdAt: when,
    updatedAt: when,
  };
  const adapter = findConsentForRequest({
    findOne: async <T>(_data: { model: string; where: never[] }) => combined as T,
    findMany: async <T>() => [combined] as T[],
  });
  expect(
    await withRequestedResources(['B'], () =>
      adapter.findOne({ model: 'oauthConsent', where: [] }),
    ),
  ).toBeNull();
  expect(
    await withRequestedResources([], () => adapter.findOne({ model: 'oauthConsent', where: [] })),
  ).toBe(combined);
  expect(await adapter.findOne({ model: 'oauthConsent', where: [] })).toBe(combined);
});

it('captures the same total-order winner in concurrent authorization requests', async () => {
  const when = new Date('2026-10-14T12:00:00Z');
  const rows = ['A', 'B'].flatMap((resource) =>
    ['a', 'z'].map((suffix) => ({
      id: `${resource}-${suffix}`,
      userId: `user-${resource}`,
      clientId: `client-${resource}`,
      resources: [resource],
      createdAt: when,
      updatedAt: when,
    })),
  );
  const adapter = findConsentForRequest({
    findOne: async <T>(_data: { model: string; where: never[] }) => null as T | null,
    findMany: async <T>() => [...rows] as T[],
  });
  let release: () => void = () => {};
  const bothRead = new Promise<void>((resolve) => {
    release = resolve;
  });
  let read = 0;
  await Promise.all(
    ['A', 'B'].map((resource) =>
      withRequestedResources([resource], async () => {
        await adapter.findOne({ model: 'oauthConsent', where: [] });
        if (++read === 2) release();
        await bothRead;
        const code = JSON.stringify({
          type: 'authorization_code',
          userId: `user-${resource}`,
          query: { client_id: `client-${resource}` },
          resource: [resource],
        });
        expect(JSON.parse(bindAuthorizationCode(code)).referenceId).toBe(`${resource}-z`);
        expect(() => withRequestedResources([], () => bindAuthorizationCode(code))).toThrow();
      }),
    ),
  );
});

it.each(['updatedAt', 'createdAt', 'id'] as const)(
  'keeps the %s winner across pages when a previously read consent is revoked',
  async (winnerField) => {
    const when = new Date('2026-10-14T12:00:00Z');
    const rows = Array.from({ length: 101 }, (_, i) => ({
      id: String(i).padStart(3, '0'),
      userId: 'person',
      clientId: 'client',
      resources: [i === 0 || i === 100 ? 'A' : 'B'],
      createdAt: when,
      updatedAt: when,
    }));
    if (winnerField !== 'id') {
      const first = rows[0];
      if (first !== undefined) first[winnerField] = new Date(when.getTime() + 1);
    }
    const expectedId = winnerField === 'id' ? '100' : '000';
    let reads = 0;
    const adapter = findConsentForRequest({
      findOne: async <T>(_data: { model: string; where: never[] }) => null as T | null,
      findMany: async <T>(data: {
        where?: Where[] | undefined;
        limit?: number | undefined;
        offset?: number | undefined;
      }) => {
        const after = data.where?.find((where) => where.field === 'id' && where.operator === 'gt');
        const page = rows
          .filter((row) => after === undefined || row.id > String(after.value))
          .slice(data.offset ?? 0, (data.offset ?? 0) + (data.limit ?? 100));
        if (++reads === 1) rows.splice(10, 1);
        return page as T[];
      },
    });
    await withRequestedResources(['A'], async () => {
      const grant = await adapter.findOne<{ id: string }>({ model: 'oauthConsent', where: [] });
      expect(grant?.id).toBe(expectedId);
      expect(reads).toBe(2);
      const code = JSON.stringify({
        type: 'authorization_code',
        userId: 'person',
        query: { client_id: 'client' },
        resource: ['A'],
      });
      expect(JSON.parse(bindAuthorizationCode(code)).referenceId).toBe(expectedId);
      rows.length = 0;
      expect(await adapter.findOne({ model: 'oauthConsent', where: [] })).toBeNull();
      expect(() => bindAuthorizationCode(code)).toThrow();
    });
  },
);
