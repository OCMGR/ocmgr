/**
 * Every surface refuses values a custom field's type cannot hold, through one
 * check in @ocmgr/core. Otherwise an int field could show "twelve" on a profile
 * while numeric filters silently exclude the person.
 */
import { schema } from '@ocmgr/db';
import { directContext, TOOLS_BY_NAME } from '@ocmgr/mcp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedConnection, seedIdentity } from '../../../packages/db/test/harness.js';
import { type ApiHarness, apiHarness, databaseUrl, post } from './harness.js';

describe.skipIf(databaseUrl() === null)(
  'custom field values are checked against their type',
  () => {
    let h: ApiHarness;
    let memberId: string;
    beforeAll(async () => {
      h = await apiHarness();
      memberId = await h.t.db.tenant(h.workspaceId, async (tx) => {
        const identity = await seedIdentity(tx, await seedConnection(tx));
        return identity.memberId;
      });
      await h.t.db.tenant(h.workspaceId, (tx) =>
        tx
          .insert(schema.organisations)
          .values({ key: 'domain:acme.io', name: 'Acme', kind: 'email_domain' }),
      );
    });
    afterAll(async () => {
      await h?.close();
    });

    const errorOf = async (response: Response) =>
      ((await response.json()) as { error: { code: string; message: string } }).error;

    it('refuses a word in an existing int field over REST, and keeps the old value', async () => {
      const path = `/v1/members/${memberId}/custom-fields`;
      expect(
        await h.json(path, post({ field: 'seats', name: 'Seats', value_type: 'int', value: '12' })),
      ).toMatchObject({ key: 'seats', value: '12' });
      const refused = await h.request(path, post({ field: 'seats', value: 'twelve' }));
      expect(refused.status).toBe(400);
      const error = await errorOf(refused);
      expect(error.code).toBe('USAGE');
      expect(error.message).toMatch(/"Seats" is a whole-number \(int\) field.*not "twelve"/);
      const [row] = await h.t.db.tenant(h.workspaceId, (tx) =>
        tx.select({ value: schema.memberCustomValues.value }).from(schema.memberCustomValues),
      );
      expect(row?.value).toBe('12');
      expect(await h.json(path, post({ field: 'seats', value: null }))).toMatchObject({
        value: null,
      });
    });

    it('uses an existing field’s type even when the caller supplies another type', async () => {
      const path = `/v1/members/${memberId}/custom-fields`;
      await h.json(path, post({ field: 'plan', value_type: 'string', value: 'Free' }));
      expect(
        await h.json(path, post({ field: 'plan', value_type: 'int', value: 'Team' })),
      ).toMatchObject({ key: 'plan', value: 'Team' });
      await h.json(
        '/v1/organisations/domain%3Aacme.io/custom-fields',
        post({ field: 'region', value_type: 'string', value: 'West' }),
      );
      expect(
        await h.json(
          '/v1/organisations/domain%3Aacme.io/custom-fields',
          post({ field: 'region', value_type: 'int', value: 'East' }),
        ),
      ).toMatchObject({ key: 'region', value: 'East' });
    });

    it('refuses at the path when the call defines the field with a type', async () => {
      const refused = await h.request(
        `/v1/members/${memberId}/custom-fields`,
        post({ field: 'renewal', value_type: 'date', value: 'next spring' }),
      );
      expect(refused.status).toBe(400);
      expect((await errorOf(refused)).message).toMatch(/date field/);
      expect(await h.json('/v1/custom-fields')).not.toMatchObject({
        fields: expect.arrayContaining([expect.objectContaining({ key: 'renewal' })]),
      });
    });

    it('refuses through MCP and on an organisation field the same way', async () => {
      const tool = TOOLS_BY_NAME.get('set_custom_field');
      if (!tool) throw new Error('missing tool');
      await h.json(
        `/v1/members/${memberId}/custom-fields`,
        post({ field: 'beta', value_type: 'boolean', value: 'true' }),
      );
      const viaMcp = await tool
        .handler(directContext({ db: h.t.db, workspaceId: h.workspaceId, writeEnabled: true }), {
          member_id: memberId,
          field: 'beta',
          value: 'maybe',
        })
        .catch((error: unknown) => error);
      expect((viaMcp as Error).message).toMatch(/yes\/no \(boolean\) field/);
      const org = await h.request(
        '/v1/organisations/domain%3Aacme.io/custom-fields',
        post({ field: 'employees_band', value_type: 'number', value: 'lots' }),
      );
      expect(org.status).toBe(400);
      expect((await errorOf(org)).message).toMatch(/number field/);
    });
  },
);
