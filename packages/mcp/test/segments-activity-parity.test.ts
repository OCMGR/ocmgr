import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { classifyError, redactMember, runQuery, tagMember } from '@ocmgr/engine';
import { createRoutine } from '@ocmgr/events';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { directContext } from '../src/context.js';
import { TOOLS_BY_NAME } from '../src/tools/index.js';

describe.skipIf(databaseUrl() === null)('segments/activity MCP parity regressions', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `test:${Buffer.alloc(32, 9).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });
  const call = async (ws: string, name: string, input: unknown) => {
    const tool = TOOLS_BY_NAME.get(name);
    if (!tool) throw new Error(`Missing tool ${name}`);
    const output = await tool.handler(
      directContext({
        db: t.db,
        workspaceId: ws,
        writeEnabled: true,
        adminEnabled: true,
        actor: { type: 'user', id: 'parity-user' },
      }),
      tool.input.parse(input),
    );
    return tool.output.parse(output) as Record<string, unknown>;
  };

  it('reports segment reuse, evaluation, removal outcomes, status counts, vocabulary and legacy conversion', async () => {
    const ws = await seedWorkspace(t.system);
    const [a, b, c] = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      return [
        await seedIdentity(tx, connection),
        await seedIdentity(tx, connection),
        await seedIdentity(tx, connection),
      ];
    });
    if (!a || !b || !c) throw new Error('Missing fixture');
    await t.db.tenant(ws, (tx) => tagMember(tx, { memberId: a.memberId, tag: 'speaker' }));
    expect(await call(ws, 'preview_segment', { filter: {} })).toMatchObject({
      count: 0,
      sample: [],
      sentence: 'Added by hand',
    });
    const filter = { field: 'contact.tags', op: 'any_of', value: ['speaker'] };
    const segment = await call(ws, 'create_segment', {
      name: 'Speakers',
      definition: { filter },
      statuses: [{ key: 'contacted', label: 'Contacted', tone: 'accent' }],
    });
    expect(segment).toMatchObject({
      created: true,
      memberCount: 1,
      sentence: expect.any(String),
      evaluatedAt: expect.any(String),
    });
    expect(
      await call(ws, 'create_segment', {
        name: 'speakers',
        description: 'ignored',
        definition: {},
      }),
    ).toMatchObject({
      id: segment.id,
      created: false,
      memberCount: 1,
      definition: segment.definition,
    });
    await call(ws, 'add_to_segment', { segment: segment.id, member_ids: [b.memberId] });
    expect(
      await call(ws, 'remove_from_segment', {
        segment: segment.id,
        member_ids: [a.memberId, b.memberId, c.memberId],
      }),
    ).toMatchObject({ removed: 1, stillMatched: [a.memberId], notMember: [c.memberId] });
    await call(ws, 'set_segment_member_status', {
      segment: segment.id,
      memberId: a.memberId,
      status: 'contacted',
      snooze_until: '2099-01-01T00:00:00Z',
    });
    expect(await call(ws, 'segment_status', { segment: segment.id })).toMatchObject({
      memberCount: 1,
      statusCounts: { contacted: 0 },
      snoozedCount: 1,
    });
    expect(
      await call(ws, 'update_segment', { segment: segment.id, description: 'Updated' }),
    ).toMatchObject({
      memberCount: 1,
      evaluatedAt: expect.any(String),
      sentence: expect.any(String),
    });
    expect(await call(ws, 'segment_history', { segment: segment.id })).toMatchObject({
      transitions: expect.arrayContaining([
        expect.objectContaining({
          direction: 'entered',
          change: { summary: 'matched the filter' },
        }),
        expect.objectContaining({
          direction: 'status',
          change: { summary: 'status changed by hand' },
        }),
      ]),
    });
    const legacy = await call(ws, 'create_segment', {
      name: 'Legacy',
      definition: { source: 'github', company: 'Example' },
    });
    expect(legacy.filterEquivalent).toEqual({
      all: [
        { field: 'contact.sources', op: 'any_of', value: ['github'] },
        { field: 'contact.company', op: 'contains', value: 'Example' },
      ],
    });
    await call(ws, 'set_custom_field', {
      member_id: a.memberId,
      field: 'plan',
      name: 'Plan',
      value_type: 'string',
      value: 'Team',
    });
    expect(await call(ws, 'list_segment_fields', {})).toMatchObject({
      activityWhere: { properties: { needs_reply: expect.any(Object), types: expect.any(Object) } },
      fields: expect.arrayContaining([
        expect.objectContaining({
          id: 'contact.custom.Plan',
          example: { field: 'contact.custom.Plan', op: 'is', value: 'example' },
        }),
      ]),
    });
  });

  it('previews tag archive consequences without mutation and reports restoration', async () => {
    const ws = await seedWorkspace(t.system);
    const member = await t.db.tenant(ws, async (tx) => seedIdentity(tx, await seedConnection(tx)));
    const tag = await call(ws, 'create_tag', {
      name: 'Speaker',
      entity_types: ['contact', 'organisation', 'organization'],
    });
    expect(tag.entityTypes).toEqual(['contact', 'organization']);
    await call(ws, 'tag_member', { member_id: member.memberId, tag: 'Speaker' });
    const segment = await call(ws, 'create_segment', {
      name: 'Speakers',
      definition: { filter: { field: 'contact.tags', op: 'any_of', value: ['Speaker'] } },
    });
    const preview = await call(ws, 'delete_tag', { tag: 'Speaker', dry_run: true });
    expect(preview).toMatchObject({
      dryRun: true,
      members: 1,
      affectedSegments: [{ id: segment.id, name: 'Speakers' }],
    });
    expect(preview).not.toHaveProperty('deletedAt');
    expect(await call(ws, 'segment_status', { segment: segment.id })).toMatchObject({
      memberCount: 1,
    });
    expect(await call(ws, 'delete_tag', { tag: 'Speaker' })).toMatchObject({
      dryRun: false,
      members: 1,
      affectedSegments: preview.affectedSegments,
    });
    expect(await call(ws, 'segment_status', { segment: segment.id })).toMatchObject({
      broken: true,
      brokenReason: expect.stringContaining('archived'),
    });
    expect(await call(ws, 'create_tag', { name: 'Speaker' })).toMatchObject({
      restored: true,
      memberCount: 0,
      affectedSegments: preview.affectedSegments,
    });
    expect(await call(ws, 'segment_status', { segment: segment.id })).toMatchObject({
      memberCount: 0,
    });
  });

  it('refuses impossible draft destinations, returns readiness and marks archived rules', async () => {
    const ws = await seedWorkspace(t.system);
    const source = await t.db.tenant(ws, (tx) => seedConnection(tx, 'generic'));
    const exported = await t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .insert(schema.connections)
        .values({ name: 'Export', kind: 'slack', config: { connector: 'slack-export' } })
        .returning();
      if (!row) throw new Error('Missing export');
      return row.id;
    });
    const input = {
      name: 'Draft',
      source: 'generic',
      destination_channel_id: 'C01234',
      enabled: false,
    };
    for (const id of [source, exported, randomUUID()]) {
      const error = await call(ws, 'create_routing_rule', {
        ...input,
        destination_connection_id: id,
      }).catch((e: unknown) => e);
      expect(classifyError(error).code).toBe(
        id === source || id === exported ? 'USAGE' : 'NOT_FOUND',
      );
    }
    expect(await call(ws, 'list_routing_rules', {})).toMatchObject({
      readinessSummary: {
        ready: false,
        reason: 'No Slack Web API or Microsoft Teams connection is connected.',
      },
      total: 0,
    });
    await t.db.tenant(ws, (tx) =>
      tx
        .insert(schema.connections)
        .values({ name: 'Teams', kind: 'generic', config: { connector: 'teams' } }),
    );
    expect(await call(ws, 'list_routing_rules', {})).toMatchObject({
      readinessSummary: {
        ready: false,
        reason: 'No Microsoft Teams connection can post yet.',
        hint: expect.stringContaining('ChannelMessage.Send'),
      },
      readiness: [{ auth: 'oauth2', canPost: false }],
    });
    const slack = await t.db.tenant(ws, (tx) => seedConnection(tx, 'slack'));
    expect(await call(ws, 'list_routing_rules', {})).toMatchObject({
      readinessSummary: {
        ready: false,
        hint: expect.stringMatching(/chat:write.*ChannelMessage.Send/),
      },
    });
    const rule = await call(ws, 'create_routing_rule', {
      ...input,
      destination_connection_id: slack,
    });
    expect(
      await call(ws, 'list_routing_deliveries', { rule: rule.id, status: 'held' }),
    ).toMatchObject({ total: 0 });
    await call(ws, 'delete_routing_rule', { rule: rule.id });
    expect(await call(ws, 'list_routing_rules', { include_deleted: true })).toMatchObject({
      rules: [expect.objectContaining({ id: rule.id, state: 'archived' })],
    });
  });

  it('dry-runs routine sends without attempts, notes or idempotency receipts', async () => {
    const ws = await seedWorkspace(t.system);
    const seeded = await t.db.tenant(ws, async (tx) => {
      const member = await seedIdentity(tx, await seedConnection(tx));
      const [org] = await tx
        .insert(schema.organisations)
        .values({
          key: 'domain:example.com',
          name: 'Example',
          kind: 'email_domain',
          memberCount: 1,
        })
        .returning();
      if (!org) throw new Error('Missing org');
      await tx
        .insert(schema.organisationMembers)
        .values({ memberId: member.memberId, organisationId: org.id });
      return { memberId: member.memberId, organisationId: org.id };
    });
    const routine = await t.db.tenant(ws, (tx) =>
      createRoutine(
        tx,
        {
          type: 'claude_routine',
          topics: ['member.created'],
          config: {
            url: 'https://api.anthropic.com/v1/claude_code/routines/trig_PARITY/fire',
            instructions: 'Inspect',
          },
          credentials: { token: 'test-token' },
        },
        { type: 'user' },
      ),
    );
    for (const [name, subject] of [
      ['send_member_to_agent', { member_id: seeded.memberId }],
      ['send_organisation_to_agent', { id: seeded.organisationId }],
    ] as const) {
      expect(
        await call(ws, name, {
          ...subject,
          destination_id: routine.destination.id,
          note: 'Do not store',
          idempotency_key: 'preview',
          dry_run: true,
        }),
      ).toMatchObject({ dryRun: true, wouldSend: true, sent: false });
    }
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.routineDeliveries))).toEqual([]);
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.toolIdempotency))).toEqual([]);
    await t.db.tenant(ws, (tx) =>
      tx.insert(schema.mcpSubscriptions).values({
        id: 'sub_parity_other',
        principal: 'user:someone-else',
        eventName: 'member.sent',
        arguments: {},
        callbackHash: 'test',
        expiresAt: new Date('2099-01-01'),
      }),
    );
    await expect(
      call(ws, 'send_member_to_agent', {
        member_id: seeded.memberId,
        destination_id: 'sub_parity_other',
        dry_run: true,
      }),
    ).rejects.toThrow();
  });

  it('exposes inferred analytics threads once per conversation and tenant', async () => {
    const ws = await seedWorkspace(t.system);
    let slackConnection = '';
    let slackAuthor = { id: '', memberId: '' };
    await t.db.tenant(ws, async (tx) => {
      for (const kind of ['generic', 'slack'] as const) {
        const connection = await seedConnection(tx, kind);
        const people = [];
        for (const externalId of ['author', 'respondent']) {
          const [member] = await tx.insert(schema.members).values({}).returning();
          if (!member) throw new Error('Missing member');
          const [identity] = await tx
            .insert(schema.identities)
            .values({
              connectionId: connection,
              sourceKind: kind,
              externalId,
              memberId: member.id,
            })
            .returning();
          if (!identity) throw new Error('Missing identity');
          people.push(identity);
        }
        if (kind === 'slack') {
          slackConnection = connection;
          const author = people[0];
          if (!author) throw new Error('Missing author');
          slackAuthor = author;
        }
        await tx.insert(schema.activityEvents).values(
          people.map((identity, n) => ({
            connectionId: connection,
            identityId: identity.id,
            externalId: `event-${n}`,
            type: 'message',
            threadRef: 'thread',
            occurredAt: new Date(Date.now() - (2 - n) * 3600000),
            payload: { title: 'Thread' },
          })),
        );
      }
    });
    expect(
      (
        await runQuery(t.db, ws, {
          sql: 'select source, origin, answered from analytics.threads order by source',
        })
      ).rows,
    ).toEqual([
      { source: 'generic', origin: null, answered: null },
      { source: 'slack', origin: null, answered: null },
    ]);
    expect(
      (
        await runQuery(t.db, await seedWorkspace(t.system), {
          sql: 'select * from analytics.threads',
        })
      ).rows,
    ).toEqual([]);
    expect(await call(ws, 'list_segment_fields', {})).toMatchObject({
      activityTypes: [
        { source: 'generic', types: ['message'] },
        { source: 'slack', types: ['message'] },
      ],
    });
    await t.db.tenant(ws, (tx) =>
      tx.insert(schema.threadFacts).values({
        connectionId: slackConnection,
        threadRef: 'thread',
        rootIdentityId: slackAuthor.id,
        source: 'tightknit',
        origin: 'site',
        title: 'Source title',
        postedAt: new Date(),
        answeredAt: new Date(),
      }),
    );
    expect(
      (
        await runQuery(t.db, ws, {
          sql: "select title, origin, answered from analytics.threads where source = 'slack'",
        })
      ).rows,
    ).toEqual([{ title: 'Source title', origin: 'site', answered: true }]);
    await redactMember(t.db, ws, {
      memberId: slackAuthor.memberId,
      actor: { type: 'user', id: 'parity-user' },
      reason: 'erasure request',
    });
    // A surviving reply must not recreate the erased source-described root.
    expect(
      (
        await runQuery(t.db, ws, {
          sql: "select count(*)::int as n from analytics.activity where source = 'slack'",
        })
      ).rows,
    ).toEqual([{ n: 1 }]);
    expect(
      (await runQuery(t.db, ws, { sql: "select * from analytics.threads where source = 'slack'" }))
        .rows,
    ).toEqual([]);
  });
  it('archives definitions and applies activity selections atomically across tool and REST schemas', async () => {
    const ws = await seedWorkspace(t.system);
    const { person, events } = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      const person = await seedIdentity(tx, connectionId);
      const events = await tx
        .insert(schema.activityEvents)
        .values(
          ['one', 'two'].map((externalId) => ({
            identityId: person.id,
            connectionId,
            externalId,
            type: 'issue_opened',
            occurredAt: new Date(),
          })),
        )
        .returning();
      return { person, events };
    });
    const first = events[0]?.id,
      second = events[1]?.id;
    if (!first || !second) throw new Error('Missing fixture');
    await call(ws, 'set_custom_field', {
      member_id: person.memberId,
      field: 'plan',
      value: 'Team',
    });
    expect(await call(ws, 'archive_custom_field', { field: 'plan' })).toMatchObject({
      archived: true,
    });
    expect(await call(ws, 'list_custom_fields', {})).toEqual({ fields: [] });
    expect(await call(ws, 'list_custom_fields', { include_archived: true })).toMatchObject({
      fields: [expect.objectContaining({ key: 'plan', archivedAt: expect.any(String) })],
    });
    expect(
      await call(ws, 'archive_custom_field', { field: 'plan', archived: false }),
    ).toMatchObject({ archived: false });
    await expect(
      call(ws, 'tag_activity', { event_id: first, also: [randomUUID()], tag: 'selection' }),
    ).rejects.toThrow();
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.activityTags))).toHaveLength(0);
    expect(
      await call(ws, 'tag_activity', { event_id: first, also: [second], tag: 'selection' }),
    ).toMatchObject({
      results: [
        { eventId: first, changed: true },
        { eventId: second, changed: true },
      ],
    });
    expect(
      await call(ws, 'untag_activity', { event_id: first, also: [second], tag: 'selection' }),
    ).toMatchObject({ results: [{ changed: true }, { changed: true }] });
  });
});
