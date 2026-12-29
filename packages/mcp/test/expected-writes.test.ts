import { lockWorkspace, schema, type TenantTx } from '@ocmgr/db';
import { createSink, updateTrackedLink } from '@ocmgr/engine';
import { eq, type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type AuthHarness, authHarness } from '../../auth/test/harness.js';
import { mappingById } from '../../connectors/catalogue/src/load.js';
import { databaseUrl, seedConnection } from '../../db/test/harness.js';
import { invokeTool } from '../src/agent-privacy.js';
import type { ToolContext } from '../src/context.js';
import { TOOLS_BY_NAME } from '../src/tools/index.js';
import { CUSTOM, sweepTools } from './tool-sweep-fixture.js';
import { accessFixture, previewFlags, watchTables, writeInputs } from './write-safety.js';

type Input = Record<string, unknown>;
async function call(ctx: ToolContext, name: string, input: Input) {
  const tool = TOOLS_BY_NAME.get(name);
  if (!tool) throw new Error(name);
  return invokeTool(tool, ctx, tool.input.parse(input));
}

describe.skipIf(databaseUrl() === null)('conditional edits', () => {
  let h: AuthHarness;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `test:${Buffer.alloc(32, 7).toString('base64')}`);
    vi.stubEnv('OCMGR_LINKS', 'on');
    vi.stubEnv('OCMGR_LINK_POOL_HOSTS', 'go.example.test');
    vi.stubEnv('OCMGR_PUBLIC_URL', 'https://ocmgr.example');
    h = await authHarness();
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await h?.close();
  });

  it('replaces an inline attribution mapping using the config returned by get_connection', async () => {
    const tools = sweepTools(h.t, '');
    const ws = await h.workspace('Attribution mapping');
    const ctx = { ...tools.context(ws, false), surface: 'web' as const };
    const mapping = structuredClone(mappingById('generic-users-activities'));
    const activities = mapping.streams.activities;
    if (!activities) throw new Error('Missing activities stream');
    activities.activity_attribution = { click_token_from: 'event_id' };
    // Keep the canonical examples, without the separate token-value assertions.
    mapping.samples = mapping.samples.slice(0, 2);
    const { id } = (await call(ctx, 'create_connection', {
      kind: 'generic',
      name: 'Events',
      config: { mapping },
    })) as { id: string };
    const read = async () =>
      (await call(ctx, 'get_connection', { id })) as { config: { mapping: unknown } };
    const saved = await read();
    expect(saved.config.mapping).toMatchObject({
      streams: { activities: { activity_attribution: { click_token_from: 'event_id' } } },
    });
    await call(ctx, 'update_connection', {
      id,
      config: { mapping: 'generic-users-activities' },
      expected: { config: { mapping: saved.config.mapping } },
    });
    expect((await read()).config.mapping).toBe('generic-users-activities');
  });

  it('replaces an unedited copy of the built-in mapping against the whole config', async () => {
    const tools = sweepTools(h.t, '');
    const ws = await h.workspace('Built-in mapping copy');
    const ctx = { ...tools.context(ws, false), surface: 'web' as const };
    const mapping = structuredClone(mappingById('generic-users-activities'));
    for (const next of ['webhook-github-star', null]) {
      const { id } = (await call(ctx, 'create_connection', {
        kind: 'generic',
        name: `Events ${next}`,
        config: { mapping },
      })) as { id: string };
      const read = async () =>
        ((await call(ctx, 'get_connection', { id })) as { config: Input }).config;
      const saved = await read();
      // Its samples assert a click token value, so `expected` stays refused.
      await expect(
        call(ctx, 'update_connection', {
          id,
          config: { mapping: next },
          expected: { config: { mapping: saved.mapping } },
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(
        call(ctx, 'update_connection', {
          id,
          config: { mapping: next },
          expectedConfig: { ...saved, dedupeKey: '/stale' },
        }),
      ).rejects.toThrow();
      expect(await read()).toEqual(saved);
      await call(ctx, 'update_connection', {
        id,
        config: { mapping: next },
        expectedConfig: saved,
      });
      // Clearing the setting returns to the connector's default mapping.
      expect((await read()).mapping).toBe(next ?? 'generic-users-activities');
    }
  });

  it('checks only named fields in every writer, including preview and missing rows', async () => {
    const tools = sweepTools(h.t, '');
    const { ws, ids } = await tools.fixture('standard');
    const ctx = { ...tools.context(ws, false), surface: 'web' as const };
    const inputs = writeInputs(ids);
    const create = async (name: string, input = inputs[name]) =>
      ((await call(ctx, name, input ?? {})) as { id: string }).id;
    const link = await create('create_tracked_link');
    const set = await create('create_organisation_set');
    const report = await create('create_report');
    const s3 = await create('create_connection', {
      kind: 'piece:s3',
      name: 'test',
      config: { bucket: 'sweep-test' },
    });
    const { sink, rule } = await ctx.run(async (tx) => {
      await tx
        .update(schema.connections)
        .set({ config: { connector: 'github', org: 'sweep', _reauthPriorStatus: 'active' } })
        .where(eq(schema.connections.id, ids.connection));
      const sink = await createSink(tx, { name: 'test', mapping: 's3', connectionId: s3 });
      const slack = await seedConnection(tx, 'slack');
      await tx
        .update(schema.connections)
        .set({ config: { connector: 'slack' } })
        .where(eq(schema.connections.id, slack));
      const [rule] = await tx
        .insert(schema.routingRules)
        .values({
          name: 'channel',
          sourceKind: 'github',
          enabled: false,
          destinationKind: 'channel',
          destinationConnectionId: slack,
          destinationChannelId: 'C0123',
        })
        .returning();
      if (!rule) throw new Error('missing fixture');
      return { sink: sink.id, rule: rule.id };
    });
    const { destination } = (await call(ctx, 'create_destination', {
      type: 'claude_routine',
      topics: ['member.created'],
      config: { url: 'https://api.anthropic.com/v1/claude_code/routines/trig_TEST/fire' },
      credentials: { token: 'test-token' },
    })) as { destination: { id: string } };
    const { access, issuer, client } = await accessFixture(h);
    // Each row writes a baseline, changes a separate field where one exists,
    // then applies the guarded edit twice. The second writer has a stale read.
    const rows: [string, Input, Input, Input, Input?, ToolContext?][] = [
      [
        'update_tracked_link',
        { id: link },
        { note: 'before' },
        { note: 'after' },
        { campaign: 'other' },
      ],
      [
        'update_organisation_set',
        { id: set },
        { name: 'Before set' },
        { name: 'After set' },
        { description: 'other' },
      ],
      [
        'update_report',
        { id: report },
        { name: 'Before report' },
        { name: 'After report' },
        { tags: ['other'] },
      ],
      ['update_note', { note_id: ids.note }, { body: 'before' }, { body: 'after' }],
      [
        'update_gateway_server',
        { id: ids.gateway },
        { display_name: 'before' },
        { display_name: 'after' },
        { slug: 'other' },
      ],
      [
        'set_gateway_policy',
        { id: ids.gateway },
        { policy: { fields: ['email'] } },
        { policy: { fields: ['name'] } },
      ],
      ['update_tag', { tag: 'sweep-tag' }, { description: 'before' }, { description: 'after' }],
      [
        'update_segment',
        { segment: ids.segment },
        { description: 'before' },
        { description: 'after' },
        { name: 'Other segment' },
      ],
      [
        'update_custom_field',
        { field: 'canary_secret' },
        { description: 'before' },
        { description: 'after' },
        { name: 'Other name' },
      ],
      [
        'update_connection',
        { id: ids.connection },
        { config: { includeForks: false } },
        { config: { includeForks: true } },
        { config: { perPage: 50 } },
      ],
      [
        'set_workspace_settings',
        {},
        { reply_sla_hours: 3 },
        { reply_sla_hours: 7 },
        { team_domains: ['other.test'] },
      ],
      [
        'update_routing_rule',
        { rule },
        { name: 'before' },
        { name: 'after' },
        { event_types: ['issue_opened'] },
      ],
      [
        'update_destination',
        { id: destination.id },
        { topics: ['member.created'] },
        { topics: ['member.updated'] },
        { config: { instructions: 'other' } },
      ],
      ['update_sink', { sink }, { name: 'before' }, { name: 'after' }, { enabled: false }],
      [
        'set_attention_preferences',
        { target: 'personal', connection: s3, enabled: false, events: [] },
        { destination: 'before' },
        { destination: 'after' },
        { summary: true, destination: 'before' },
      ],
      [
        'set_custom_field',
        { member_id: ids.member, field: 'guarded' },
        { value: null },
        { value: 'after' },
      ],
      [
        'set_organisation_custom_field',
        { organisation: ids.organisation, field: 'guarded_org' },
        { value: null },
        { value: 'after' },
      ],
      [
        'update_trusted_issuer',
        { id: issuer.id },
        { enabled: true },
        { enabled: false },
        { acceptedAudiences: ['urn:changed'] },
        access,
      ],
      [
        'update_enterprise_client',
        { id: client.id },
        { name: 'before' },
        { name: 'after' },
        { enabled: false },
        access,
      ],
    ];
    // Whitespace normalizes away for comparison but would identify a copied request.
    const sentinel = '   sweep-tag   ';
    await call(ctx, 'update_tag', {
      tag: 'sweep-tag',
      description: 'fresh',
      expected: { name: sentinel },
    });
    await ctx.run(async (tx) => {
      expect(JSON.stringify(await tx.select().from(schema.auditEvents))).not.toContain(sentinel);
      expect(JSON.stringify(await tx.select().from(schema.toolIdempotency))).not.toContain(
        sentinel,
      );
    });
    // Simulate a legacy row with nested secrets. Equal and unequal guesses
    // must be indistinguishable, even if preparation checks expectedConfig.
    const legacy = await ctx.run(async (tx) => {
      const id = await seedConnection(tx, 'github');
      await tx
        .update(schema.connections)
        .set({
          config: {
            connector: 'github',
            org: 'sweep',
            token: 'test-token',
            nested: { clientSecret: 'test-token', api_key: 'test-token' },
          },
        })
        .where(eq(schema.connections.id, id));
      return id;
    });
    for (const token of ['test-token', 'wrong'])
      for (const guards of [
        { expected: { config: { token } } },
        { expected: { config: { nested: { clientSecret: token } } } },
        { expected: { config: { nested: { api_key: token } } } },
        { expected: { config: { nested: { api_key: token } } }, expectedConfig: {} },
      ])
        await expect(
          call(ctx, 'update_connection', {
            id: legacy,
            status: 'paused',
            ...guards,
          }),
        ).rejects.toMatchObject({
          code: 'FORBIDDEN',
          message: 'Cannot compare sensitive configuration.',
        });
    const changes = await watchTables(h.t);
    for (const [name, ref, before, after, other, context = ctx] of rows) {
      const edit = (patch: Input) => call(context, name, { ...ref, ...patch });
      if (name === 'update_connection')
        await edit({ ...before, expected: { config: { org: 'sweep' } } });
      else if (name === 'set_attention_preferences')
        await edit({ ...before, expected: { destination: null } });
      else if (!('value' in before)) await edit(before);
      if (other) await edit(other);
      await edit({ ...after, expected: before });
      await changes();
      const stale = { ...ref, ...before, expected: before };
      const conflict = {
        code: 'CONFLICT',
        message: expect.stringContaining(Object.keys(before)[0] ?? ''),
      };
      await expect(edit(stale), name).rejects.toMatchObject(conflict);
      // Native tool previews, or the same tenant rollback as the CLI.
      if (previewFlags(name).includes('dry_run'))
        await expect(edit({ ...stale, dry_run: true }), name).rejects.toMatchObject(conflict);
      else if (name === 'update_tracked_link' && ctx.links)
        await expect(
          updateTrackedLink(
            ctx.links.db,
            ws,
            { id: link, note: 'preview', expected: before },
            ctx.actor,
            ctx.links.runtime,
            { dryRun: true },
          ),
        ).rejects.toMatchObject(conflict);
      else {
        await expect(
          context.run(async (tx) => {
            const preview: ToolContext = { ...context, run: (fn) => fn(tx) };
            await call(preview, name, stale);
            throw new Error('unexpected preview success');
          }),
          name,
        ).rejects.toMatchObject(conflict);
      }
      expect(await changes(), name).toEqual([]);
      await edit(before);
    }
  });

  it('refuses an invisible custom field before comparing either guess', async () => {
    const tools = sweepTools(h.t, '');
    const { ws, ids } = await tools.fixture('standard');
    const ctx = tools.context(ws, true);
    const watch = await watchTables(h.t);
    for (const value of [CUSTOM, 'wrong']) {
      await expect(
        call(ctx, 'set_custom_field', {
          member_id: ids.member,
          field: 'canary_secret',
          value: 'replacement',
          expected: { value },
        }),
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Cannot compare this custom field on an agent channel.',
      });
    }
    expect(await watch()).toEqual([]);
  });

  it('compares empty descriptions with missing ones on tags and field definitions', async () => {
    const tools = sweepTools(h.t, '');
    const { ws } = await tools.fixture('standard');
    const ctx = tools.context(ws, false);
    for (const [tool, ref] of [
      ['update_tag', { tag: 'sweep-tag' }],
      ['update_custom_field', { field: 'canary_secret' }],
    ] as const) {
      await call(ctx, tool, { ...ref, description: 'filled', expected: { description: '' } });
      await call(ctx, tool, { ...ref, description: '', expected: { description: 'filled' } });
      await call(ctx, tool, { ...ref, description: 'again', expected: { description: null } });
      await expect(
        call(ctx, tool, { ...ref, description: 'bad', expected: { description: '' } }),
      ).rejects.toMatchObject({ code: 'CONFLICT' });
    }
  });

  it('accepts a public read of a legacy segment until the definition changes', async () => {
    const tools = sweepTools(h.t, '');
    const { ws, ids } = await tools.fixture('standard');
    const ctx = tools.context(ws, false);
    const segment = ids.segment;
    await ctx.run((tx) =>
      tx
        .update(schema.segments)
        .set({ definition: { activeSince: '2025-03-04', tags: ['sweep-tag'] } })
        .where(eq(schema.segments.id, segment)),
    );
    const { definition } = (await call(ctx, 'segment_status', { segment })) as {
      definition: Input;
    };
    const [tag] = await ctx.run((tx) =>
      tx.select({ id: schema.tags.id }).from(schema.tags).where(eq(schema.tags.name, 'sweep-tag')),
    );
    if (!tag) throw new Error('missing tag');
    expect(definition).toEqual({
      seen_since: expect.stringMatching(/^2025-03-04T/),
      tags: [tag.id],
    });
    const expected = { definition };
    await call(ctx, 'update_segment', { segment, expected, definition: { tags: ['sweep-tag'] } });
    await expect(
      call(ctx, 'update_segment', { segment, expected, description: 'stale' }),
    ).rejects.toMatchObject({ code: 'CONFLICT', message: 'Changed fields: definition.' });
  });

  it('compares filter names and ids interchangeably and refuses vanished references without details', async () => {
    const tools = sweepTools(h.t, '');
    const { ws, ids } = await tools.fixture('standard');
    const ctx = { ...tools.context(ws, false), surface: 'web' as const };
    const tag = 'sweep-tag';
    const { tags } = (await call(ctx, 'list_tags', { query: tag })) as { tags: { id: string }[] };
    const tagId = tags[0]?.id;
    if (!tagId) throw new Error('missing tag');
    const create = async (name: string, input: Input) =>
      ((await call(ctx, name, input)) as { id: string }).id;
    await create('create_tag', { name: 'Different tag' });
    await create('create_segment', { name: 'Different segment' });
    const organisation = (value: string) => ({
      field: 'organisation.tags',
      op: 'any_of',
      value: [value],
    });
    const contact = (value: string) => ({ field: 'contact.tags', op: 'any_of', value: [value] });
    const set = await create('create_organisation_set', {
      name: 'Accounts',
      filter: organisation(tag),
    });
    await ctx.run((tx) =>
      tx
        .update(schema.organisationSets)
        .set({ filter: organisation(tag) })
        .where(eq(schema.organisationSets.id, set)),
    );
    await call(ctx, 'update_organisation_set', {
      id: set,
      description: 'Legacy',
      expected: { filter: organisation(tagId) },
    });
    const s3 = await create('create_connection', {
      kind: 'piece:s3',
      name: 'Audience',
      config: { bucket: 'sweep-test' },
    });
    const sink = await create('create_sink', {
      name: 'Audience',
      mapping: 's3',
      connection_id: s3,
    });
    const slack = await ctx.run((tx) => seedConnection(tx, 'slack'));
    const rule = await create('create_routing_rule', {
      name: 'Alerts',
      source: 'github',
      enabled: false,
      destination_connection_id: slack,
      destination_channel_id: 'C0123',
    });
    const movement = await create('create_routing_rule', {
      name: 'Movements',
      event_types: ['segment.entered'],
      filter: { segment: ids.segment },
      enabled: false,
      destination_connection_id: slack,
      destination_channel_id: 'C0123',
    });
    const cases: [string, Input, string, (ref: string) => Input, string?, string?][] = [
      ['update_segment', { segment: ids.segment }, 'definition', (ref) => ({ tags: [ref] })],
      ['update_segment', { segment: ids.segment }, 'filter', contact],
      ['update_organisation_set', { id: set }, 'filter', organisation],
      [
        'update_routing_rule',
        { rule },
        'filter',
        (ref) => ({
          tags: [ref],
          activity_tags: [ref],
          organisation_tags: [ref],
        }),
      ],
      ['update_sink', { sink }, 'filter', (ref) => ({ filter: contact(ref) })],
      [
        'update_routing_rule',
        { rule: movement },
        'filter',
        (segment) => ({ segment }),
        'Sweep segment',
        ids.segment,
      ],
    ];
    for (const [tool, target, key, value, label = tag, id = tagId] of cases) {
      const save = (ref: string, guard?: string) =>
        call(ctx, tool, {
          ...target,
          [key]: value(ref),
          ...(guard ? { expected: { [key]: value(guard) } } : {}),
        });
      await save(label);
      await save(id, id);
      await save(label, label);
      // A different live reference and a vanished name give the same answer.
      const other = id === tagId ? 'Different tag' : 'Different segment';
      for (const stale of [other, 'no-longer-present'])
        await expect(save(id, stale), tool).rejects.toMatchObject({
          code: 'CONFLICT',
          message: `Changed fields: ${key}.`,
        });
    }
  });

  it('admits exactly one writer per lock and first save, and stores the winner', async () => {
    const tools = sweepTools(h.t, '');
    const { ws, ids } = await tools.fixture('standard');
    const ctx = { ...tools.context(ws, false), surface: 'web' as const };
    const { access, client } = await accessFixture(h);
    // Workspace creation normally seeds settings. Simulate a legacy workspace
    // without that row, as in the engine's agent privacy fixture.
    const fresh = tools.context(await h.workspace('First settings'), false);
    await h.t.superuser.query('delete from workspace_settings where workspace_id = $1', [
      fresh.workspaceId,
    ]);
    const { id: s3 } = (await call(ctx, 'create_connection', {
      kind: 'piece:s3',
      name: 'race',
      config: { bucket: 'sweep-test' },
    })) as { id: string };
    const sink = await ctx.run(async (tx) => {
      await tx
        .update(schema.connections)
        .set({ config: { connector: 'github', org: 'sweep' } })
        .where(eq(schema.connections.id, ids.connection));
      await tx.insert(schema.customFields).values({ key: 'first_value', name: 'First value' });
      return createSink(tx, { name: 'Initial', mapping: 's3', connectionId: s3 });
    });
    const { destination } = (await call(ctx, 'create_destination', {
      type: 'claude_routine',
      topics: ['member.created'],
      config: {
        url: 'https://api.anthropic.com/v1/claude_code/routines/trig_TEST/fire',
        instructions: 'Initial',
      },
      credentials: { token: 'test-token' },
    })) as { destination: { id: string } };
    await call(ctx, 'update_tag', { tag: 'sweep-tag', description: 'Initial' });
    expect(await fresh.run((tx) => tx.select().from(schema.workspaceSettings))).toEqual([]);
    expect(await ctx.run((tx) => tx.select().from(schema.attentionPreferences))).toEqual([]);
    const graph = (tx: TenantTx) => lockWorkspace(tx, 'exclusive');
    type Race = {
      tool: string;
      context?: ToolContext;
      lock: ((tx: TenantTx) => Promise<unknown>) | 'auth';
      input: Input;
      patch: (value: string) => Input;
      read: () => Promise<unknown>;
    };
    const read = (query: SQL) => ctx.run(async (tx) => (await tx.execute(query)).rows[0]?.value);
    const cases: Race[] = [
      {
        tool: 'update_tag',
        lock: graph,
        input: { tag: 'sweep-tag', expected: { description: 'Initial' } },
        patch: (description) => ({ description }),
        read: () => read(sql`select description as value from tags where name='sweep-tag'`),
      },
      {
        tool: 'update_gateway_server',
        lock: (tx) =>
          tx
            .select()
            .from(schema.gatewayServers)
            .where(eq(schema.gatewayServers.id, ids.gateway))
            .for('update'),
        input: { id: ids.gateway, expected: { display_name: 'Sweep vendor' } },
        patch: (display_name) => ({ display_name }),
        read: () =>
          read(sql`select display_name as value from gateway_servers where id=${ids.gateway}`),
      },
      {
        // The graph lock precedes the connection row lock. Block both there
        // after each has prepared its own snapshot.
        tool: 'update_connection',
        lock: graph,
        input: { id: ids.connection, expected: { config: { org: 'sweep', perPage: null } } },
        patch: (value) => ({ config: { perPage: Number(value) } }),
        read: () =>
          read(sql`select config->>'perPage' as value from connections where id=${ids.connection}`),
      },
      {
        tool: 'update_sink',
        lock: (tx) =>
          tx.select().from(schema.sinks).where(eq(schema.sinks.id, sink.id)).for('update'),
        input: { sink: sink.id, expected: { name: 'Initial' } },
        patch: (name) => ({ name }),
        read: () => read(sql`select name as value from sinks where id=${sink.id}`),
      },
      {
        tool: 'update_destination',
        lock: (tx) =>
          tx
            .select()
            .from(schema.routineDestinations)
            .where(eq(schema.routineDestinations.id, destination.id))
            .for('update'),
        input: {
          id: destination.id,
          expected: {
            config: {
              url: 'https://api.anthropic.com/v1/claude_code/routines/trig_TEST/fire',
              instructions: 'Initial',
            },
          },
        },
        patch: (instructions) => ({ config: { instructions } }),
        read: () =>
          read(
            sql`select instructions as value from routine_destinations where id=${destination.id}`,
          ),
      },
      {
        tool: 'set_attention_preferences',
        lock: graph,
        input: {
          target: 'personal',
          connection: s3,
          enabled: false,
          events: [],
          expected: { destination: null },
        },
        patch: (destination) => ({ destination }),
        read: () => read(sql`select settings->>'destination' as value from attention_preferences`),
      },
      {
        tool: 'set_custom_field',
        lock: graph,
        input: { field: 'first_value', member_id: ids.member, expected: { value: null } },
        patch: (value) => ({ value }),
        read: () =>
          read(
            sql`select v.value from member_custom_values v join custom_fields f on f.id=v.field_id where f.key='first_value' and v.member_id=${ids.member}`,
          ),
      },
      {
        tool: 'set_organisation_custom_field',
        lock: graph,
        input: { field: 'first_org', organisation: ids.organisation, expected: { value: null } },
        patch: (value) => ({ value }),
        read: () =>
          read(
            sql`select v.value from organisation_custom_values v join custom_fields f on f.id=v.field_id where f.key='first_org' and v.organisation_id=${ids.organisation}`,
          ),
      },
      {
        tool: 'set_workspace_settings',
        context: fresh,
        lock: graph,
        input: { expected: { team_domains: [] } },
        patch: (value) => ({ team_domains: [`${value}.test`] }),
        read: async () =>
          (
            await fresh.run((tx) => tx.select().from(schema.workspaceSettings))
          )[0]?.teamDomains[0]?.split('.')[0],
      },
      {
        tool: 'update_enterprise_client',
        context: access,
        lock: 'auth',
        input: { id: client.id, expected: { name: client.name } },
        patch: (name) => ({ name }),
        read: async () =>
          (
            (await call(access, 'list_enterprise_clients', { id: client.id })) as {
              clients: { name: string }[];
            }
          ).clients[0]?.name,
      },
    ];
    for (const { tool, context = ctx, lock, input, patch, read } of cases) {
      const values = tool === 'update_connection' ? ['50', '60'] : ['first', 'second'];
      let writers: Promise<PromiseSettledResult<unknown>[]> | undefined;
      const overlap = async (pid: number) => {
        writers = Promise.allSettled(
          values.map((value) => call(context, tool, { ...input, ...patch(value) })),
        );
        // On a row lock Postgres can queue writer two behind writer one,
        // which is itself waiting for the holder's transaction ID.
        await vi.waitFor(
          async () => {
            const { rows } = await h.t.superuser.query<{ waiting: number }>(
              `
            with recursive waiting(pid) as (
              select $1::integer
              union
              select a.pid from pg_stat_activity a join waiting w on w.pid=any(pg_blocking_pids(a.pid))
            ) select count(*)::int as waiting from waiting where pid<>$1`,
              [pid],
            );
            expect(rows[0]?.waiting, tool).toBe(2);
          },
          { timeout: 10000 },
        );
      };
      if (lock === 'auth')
        await h.auth.db.transaction(async (tx) => {
          const { rows } = await tx.execute<{ pid: number }>(
            sql`select pg_backend_pid() pid from auth_organization where id=${access.workspaceId}::uuid for update`,
          );
          const holder = rows[0];
          if (!holder) throw new Error('No auth organisation');
          await overlap(holder.pid);
        });
      else
        await context.run(async (tx) => {
          await lock(tx);
          const [holder] = (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() pid`))
            .rows;
          if (!holder) throw new Error('No lock holder');
          await overlap(holder.pid);
        });
      if (!writers) throw new Error(tool);
      const results = await writers;
      expect(
        results.filter((r) => r.status === 'rejected'),
        tool,
      ).toMatchObject([{ reason: { code: 'CONFLICT' } }]);
      const winner = results.findIndex((r) => r.status === 'fulfilled');
      expect(winner, tool).toBeGreaterThanOrEqual(0);
      expect(await read(), tool).toBe(values[winner]);
    }
  });
});
