import { createHash, randomUUID } from 'node:crypto';
import { agentTextScrubber } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import {
  mergeMembers,
  recomputeProfiles,
  setAgentPrivacyMode,
  tagMember,
  valueNorm,
} from '@ocmgr/engine';
import { agentGraph, setEventsIncludePersonalData } from '@ocmgr/events';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { privateCursor } from '../src/agent-cursor.js';
import { invokeTool } from '../src/agent-privacy.js';
import { directContext, ToolAccessError } from '../src/context.js';
import { list_outbox_deliveries } from '../src/tools/events.js';
import { exploreDispatch } from '../src/tools/explore.js';
import { TOOLS_BY_NAME } from '../src/tools/index.js';

describe.skipIf(databaseUrl() === null)('agent privacy tool boundary', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  const context = (ws: string, agentChannel = true, adminEnabled = true) =>
    directContext({
      db: t.db,
      workspaceId: ws,
      writeEnabled: true,
      adminEnabled,
      agentChannel,
      actor: { type: 'user', id: 'privacy-test' },
    });
  const call = async (ws: string, name: string, args: unknown, agent = true, admin = true) => {
    const tool = TOOLS_BY_NAME.get(name);
    if (!tool) throw new Error(name);
    return invokeTool(tool, context(ws, agent, admin), tool.input.parse(args));
  };
  it('reads fixed digest counts without exposing analytics fields on an agent call', async () => {
    const { ws } = await fixture(new Date(Date.now() - 7 * 86_400_000));
    await t.db.tenant(ws, (tx) => setAgentPrivacyMode(tx, 'pseudonymous'));
    const ctx = context(ws);
    const tool = TOOLS_BY_NAME.get('get_digest');
    if (!tool || !ctx.analyticsQuery) throw new Error('Missing digest runtime');
    const query = vi.fn(ctx.analyticsQuery);
    const result = await invokeTool(
      tool,
      { ...ctx, analyticsQuery: query },
      tool.input.parse({ sections: ['kpis'], period: '28d' }),
    );
    expect(query).not.toHaveBeenCalled();
    expect(result).toMatchObject({ kpis: { active_members: { value: 1, previous: 0 } } });
    expect(JSON.stringify(result)).not.toMatch(/Ada Example|ada@example.com|outsider@example.net/);
  });
  async function fixture(activityAt = new Date()) {
    const ws = await seedWorkspace(t.system);
    const person = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const person = await seedIdentity(tx, connection, { activity: 2, externalId: 'ada-github' });
      const other = await seedIdentity(tx, connection);
      const run = await seedIngestRun(tx, connection);
      await tx.insert(schema.activityEvents).values({
        connectionId: connection,
        identityId: person.id,
        externalId: 'privacy-activity',
        type: 'issue_opened',
        occurredAt: activityAt,
        payload: {
          title: 'Ada Example asks ada@example.com and outsider@example.net +44 7700 900123',
        },
      });
      await tx.insert(schema.observations).values([
        {
          identityId: person.id,
          ingestRunId: run,
          field: 'handle',
          value: 'ada-github',
          valueNorm: valueNorm('handle', 'ada-github'),
          observedAt: new Date(),
        },
        {
          identityId: person.id,
          ingestRunId: run,
          field: 'email',
          value: 'ada@example.com',
          valueNorm: valueNorm('email', 'ada@example.com'),
          observedAt: new Date(),
        },
        {
          identityId: person.id,
          ingestRunId: run,
          field: 'name',
          value: 'Ada Example',
          valueNorm: valueNorm('name', 'Ada Example'),
          observedAt: new Date(),
        },
      ]);
      const [leftId, rightId] = [person.id, other.id].sort();
      if (!leftId || !rightId) throw new Error('missing pair');
      await tx.insert(schema.reviewItems).values({
        aIdentityId: leftId,
        bIdentityId: rightId,
        score: 0.7,
        logit: 1,
        breakdown: { tier: 'probabilistic', signals: [], anchors: [] },
      });
      await recomputeProfiles(tx, [person.memberId]);
      return person;
    });
    return { ws, id: person.memberId };
  }
  it.each(['standard', 'masked', 'pseudonymous'] as const)(
    '%s names who added a tag only when that cannot undo a pseudonym',
    async (mode) => {
      const { ws, id } = await fixture();
      await t.db.tenant(ws, async (tx) => {
        await setAgentPrivacyMode(tx, mode);
        // A teammate who is this member too: naming them would undo the pseudonym.
        await tagMember(tx, {
          memberId: id,
          tag: 'tagged-by-self',
          actor: { type: 'user', id: 'teammate' },
        });
      });
      const tool = TOOLS_BY_NAME.get('get_member');
      if (!tool) throw new Error('get_member');
      const tagged = JSON.stringify(
        await invokeTool(
          tool,
          { ...context(ws), auditActorNames: async () => new Map([['teammate', 'Quillon']]) },
          tool.input.parse({ id }),
        ),
      );
      expect(tagged).toContain('tagged-by-self');
      if (mode === 'pseudonymous') expect(tagged).not.toContain('Quillon');
      else expect(tagged).toContain('"addedBy":{"type":"user","name":"Quillon"}');
    },
  );
  it('hides Outbox subject names from an agent channel in a web session', async () => {
    const { ws, id } = await fixture();
    const eventId = randomUUID();
    const stored = await t.db.tenant(ws, async (tx) => {
      await setAgentPrivacyMode(tx, 'pseudonymous');
      const connectionId = await seedConnection(tx);
      const alias = await seedIdentity(tx, connectionId);
      const sinkId = randomUUID();
      await tx.insert(schema.sinks).values({
        id: sinkId,
        name: 'Contacts',
        kind: 'crm',
        mapping: 'hubspot',
        connectionId,
      });
      await tx.insert(schema.sinkDeliveries).values({
        sinkId,
        eventId,
        memberId: alias.memberId,
        status: 'sent',
        sentAt: new Date(),
        attempts: 1,
      });
      const merged = await mergeMembers(tx, { memberId: id, otherMemberId: alias.memberId });
      expect(merged.memberId).toBe(id);
      return alias.memberId;
    });
    const web = { ...context(ws, false), surface: 'web' as const };
    const args = { eventId };
    const direct = await invokeTool(list_outbox_deliveries, web, args);
    expect(direct.deliveries).toMatchObject([{ subject: 'Ada Example' }]);
    expect(JSON.stringify(direct)).not.toContain(stored);
    expect(JSON.stringify(direct)).not.toContain(id);
    const agent = await invokeTool(list_outbox_deliveries, { ...web, agentChannel: true }, args);
    expect(agent.deliveries).toMatchObject([{ subject: null }]);
    expect(JSON.stringify(agent)).not.toContain('Ada Example');
  });
  it('standard returns equal results on agent and non-agent contexts over populated data', async () => {
    const { ws, id } = await fixture();
    for (const [name, args] of [
      ['search_members', {}],
      ['get_member', { id, fields: ['emails'] }],
      ['list_activity', {}],
      ['get_review_queue', { unmask: 'emails' }],
    ] as const)
      expect(await call(ws, name, args)).toEqual(await call(ws, name, args, false));
  });
  it('resumes a masked roster across UUID casing but keeps provider IDs case-sensitive', async () => {
    const { ws } = await fixture();
    await t.db.tenant(ws, (tx) => setAgentPrivacyMode(tx, 'masked'));
    const tool = TOOLS_BY_NAME.get('list_discovered_targets');
    if (!tool) throw new Error('Missing list_discovered_targets');
    const handler = vi.fn(async () => ({ details: { roster: { nextCursor: 'opaque-position' } } }));
    const page = (args: unknown) =>
      invokeTool({ ...tool, handler }, context(ws), tool.input.parse(args));
    const id = 'abcdefab-1234-4123-8123-abcdefabcdef';
    const first = (await page({
      connection_id: id.toUpperCase(),
      resource_id: 'evt-A',
    })) as Awaited<ReturnType<typeof handler>>;
    const cursor = first.details.roster.nextCursor;
    expect(cursor).toMatch(/^ap1\./);
    await expect(page({ connection_id: id, resource_id: 'evt-a', cursor })).rejects.toThrow(
      'Invalid page cursor',
    );
    await expect(
      page({ connection_id: randomUUID(), resource_id: 'evt-A', cursor }),
    ).rejects.toThrow('Invalid page cursor');
    await page({ connection_id: id, resource_id: 'evt-A', cursor });
    expect(handler).toHaveBeenCalledTimes(2);
    expect(handler).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ cursor: 'opaque-position' }),
    );
    // Before UUID normalization, a cursor was bound to the exact spelling.
    const legacyScope = createHash('sha256')
      .update(JSON.stringify([tool.name, id.toUpperCase(), 'evt-A']))
      .digest('hex');
    const legacy = await privateCursor(context(ws), legacyScope, 'masked', 'previous-position');
    await page({ connection_id: id.toUpperCase(), resource_id: 'evt-A', cursor: legacy });
    expect(handler).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ cursor: 'previous-position' }),
    );
  });
  it('refuses name-sorted pages without returning data in pseudonymous mode', async () => {
    const { ws } = await fixture();
    await t.db.tenant(ws, (tx) => setAgentPrivacyMode(tx, 'pseudonymous'));
    let data: unknown;
    const result = call(ws, 'search_members', { sort: 'name', limit: 1 }).then((value) => {
      data = value;
    });
    await expect(result).rejects.toBeInstanceOf(ToolAccessError);
    await expect(result).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message:
        'Agent privacy is pseudonymous in this workspace: contact.name, contact.handle, contact.search, member text search and sorting by name are unavailable. Use member ids or contact.email_domain.',
    });
    expect(data).toBeUndefined();
  });
  it.each([
    ['masked', 'name'],
    ['pseudonymous', 'last_seen'],
  ] as const)(
    'keeps page positions confidential in %s mode when sorting by %s',
    async (mode, sort) => {
      const { ws } = await fixture();
      await t.db.tenant(ws, (tx) => setAgentPrivacyMode(tx, mode));
      const args = { sort, limit: 1 };
      const page = async (cursor?: string, agent = true) =>
        (await call(ws, 'search_members', { ...args, cursor }, agent)) as {
          members: { memberId: string }[];
          nextCursor?: string;
        };
      const standard = await page(undefined, false);
      const first = await page();
      expect(first.nextCursor).toMatch(/^ap1\./);
      expect(first.nextCursor).not.toBe(standard.nextCursor);
      const second = await page(first.nextCursor);
      expect(second.members[0]?.memberId).not.toBe(first.members[0]?.memberId);
      expect(second.members[0]?.memberId).toBe(
        (await page(standard.nextCursor)).members[0]?.memberId,
      );
      const other = await seedWorkspace(t.system);
      await t.db.tenant(other, (tx) => setAgentPrivacyMode(tx, mode));
      await expect(
        call(other, 'search_members', { ...args, cursor: first.nextCursor }),
      ).rejects.toThrow('Invalid page cursor');
    },
  );

  it('withholds retained transport bytes while preserving masked JSON inspection', async () => {
    const { ws } = await fixture();
    const rows = await t.db.tenant(ws, async (tx) => {
      // A generic push has no provider-specific scope to withhold its body.
      const connectionId = await seedConnection(tx, 'generic');
      await setEventsIncludePersonalData(tx, true);
      await setAgentPrivacyMode(tx, 'masked');
      const fields = { connectionId, verified: true };
      return tx
        .insert(schema.inboundEvents)
        .values([
          { ...fields, providerEventId: 'raw', rawPayload: Buffer.from('ada@example.com') },
          { ...fields, providerEventId: 'json', payload: { contact: 'ada@example.com' } },
        ])
        .returning({ id: schema.inboundEvents.id });
    });
    const args = { id: rows[0]?.id };
    const ordinary = await call(ws, 'get_inbound_event', args, false);
    expect(ordinary).toHaveProperty('rawPayload');
    const masked = await call(ws, 'get_inbound_event', args);
    expect(masked).not.toHaveProperty('rawPayload');
    expect(masked).toMatchObject({ payloadVisible: false });
    expect(await call(ws, 'get_inbound_event', { id: rows[1]?.id })).toMatchObject({
      payloadVisible: true,
      payload: { contact: 'a***@example.com' },
    });
  });

  it('masked refuses reveals, preserves masked addresses and leaves people/integrations alone', async () => {
    const { ws, id } = await fixture();
    await t.db.tenant(ws, (tx) => setAgentPrivacyMode(tx, 'masked'));
    for (const [name, args] of [
      ['get_member', { id, fields: ['emails'] }],
      ['get_review_queue', { unmask: 'emails' }],
      ['list_crm_assertions', { unmask: 'emails' }],
    ] as const) {
      await expect(call(ws, name, args)).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: expect.stringContaining('masked'),
      });
      await expect(call(ws, name, args, false)).resolves.toBeDefined();
    }
    const masked = await call(ws, 'get_member', { id, fields: ['emails_masked'] });
    expect(masked).toHaveProperty('emailsMasked');
    expect(JSON.stringify(masked)).not.toContain('ada@example.com');
    expect(
      await exploreDispatch(context(ws, false), {
        id: 1,
        op: 'call',
        name: 'get_member',
        args: { id, fields: ['emails'] },
      }),
    ).toMatchObject({ error: { code: 'FORBIDDEN', message: expect.stringContaining('masked') } });
  });
  it('agents can tighten settings, but cannot loosen them or disclose custom fields', async () => {
    const { ws, id } = await fixture();
    await call(ws, 'set_workspace_settings', { agent_privacy: 'masked' });
    await expect(
      call(ws, 'set_workspace_settings', { agent_privacy: 'standard' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: expect.stringContaining('masked') });
    await call(ws, 'set_workspace_settings', { agent_privacy: 'pseudonymous' });
    await call(ws, 'set_custom_field', { member_id: id, field: 'plan', value: 'pro' }, false);
    await expect(
      call(ws, 'update_custom_field', { field: 'plan', agent_visible: true }),
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: expect.stringContaining('pseudonymous'),
    });
    await call(ws, 'set_workspace_settings', { agent_privacy: 'masked' }, false);
    expect(await call(ws, 'get_workspace_settings', {}, false)).toHaveProperty(
      'agent_privacy',
      'masked',
    );
  });
  it('updates field definitions by key/id, audits changes, and requires admin', async () => {
    const { ws, id } = await fixture();
    await call(ws, 'set_custom_field', { member_id: id, field: 'plan', value: 'pro' });
    await expect(
      call(ws, 'update_custom_field', { field: 'plan', name: 'Plan' }, false, false),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const field = (await call(
      ws,
      'update_custom_field',
      { field: 'plan', agent_visible: true, name: 'Plan', description: 'Subscription' },
      false,
    )) as { id: string };
    expect(field).toMatchObject({ agentVisible: true, name: 'Plan', description: 'Subscription' });
    expect(await call(ws, 'list_custom_fields', {}, false)).toMatchObject({
      fields: [expect.objectContaining({ agentVisible: true })],
    });
    await call(ws, 'update_custom_field', { field: field.id, agent_visible: false }, false);
    const audits = await t.db.tenant(ws, (tx) => tx.select().from(schema.auditEvents));
    expect(audits.filter((row) => row.action === 'custom_field.updated')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ after: { changed: ['agent_visible', 'name', 'description'] } }),
        expect.objectContaining({ after: { changed: ['agent_visible'] } }),
      ]),
    );
    await expect(call(ws, 'update_custom_field', { field: 'plan' }, false)).rejects.toThrow(
      'at least one',
    );
  });
  it('projects populated reads, custom fields, notes, review evidence and explore', async () => {
    const { ws, id } = await fixture();
    await call(
      ws,
      'set_custom_field',
      { member_id: id, field: 'private', value: 'private-value' },
      false,
    );
    await call(
      ws,
      'set_custom_field',
      { member_id: id, field: 'public', value: 'public-value' },
      false,
    );
    await call(ws, 'update_custom_field', { field: 'public', agent_visible: true }, false);
    await call(
      ws,
      'add_note',
      {
        targetType: 'member',
        targetId: id,
        body: 'Ada Example uses ada-github and ada@example.com +44 7700 900123',
        requestId: 'privacy-note',
      },
      false,
    );
    // Standard equality covers the same reads, including nested accounts and audit evidence.
    const samples = [
      ['search_members', { include: ['custom', 'accounts'] }],
      ['get_member', { id, fields: ['custom'] }],
      ['list_activity', {}],
      ['get_review_queue', {}],
      ['list_notes', { targetType: 'member', targetId: id }],
      ['list_audit', {}],
      ['explain_link', { member_id: id }],
    ] as const;
    for (const [name, args] of samples)
      expect(await call(ws, name, args)).toEqual(await call(ws, name, args, false));
    await t.db.tenant(ws, (tx) => setAgentPrivacyMode(tx, 'pseudonymous'));
    for (const [name, args] of samples) {
      const result = await call(ws, name, args);
      const serialized = JSON.stringify(result);
      expect(serialized, name).not.toMatch(/Ada Example|ada-github|ada@example.com|private-value/);
      expect(TOOLS_BY_NAME.get(name)?.output.safeParse(result).success, name).toBe(true);
    }
    const member = await call(ws, 'get_member', { id, fields: ['custom'] });
    // A private field is not named either: that would say which fields are set on this person.
    expect((member as { memberResolvable: string[] }).memberResolvable).not.toContain(
      'custom.private',
    );
    expect(member).toMatchObject({
      memberRef: `{{datum:${id}}}`,
      memberResolvable: expect.arrayContaining([
        'email',
        'email_sha256',
        'email_md5',
        'name',
        'first_name',
        'last_name',
        'handle.github',
        'external_id.github',
        'custom.public',
      ]),
      customFields: expect.arrayContaining([
        { key: 'public', name: 'public', valueType: 'string', value: 'public-value' },
        { key: 'private', name: 'private', valueType: 'string', value: null },
      ]),
    });
    const explored = await exploreDispatch(context(ws, false), {
      id: 1,
      op: 'call',
      name: 'search_members',
      args: {},
    });
    expect(JSON.stringify(explored)).toContain(`{{datum:${id}}}`);
    expect(JSON.stringify(explored)).not.toContain('Ada Example');
  });
  it('projects organisation identity using community headcount, on list and detail', async () => {
    const { ws, id } = await fixture();
    const ids = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const second = await seedIdentity(tx, connection);
      const [small, large] = await tx
        .insert(schema.organisations)
        .values([
          {
            key: 'domain:personal.test',
            name: 'Private Person Company',
            kind: 'email_domain',
            domain: 'personal.test',
            memberCount: 1,
          },
          {
            key: 'domain:large.test',
            name: 'Large Company',
            kind: 'email_domain',
            domain: 'large.test',
            memberCount: 2,
          },
        ])
        .returning();
      if (!small || !large) throw new Error('organisation fixture');
      await tx.insert(schema.organisationMembers).values([
        { organisationId: small.id, memberId: id },
        { organisationId: large.id, memberId: id },
        { organisationId: large.id, memberId: second.memberId },
      ]);
      await setAgentPrivacyMode(tx, 'pseudonymous');
      return { small: small.id, large: large.id };
    });
    const list = await call(ws, 'list_organisations', { filters: { min_members: 1 } });
    expect(JSON.stringify(list)).not.toMatch(/Private Person Company|personal\.test/);
    expect(JSON.stringify(list)).toContain('Large Company');
    const small = await call(ws, 'get_organisation', { id: ids.small });
    expect(JSON.stringify(small)).not.toMatch(/Private Person Company|personal\.test|Ada Example/);
    expect(TOOLS_BY_NAME.get('get_organisation')?.output.safeParse(small).success).toBe(true);
  });
});

