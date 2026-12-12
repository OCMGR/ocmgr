import { createApiKey, listApiKeys, resolveApiKey, schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
  userActor,
} from '../../db/test/harness.js';
import { agentPrivacyMode, setAgentPrivacyMode } from '../src/agent-privacy.js';
import { getWorkspaceSettings, setWorkspaceSettings } from '../src/team.js';

describe.skipIf(databaseUrl() === null)('agent privacy settings and credentials', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it('defaults to standard, including absent settings, and audits only changes', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      expect(await agentPrivacyMode(tx)).toBe('standard');
      expect(await getWorkspaceSettings(tx)).toHaveProperty('agent_privacy', 'standard');
      await setAgentPrivacyMode(tx, 'standard', userActor);
      await setWorkspaceSettings(tx, { agentPrivacy: 'masked', actor: userActor });
      await setAgentPrivacyMode(tx, 'masked', userActor);
      const rows = await tx.select().from(schema.auditEvents);
      expect(rows.filter((row) => row.action === 'settings.agent_privacy')).toMatchObject([
        { actorId: userActor.id, after: { from: 'standard', to: 'masked' } },
      ]);
      const columns = (await tx.execute(sql`select agent_privacy from workspace_settings`)).rows;
      expect(columns).toEqual([{ agent_privacy: 'masked' }]);
    });
    await t.superuser.query('delete from workspace_settings where workspace_id = $1', [ws]);
    expect(await t.db.tenant(ws, agentPrivacyMode)).toBe('standard');
  });

  it.each(['standard', 'masked', 'pseudonymous'] as const)(
    'defaults new keys from %s and audits explicit integration',
    async (mode) => {
      const ws = await seedWorkspace(t.system);
      const key = await t.db.tenant(ws, async (tx) => {
        await setAgentPrivacyMode(tx, mode, userActor);
        const key = await createApiKey(tx, {
          name: 'default',
          scopes: ['read'],
          createdBy: userActor,
        });
        const integration = await createApiKey(tx, {
          name: 'integration',
          scopes: ['read'],
          purpose: 'integration',
          createdBy: userActor,
        });
        expect(key.purpose).toBe(mode === 'standard' ? 'integration' : 'agent');
        expect(integration.purpose).toBe('integration');
        expect(await listApiKeys(tx)).toEqual(
          expect.arrayContaining([expect.objectContaining({ id: key.id, purpose: key.purpose })]),
        );
        const audits = await tx.select().from(schema.auditEvents);
        expect(
          audits.find(
            (row) =>
              row.action === 'api_key.created' &&
              (row.after as { name?: string })?.name === 'integration',
          )?.after,
        ).toMatchObject({ purpose: 'integration', explicitIntegration: mode !== 'standard' });
        return key;
      });
      expect(await resolveApiKey(t.db, key.token)).toMatchObject({
        ok: true,
        key: { purpose: key.purpose },
      });
    },
  );

  it('rejects unknown database modes and purposes and defaults custom fields to hidden', async () => {
    const ws = await seedWorkspace(t.system);
    await expect(
      t.db.tenant(ws, (tx) =>
        tx.execute(sql`update workspace_settings set agent_privacy = 'invalid'`),
      ),
    ).rejects.toThrow();
    await t.db.tenant(ws, async (tx) => {
      const [field] = await tx
        .insert(schema.customFields)
        .values({ key: 'test', name: 'Test' })
        .returning();
      expect(field?.agentVisible).toBe(false);
      const key = await createApiKey(tx, { name: 'test', scopes: ['read'], createdBy: userActor });
      expect(key.purpose).toBe('integration');
    });
    await expect(
      t.db.tenant(ws, (tx) => tx.execute(sql`update api_keys set purpose = 'invalid'`)),
    ).rejects.toThrow();
  });
});

describe.skipIf(databaseUrl() === null)('agent-only destination override', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('retains personal data in the shared sink/Outpost log while agent destinations suppress it', async () => {
    const {
      agentPersonalData,
      eventProfile,
      eventsIncludePersonalData,
      recordEvent,
      setEventsIncludePersonalData,
    } = await import('@ocmgr/events');
    const { seedConnection, seedIdentity } = await import('../../db/test/harness.js');
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const member = await seedIdentity(tx, await seedConnection(tx));
      await setAgentPrivacyMode(tx, 'pseudonymous');
      await setEventsIncludePersonalData(tx, true);
      expect(await agentPersonalData(tx)).toBe(false);
      const profile = eventProfile(
        { name: 'Ada Example', email: 'ada@example.com' },
        await eventsIncludePersonalData(tx),
      );
      const event = await recordEvent(tx, {
        topic: 'member.created',
        data: { member_id: member.memberId, sources: ['github'], profile },
      });
      const rows = await tx.select().from(schema.outboundEvents);
      expect(rows.find((r) => r.id === event.id)?.payload).toMatchObject({
        profile: { name: 'Ada Example', email: 'ada@example.com' },
      });
    });
  });
});

