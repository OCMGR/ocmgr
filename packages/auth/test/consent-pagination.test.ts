import { randomUUID } from 'node:crypto';
import { oauthProvider } from '@better-auth/oauth-provider';
import { schema } from '@ocmgr/db';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  bindAuthorizationCode,
  findConsentForRequest,
  withRequestedResources,
} from '../src/connectors.js';
import { authSchema } from '../src/schema.js';
import { type AuthHarness, authHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('consent lookup beyond the adapter page', () => {
  let h: AuthHarness;
  beforeAll(async () => {
    h = await authHarness();
  });
  afterAll(async () => {
    await h?.close();
  });

  it.each([101, 1000])(
    'finds an older exact grant among %i consents using the real adapter',
    async (count) => {
      const userId = randomUUID();
      const clientId = randomUUID();
      await h.auth.db.insert(schema.authUser).values({
        id: userId,
        name: 'Person',
        email: `${userId}@example.com`,
      });
      await h.auth.db.insert(schema.oauthClient).values({ id: randomUUID(), clientId });
      const when = new Date('2026-10-14T12:00:00Z');
      const rows = Array.from({ length: count }, (_, i) => ({
        id: `${userId}-${String(i).padStart(5, '0')}`,
        userId,
        clientId,
        resources: [i === count - 1 ? 'requested' : `other-${i}`],
        scopes: ['read'],
        createdAt: when,
        updatedAt: new Date(when.getTime() + (i === count - 1 ? 0 : i + 1)),
      }));
      await h.auth.db.insert(schema.oauthConsent).values(rows);
      // Use the actual provider schema and adapter defaults, not a fake page cap.
      const adapter = drizzleAdapter(h.auth.db, { provider: 'pg', schema: authSchema })({
        plugins: [
          {
            id: 'consent-schema',
            schema: oauthProvider({ loginPage: '/login', consentPage: '/consent' }).schema,
          },
        ],
      });
      const where = [
        { field: 'userId', value: userId },
        { field: 'clientId', value: clientId },
      ];
      expect(await adapter.findMany({ model: 'oauthConsent', where })).toHaveLength(100);
      const lookup = findConsentForRequest(adapter);
      await withRequestedResources(['requested'], async () => {
        const found = await lookup.findOne<{ id: string }>({ model: 'oauthConsent', where });
        expect(found?.id).toBe(rows[count - 1]?.id);
        const code = JSON.stringify({
          type: 'authorization_code',
          userId,
          query: { client_id: clientId },
          resource: ['requested'],
        });
        expect(JSON.parse(bindAuthorizationCode(code)).referenceId).toBe(rows[count - 1]?.id);
      });
    },
  );
});