describe.skipIf(databaseUrl() === null)('agent graph values', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('holds observed and normalised handles, every display name and profile URLs, as evidence prints them', async () => {
    const ws = await seedWorkspace(t.system);
    const members = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const person = await seedIdentity(tx, connection);
      const run = await seedIngestRun(tx, connection);
      const observed = (field: 'name' | 'handle' | 'profile_url', value: string) => ({
        identityId: person.id,
        ingestRunId: run,
        field,
        value,
        valueNorm: valueNorm(field, value),
        observedAt: new Date(),
      });
      await tx
        .insert(schema.observations)
        .values([
          observed('handle', 'ada_lovelace'),
          observed('name', 'Ada L'),
          observed('name', 'Ada Lovelace'),
          observed('profile_url', 'https://github.com/ada-lovelace'),
        ]);
      await recomputeProfiles(tx, [person.memberId]);
      return (await agentGraph(tx, [person.memberId])).members;
    });
    expect(valueNorm('handle', 'ada_lovelace')).not.toBe('ada_lovelace');
    const scrub = agentTextScrubber(members, { phones: true });
    for (const evidence of [
      'handles ada_lovelace ~ ada-lovelace',
      'name "Ada L" ~ "Ada Lovelace"',
      'shared non-self url github.com/ada-lovelace',
    ])
      expect(scrub(evidence), evidence).not.toMatch(
        /ada_lovelace|Ada L"|Ada Lovelace|github\.com\/ada-lovelace/,
      );
  });
});

