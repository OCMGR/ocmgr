import { randomUUID } from 'node:crypto';
import { oauthProvider } from '@better-auth/oauth-provider';
import { schema } from '@ocmgr/db';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  bindAuthorizationCode,
  consentGrant,
  findConsentForRequest,
  keepOtherWorkspaceConsents,
  withRequestedResources,
} from '../src/connectors.js';
import { authSchema } from '../src/schema.js';
import { type AuthHarness, authHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('consent winner across database collations', () => {
  let h: AuthHarness;
  beforeAll(async () => {
    h = await authHarness();
  });
  afterAll(async () => {
    await h?.close();
  });

  it.each([
    ['C', null],
    ['en-US-x-icu', null],
    ['C', 'updated_at'],
    ['C', 'created_at'],
  ] as const)(
    'uses the bound grant under %s collation with sub-ms %s',
    async (collation, preciseColumn) => {
      // The fresh test database alone is altered. Exercise both the Compose
      // byte order and a locale that puts Z after a, as hosted databases may.
      await h.t.pool.query(
        `ALTER TABLE auth_oauth_consent ALTER COLUMN id TYPE text COLLATE "${collation}"`,
      );
      const userId = randomUUID();
      const clientId = randomUUID();
      const resource = `https://ocmgr.test/mcp/${randomUUID()}`;
      await h.auth.db.insert(schema.authUser).values({
        id: userId,
        name: 'Person',
        email: `${userId}@example.com`,
      });
      await h.auth.db.insert(schema.oauthClient).values({ id: randomUUID(), clientId });
      // Better Auth generates 32-character IDs from a-z, A-Z and 0-9. Consent
      // timestamps are second-precision, so concurrent decisions can tie.
      const prefix = randomUUID().replaceAll('-', '').slice(0, 31);
      const when = new Date('2026-10-24T12:00:00Z');
      await h.auth.db.insert(schema.oauthConsent).values(
        ['Z', 'a'].map((suffix) => ({
          id: `${prefix}${suffix}`,
          userId,
          clientId,
          resources: [resource],
          scopes: ['read'],
          createdAt: when,
          updatedAt: when,
        })),
      );
      if (preciseColumn !== null) {
        // DEFAULT now() can persist microseconds even though the provider's
        // current writes use JS Dates. Exercise valid stored precision that
        // every JS reader truncates to milliseconds, with the raw SQL winner
        // intentionally opposite to the ID winner.
        await h.t.pool.query(
          `UPDATE auth_oauth_consent SET ${preciseColumn} = $1::timestamptz
             + CASE WHEN id = $2 THEN interval '900 microseconds'
                    ELSE interval '100 microseconds' END
           WHERE client_id = $3`,
          [when.toISOString(), `${prefix}Z`, clientId],
        );
      }
      const adapter = drizzleAdapter(h.auth.db, { provider: 'pg', schema: authSchema })({
        plugins: [
          {
            id: 'consent-schema',
            schema: oauthProvider({ loginPage: '/login', consentPage: '/consent' }).schema,
          },
        ],
      });
      const lookup = findConsentForRequest(adapter);
      await withRequestedResources([resource], async () => {
        const selected = await lookup.findOne<{ id: string }>({
          model: 'oauthConsent',
          where: [
            { field: 'userId', value: userId },
            { field: 'clientId', value: clientId },
          ],
        });
        const code = JSON.parse(
          bindAuthorizationCode(
            JSON.stringify({
              type: 'authorization_code',
              userId,
              query: { client_id: clientId },
              resource: [resource],
            }),
          ),
        );
        expect(code.referenceId).toBe(`${prefix}a`);
        expect(selected?.id).toBe(code.referenceId);
        // This is the read used by the hosted MCP token guard, before consent
        // cleanup has had a chance to remove the losing row.
        expect((await consentGrant(h.auth, { userId, clientId, resource }))?.id).toBe(
          code.referenceId,
        );
        await keepOtherWorkspaceConsents(h.auth, { userId, clientId, resources: [resource] });
        expect((await consentGrant(h.auth, { userId, clientId, resource }))?.id).toBe(
          code.referenceId,
        );
      });
    },
  );
});
