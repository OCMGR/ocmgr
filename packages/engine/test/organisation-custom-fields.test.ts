import { schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspaceWithPersonalData,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  aliasOrganisation,
  getOrganisation,
  listCustomFields,
  setCustomField,
  setOrganisationCustomField,
} from '../src/index.js';
import { segmentFields } from '../src/segment-filter.js';
import { renderOrganisationSubjects } from '../src/sinks-render.js';

describe.skipIf(databaseUrl() === null)('organisation custom fields', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('keeps subjects separate, shares only explicitly, clears without deleting, resolves aliases and renders sink fields', async () => {
    const ws = await seedWorkspaceWithPersonalData(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const person = await seedIdentity(tx, connection);
      await tx.insert(schema.organisations).values([
        { key: 'domain:acme.io', name: 'Acme', kind: 'email_domain' },
        { key: 'github:acme', name: 'acme', kind: 'github_org' },
      ]);
      const input = { organisation: 'domain:acme.io', field: 'plan', value: 'Enterprise' };
      const saved = await setOrganisationCustomField(tx, input);
      expect((await listCustomFields(tx, { subject: 'organisation' })).fields[0]).toMatchObject({
        subject: 'organisation',
        organisationCount: 1,
        memberCount: 0,
      });
      expect((await segmentFields(tx)).some((f) => f.id === 'contact.custom.plan')).toBe(false);
      await expect(
        setCustomField(tx, { memberId: person.memberId, field: 'plan', value: 'Pro' }),
      ).rejects.toThrow('field.subject');
      await setCustomField(tx, {
        memberId: person.memberId,
        field: 'plan',
        value: 'Pro',
        subject: 'both',
      });
      expect((await listCustomFields(tx)).fields[0]?.subject).toBe('both');
      expect((await getOrganisation(tx, 'domain:acme.io')).customFields).toEqual([
        { key: 'plan', name: 'plan', valueType: 'string', value: 'Enterprise' },
      ]);
      expect(
        (await renderOrganisationSubjects(tx, [saved.organisationId])).get(saved.organisationId)?.[
          'custom.plan'
        ],
      ).toBe('Enterprise');
      await aliasOrganisation(tx, { canonical: 'domain:acme.io', alias: 'github:acme' });
      const cleared = await setOrganisationCustomField(tx, {
        ...input,
        organisation: 'github:acme',
        value: null,
      });
      expect(cleared.organisationId).toBe(saved.organisationId);
      expect(await tx.select().from(schema.organisationCustomValues)).toHaveLength(1);
      expect((await getOrganisation(tx, 'domain:acme.io')).customFields[0]?.value).toBeNull();
      expect((await listCustomFields(tx)).fields[0]?.organisationCount).toBe(0);
    });
  });

  it('clearing a value the organisation never had announces and audits nothing', async () => {
    const ws = await seedWorkspaceWithPersonalData(t.system);
    await t.db.tenant(ws, async (tx) => {
      await tx
        .insert(schema.organisations)
        .values({ key: 'domain:quiet.io', name: 'Quiet', kind: 'email_domain' });
      await expect(
        setOrganisationCustomField(tx, {
          organisation: 'domain:quiet.io',
          field: 'tier',
          value: null,
        }),
      ).rejects.toMatchObject({ code: 'USAGE' });
      await tx
        .insert(schema.customFields)
        .values({ key: 'tier', name: 'Tier', subject: 'organisation' });
      await setOrganisationCustomField(tx, {
        organisation: 'domain:quiet.io',
        field: 'tier',
        value: null,
      });
      const recorded = await tx.execute<{ n: number }>(sql`
        select (select count(*)::int from outbound_events where topic = 'organisation.updated')
             + (select count(*)::int from audit_events where action = 'organisation.custom_field_set') as n
      `);
      expect(recorded.rows[0]?.n).toBe(0);
    });
  });
});
