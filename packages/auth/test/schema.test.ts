/**
 * The Drizzle tables and Better Auth's own idea of them, compared field by
 * field.
 *
 * Better Auth's adapter addresses a column by the TypeScript property name, so
 * a column it writes that our schema spells differently — or does not have —
 * fails at the *insert*, in production, on somebody's first sign-in. This runs
 * that comparison against the exact plugin set `createAuth` configures, needs
 * no database, and takes a millisecond.
 *
 * It is also the upgrade check. `better-auth` is pinned exactly (ADR 0012), and
 * the weekly bump that adds a column to `session` will fail here with the
 * column's name in the message rather than in a support thread.
 */

import { cimd } from '@better-auth/cimd';
import { getAuthTables } from '@better-auth/core/db';
import { mcp } from '@better-auth/mcp';
import { passkey } from '@better-auth/passkey';
import { scim } from '@better-auth/scim';
import { sso } from '@better-auth/sso';
import { jwt, magicLink, organization, twoFactor } from 'better-auth/plugins';
import { type Column, getTableColumns, getTableName } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { authSchema } from '../src/schema.js';
import { TWO_FACTOR_SESSION_FIELDS } from '../src/two-factor.js';

/**
 * The same plugins `createAuth` enables, with the credentials stubbed. Social
 * providers add no tables of their own — `account` is in the core schema — but
 * they are named here so that stops being an assumption.
 */
const options = {
  session: { additionalFields: TWO_FACTOR_SESSION_FIELDS },
  plugins: [
    scim({
      connections: [],
      managedConnections: {
        credentialHashSecret: 'schema-test-placeholder-at-least-32-characters',
      },
    }),
    twoFactor(),
    passkey(),
    sso({ domainVerification: { enabled: true } }),
    magicLink({ sendMagicLink: async () => undefined }),
    organization({}),
    // The authorization server (ADR 0009). `mcp()` is the OAuth provider, so
    // it brings the client, resource, token and consent models; `jwt()` brings
    // `jwks`; `cimd()` adds no table of its own and is here so that stops
    // being an assumption, exactly as the social providers are.
    jwt(),
    mcp({ loginPage: '/', consentPage: '/consent', resource: 'https://ocmgr.test/mcp' }),
    cimd({
      fetchClientMetadataResource: () => {
        throw new Error('the schema diff never fetches');
      },
      metadataProfile: 'mcp-2026-07-28',
    }),
  ],
  socialProviders: {
    github: { clientId: 'x', clientSecret: 'y' },
    slack: { clientId: 'x', clientSecret: 'y' },
  },
} as Parameters<typeof getAuthTables>[0];

const tables = getAuthTables(options);

/**
 * The columns Better Auth writes to a model, as the adapter spells them.
 *
 * `fieldName` is only set when a field is *renamed*, so the key is the name in
 * every ordinary case — reading `fieldName` alone yields undefined for almost
 * every column and turns this whole comparison into a no-op.
 */
function writtenColumns(model: string): string[] {
  const table = Object.values(tables).find((t) => t.modelName === model);
  return ['id', ...Object.entries(table?.fields ?? {}).map(([key, f]) => f.fieldName ?? key)];
}

describe('the Drizzle schema Better Auth is handed', () => {
  it('has a table for every model, keyed by the name the adapter looks up', () => {
    const models = Object.values(tables)
      .map((t) => t.modelName)
      .sort();
    expect(Object.keys(authSchema).sort()).toEqual(models);
  });

  it.each(Object.values(tables).map((t) => t.modelName))(
    'has every column Better Auth writes to %s',
    (model) => {
      const table = (authSchema as Record<string, unknown>)[model];
      expect(table, `no Drizzle table for model "${model}"`).toBeDefined();
      const columns = getTableColumns(table as never);
      for (const field of writtenColumns(model)) {
        expect(Object.keys(columns), `${model}.${field}`).toContain(field);
      }
    },
  );

  it.each(Object.values(tables).map((t) => t.modelName))(
    'has no required column of its own on %s that Better Auth never writes',
    (model) => {
      const table = (authSchema as Record<string, unknown>)[model];
      const written = new Set(writtenColumns(model));
      const columns = getTableColumns(table as never) as Record<string, Column>;
      for (const [name, column] of Object.entries(columns)) {
        if (written.has(name)) continue;
        // Otherwise every insert into this table fails on a NOT NULL for a
        // column the library has never heard of.
        expect(
          column.notNull === false || column.hasDefault === true,
          `${model}.${name} is required but Better Auth never writes it`,
        ).toBe(true);
      }
    },
  );

  it('keeps the physical names prefixed, so nothing collides with `members`', () => {
    for (const table of Object.values(authSchema)) {
      expect(getTableName(table)).toMatch(/^auth_/);
    }
  });
});