describe.skipIf(databaseUrl() === null)('explore continuations and agent privacy', () => {
  let t: TestDatabase;
  const secret = process.env.OCMGR_AUTH_SECRET;
  beforeAll(async () => {
    t = await freshDatabase();
    process.env.OCMGR_AUTH_SECRET = 'explore-privacy-test-secret';
  });
  afterAll(async () => {
    if (secret === undefined) delete process.env.OCMGR_AUTH_SECRET;
    else process.env.OCMGR_AUTH_SECRET = secret;
    await t?.close();
  });
  it('refuses a continuation minted under another mode', async () => {
    const ws = await seedWorkspace(t.system);
    const ctx = () =>
      directContext({
        db: t.db,
        workspaceId: ws,
        writeEnabled: false,
        agentChannel: true,
        actor: { type: 'user', id: 'explore-privacy' },
      });
    const tool = TOOLS_BY_NAME.get('explore');
    if (!tool) throw new Error('explore');
    const code =
      'if (ocmgr.resume()) return {resumed:true}; ocmgr.checkpoint({n:1}); return {partial:true};';
    const first = (await invokeTool(tool, ctx(), tool.input.parse({ code }))) as {
      continuation?: string;
    };
    expect(first.continuation).toEqual(expect.any(String));
    expect(
      await invokeTool(tool, ctx(), tool.input.parse({ code, continuation: first.continuation })),
    ).toMatchObject({ value: { resumed: true } });
    await t.db.tenant(ws, (tx) => setAgentPrivacyMode(tx, 'pseudonymous'));
    await expect(
      invokeTool(tool, ctx(), tool.input.parse({ code, continuation: first.continuation })),
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: expect.stringContaining('agent privacy changed'),
    });
  });
});