describe.skipIf(databaseUrl() === null)('analyst transaction privacy', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('gates queries, aliases, expressions and saved reports before projection, without leaking across transactions', async () => {
    const { seedConnection, seedIdentity } = await import('../../db/test/harness.js');
    const { setEventsIncludePersonalData } = await import('@ocmgr/events');
    const { runQuery, describeAnalytics } = await import('../src/analytics.js');
    const { createReport, runReport } = await import('../src/analytics-reports.js');
    const ws = await seedWorkspace(t.system);
    const member = await t.db.tenant(ws, async (tx) => {
      const member = await seedIdentity(tx, await seedConnection(tx));
      await tx
        .insert(schema.memberProfiles)
        .values({ memberId: member.memberId, attrs: { name: 'Ada Example' } });
      await setEventsIncludePersonalData(tx, true);
      await setAgentPrivacyMode(tx, 'pseudonymous');
      return member;
    });
    for (const expression of [
      'display_name',
      'display_name as person',
      'upper(display_name) as person',
    ]) {
      const input = {
        sql: `select ${expression} from analytics.members where member_id='${member.memberId}'`,
      };
      const key = expression === 'display_name' ? 'display_name' : 'person';
      expect(await runQuery(t.db, ws, input, { agentPseudonymous: true })).toMatchObject({
        rows: [{ [key]: null }],
      });
      expect(await runQuery(t.db, ws, input)).toMatchObject({
        rows: [{ [key]: expression.startsWith('upper') ? 'ADA EXAMPLE' : 'Ada Example' }],
      });
    }
    const report = await t.db.tenant(ws, (tx) =>
      createReport(
        tx,
        { name: 'Privacy', sql: 'select upper(display_name) as person from analytics.members' },
        userActor,
      ),
    );
    expect(await runReport(t.db, ws, { id: report.id }, { agentPseudonymous: true })).toMatchObject(
      { rows: [{ person: null }] },
    );
    expect(await describeAnalytics(t.db, ws, { agentPseudonymous: true })).toHaveProperty(
      'personal_data_enabled',
      false,
    );
    expect(await describeAnalytics(t.db, ws)).toHaveProperty('personal_data_enabled', true);
  });
});

describe.skipIf(databaseUrl() === null)('analyst organisation names and titles', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('nulls small-organisation names and activity and thread titles under pseudonymous, before aliases, expressions or reports', async () => {
    const { seedConnection, seedIdentity } = await import('../../db/test/harness.js');
    const { runQuery } = await import('../src/analytics.js');
    const { createReport, runReport } = await import('../src/analytics-reports.js');
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const ada = await seedIdentity(tx, connection, { activity: 1 });
      const bob = await seedIdentity(tx, connection);
      const carol = await seedIdentity(tx, connection);
      await tx.execute(
        sql`update activity_events set payload = '{"title":"Ada Lovelace says hello"}'::jsonb, thread_ref = 't1'`,
      );
      const orgs = await tx
        .insert(schema.organisations)
        .values([
          {
            key: 'domain:ada-lovelace.test',
            name: 'Ada Lovelace',
            kind: 'email_domain',
            domain: 'ada-lovelace.test',
          },
          { key: 'domain:acme.test', name: 'Acme Corp', kind: 'email_domain', domain: 'acme.test' },
          {
            key: 'domain:staffed.test',
            name: 'Staffed Solo',
            kind: 'email_domain',
            domain: 'staffed.test',
          },
        ])
        .returning({ id: schema.organisations.id, key: schema.organisations.key });
      const id = (key: string) => orgs.find((o) => o.key === key)?.id as string;
      await tx.insert(schema.organisationMembers).values([
        { organisationId: id('domain:ada-lovelace.test'), memberId: ada.memberId },
        { organisationId: id('domain:acme.test'), memberId: bob.memberId },
        { organisationId: id('domain:acme.test'), memberId: carol.memberId },
        // One community member and one of the workspace's own staff: still one person.
        { organisationId: id('domain:staffed.test'), memberId: bob.memberId },
        { organisationId: id('domain:staffed.test'), memberId: ada.memberId },
      ]);
      const [team] = await tx
        .insert(schema.tags)
        .values({ name: 'team' })
        .returning({ id: schema.tags.id });
      if (!team) throw new Error('team tag');
      await tx.insert(schema.memberTags).values({ memberId: ada.memberId, tagId: team.id });
      await setAgentPrivacyMode(tx, 'pseudonymous');
    });
    const names = async (privacy: { agentPseudonymous?: boolean }) =>
      (
        await runQuery(
          t.db,
          ws,
          {
            sql: "select name, name as company, lower(name) as lowered, coalesce(name, 'none') as either from analytics.organisations order by organisation_id",
            include_non_persons: true,
          },
          privacy,
        )
      ).rows
        .map((row) => row.company)
        .sort();
    expect(await names({})).toEqual(['Acme Corp', 'Ada Lovelace', 'Staffed Solo']);
    expect(await names({ agentPseudonymous: true })).toEqual(['Acme Corp', null, null]);
    const report = await t.db.tenant(ws, (tx) =>
      createReport(
        tx,
        { name: 'Companies', sql: 'select upper(name) as company from analytics.organisations' },
        userActor,
      ),
    );
    const rows = (
      await runReport(t.db, ws, { id: report.id, format: 'json' }, { agentPseudonymous: true })
    ).rows;
    expect(rows.map((row) => row.company).sort()).toEqual(['ACME CORP', null, null]);
    const titles = async (privacy: { agentPseudonymous?: boolean }) =>
      (
        await runQuery(
          t.db,
          ws,
          {
            sql: 'select (select max(title) from analytics.activity) as activity, (select max(title) from analytics.threads) as thread',
            include_non_persons: true,
          },
          privacy,
        )
      ).rows[0];
    expect(await titles({})).toEqual({
      activity: 'Ada Lovelace says hello',
      thread: 'Ada Lovelace says hello',
    });
    expect(await titles({ agentPseudonymous: true })).toEqual({ activity: null, thread: null });
  });
});
