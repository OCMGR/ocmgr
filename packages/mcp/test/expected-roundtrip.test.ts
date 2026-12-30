import { ssoAccess } from '@ocmgr/auth';
import { isExpectedFields } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { type AuthHarness, authHarness } from '../../auth/test/harness.js';
import { databaseUrl, seedConnection } from '../../db/test/harness.js';
import { invokeTool } from '../src/agent-privacy.js';
import type { ToolContext } from '../src/context.js';
import { toolList } from '../src/tool-list.js';
import { type TOOL_DEFINITIONS, TOOLS, TOOLS_BY_NAME } from '../src/tools/index.js';
import { type Ids, sweepTools } from './tool-sweep-fixture.js';
import { accessFixture } from './write-safety.js';

// Explicit columns so that adding an input requires choosing its read projection.
// Each guard below sends the entire row in one real edit, including nulls.
const columns = {
  update_tracked_link: [
    'slug',
    'note',
    'channel',
    'source',
    'campaign',
    'content',
    'utm_policy',
    'pass_click_token',
    'event_id',
  ],
  update_organisation_set: ['name', 'description', 'filter'],
  update_report: ['name', 'description', 'sql', 'params', 'chart', 'tags', 'starred', 'pinned'],
  update_note: ['body'],
  update_gateway_server: [
    'slug',
    'display_name',
    'url',
    'connection_id',
    'mapping',
    'auth_mode',
    'policy',
  ],
  set_gateway_policy: ['policy'],
  update_tag: ['name', 'description'],
  update_segment: ['name', 'description', 'definition', 'filter', 'statuses', 'pinned'],
  update_custom_field: ['name', 'description', 'agent_visible'],
  update_connection: ['status', 'config'],
  set_workspace_settings: [
    'requireTwoFactor',
    'ssoDefaultRole',
    'agent_privacy',
    'judgment',
    'judgmentEnabled',
    'enrichmentCaps',
    'enrichment_caps',
    'teamDomains',
    'team_domains',
    'replySlaHours',
    'reply_sla_hours',
    'eventsIncludePersonalData',
    'events_include_personal_data',
  ],
  update_routing_rule: [
    'name',
    'event_types',
    'filter',
    'destination_connection_id',
    'destination_channel_id',
    'destination_channel_name',
    'destination_user_id',
    'destination_user_name',
    'template',
    'enabled',
  ],
  update_destination: ['topics', 'filters', 'config'],
  update_sink: ['name', 'topics', 'filter', 'fields', 'config', 'enabled'],
  set_attention_preferences: [
    'connection',
    'destination',
    'events',
    'daily',
    'first_failure',
    'summary',
    'time',
    'timezone',
    'enabled',
  ],
  set_custom_field: ['value'],
  set_organisation_custom_field: ['value'],
  update_trusted_issuer: ['acceptedAudiences', 'allowedGrants', 'enabled'],
  update_enterprise_client: ['name', 'allowedGrants', 'enabled', 'jwksUri'],
} as const;
type Edit = keyof typeof columns;
type Tool = keyof typeof TOOL_DEFINITIONS;
type Row = Record<string, unknown>;

it('covers every conditional tool and every key in its full input schema', () => {
  const names = TOOLS.filter(
    (t) => t.input instanceof z.ZodObject && isExpectedFields(t.input.shape.expected),
  ).map((t) => t.name);
  expect(Object.keys(columns).sort()).toEqual(names.sort());
  const full = toolList(undefined, 'full').tools;
  for (const [name, keys] of Object.entries(columns)) {
    const schema = full.find((tool) => tool.name === name)?.inputSchema.properties?.expected as {
      properties: Row;
    };
    expect([...keys].sort(), name).toEqual(Object.keys(schema.properties).sort());
  }
});

async function call<N extends Tool>(ctx: ToolContext, name: N, input: Row = {}) {
  const tool = TOOLS_BY_NAME.get(name);
  if (!tool) throw new Error(name);
  const result = await invokeTool(tool, ctx, tool.input.parse(input));
  // Simulate the wire, including omission of undefined fields.
  return JSON.parse(JSON.stringify(result)) as z.output<(typeof TOOL_DEFINITIONS)[N]['output']>;
}

describe.skipIf(databaseUrl() === null)('conditional edits from public reads', () => {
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

  describe.each([false, true])('populated = %s', (populated) => {
    let ctx: ToolContext;
    let ids: Ids;
    let slack: string;
    const checked = new Set<string>();
    const present = new Set<string>();
    beforeAll(async () => {
      const tools = sweepTools(h.t, '');
      const fixture = await tools.fixture('standard');
      ids = fixture.ids;
      ctx = {
        ...tools.context(fixture.ws, false),
        surface: 'web',
      };
      slack = await ctx.run((tx) => seedConnection(tx, 'slack'));
    });
    const run = <N extends Tool>(name: N, input?: Row) => call(ctx, name, input);
    async function edit(name: Edit, patch: Row, read: Row, context = ctx) {
      const expected = Object.fromEntries(columns[name].map((key) => [key, read[key] ?? null]));
      await call(context, name, { ...patch, expected });
      for (const [key, value] of Object.entries(expected)) {
        checked.add(`${name}.${key}`);
        if (value != null) present.add(`${name}.${key}`);
      }
    }
    afterAll(() => {
      const all = Object.entries(columns).flatMap(([name, keys]) =>
        keys.map((key) => `${name}.${key}`),
      );
      expect([...checked].sort()).toEqual(all.sort());
      // Complementary rows exercise both arms of unions (e.g. channel and DM).
      if (populated) expect([...present].sort()).toEqual(all);
    });

    it('tracked link', async () => {
      const extra: Row = {};
      if (populated) {
        const [event] = await ctx.run((tx) =>
          tx
            .insert(schema.communityEvents)
            .values({
              connectionId: ids.connection,
              externalId: 'berlin',
              threadRef: 'luma:event:berlin',
              title: 'Berlin meetup',
              startsAt: new Date(),
              venue: 'in_person',
              url: 'https://lu.ma/berlin',
              status: 'scheduled',
            })
            .returning({ id: schema.communityEvents.id }),
        );
        if (!event) throw new Error('missing event');
        Object.assign(extra, {
          host: 'go.example.test',
          slug: 'berlin-trip',
          note: 'Meetup',
          source: 'newsletter',
          campaign: 'summer',
          content: 'header',
          utm_policy: 'override',
          pass_click_token: true,
          event_id: event.id,
        });
      }
      const { id } = await run('create_tracked_link', {
        target_url: 'https://example.com',
        channel: 'email',
        ...extra,
      });
      const link = await run('get_tracked_link', { id });
      await edit(
        'update_tracked_link',
        { id, note: 'Edited' },
        {
          ...link,
          utm_policy: link.utmPolicy,
          pass_click_token: link.passClickToken,
          event_id: link.communityEventId,
        },
      );
    });

    it('organisation set', async () => {
      const { id } = await run('create_organisation_set', {
        name: 'Accounts',
        filter: { field: 'organisation.corporate', op: 'is', value: true },
        ...(populated ? { description: 'Customers' } : {}),
      });
      const { set } = await run('get_organisation_set', { id });
      await edit('update_organisation_set', { id, name: 'Edited accounts' }, set);
    });

    it('report including personal star and chart', async () => {
      const { id } = await run('create_report', {
        name: 'Counts',
        sql: 'select 1 as n',
        ...(populated
          ? {
              description: 'By source',
              sql: 'select $1::text as source, 3 as n',
              params: { 1: 'github' },
              tags: ['source', 'activity'],
              pinned: true,
              chart: {
                data: { name: 'rows' },
                mark: 'bar',
                encoding: {
                  x: { field: 'source', type: 'nominal' },
                  y: { field: 'n', type: 'quantitative' },
                },
              },
            }
          : {}),
      });
      if (populated) await run('update_report', { id, starred: true });
      await edit('update_report', { id, name: 'Edited report' }, await run('get_report', { id }));
    });

    it('member note', async () => {
      const { notes } = await run('list_notes', { targetType: 'member', targetId: ids.member });
      const note = notes.find((n) => n.id === ids.note);
      if (!note) throw new Error('missing note');
      await edit('update_note', { note_id: ids.note, body: 'Edited' }, note);
    });

    it('MCP gateway and editable policy', async () => {
      const { id } = await run('create_gateway_server', {
        slug: 'external',
        display_name: 'External',
        url: 'https://vendor.example/mcp',
        ...(populated
          ? {
              auth_mode: 'oauth2',
              policy: {
                fields: ['email'],
                tools: ['send'],
                embed: true,
                act_only: true,
                max_members_per_call: 17,
                require_plan_over: 3,
              },
            }
          : {}),
      });
      await edit(
        'update_gateway_server',
        { id, display_name: 'Edited' },
        await run('get_gateway_server', { id }),
      );
      await edit(
        'set_gateway_policy',
        { id, policy: { fields: ['name'] } },
        await run('get_gateway_server', { id }),
      );
    });

    if (populated)
      it('piece binding and a protected policy with rules', async () => {
        const connection_id = await ctx.run(async (tx) => {
          const id = await seedConnection(tx, 'generic');
          await tx
            .update(schema.connections)
            .set({ config: { connector: 'piece:hubspot', enabled: true } })
            .where(eq(schema.connections.id, id));
          return id;
        });
        const { id } = await run('create_gateway_server', {
          kind: 'piece',
          mapping: 'hubspot-contacts',
          connection_id,
          slug: 'crm',
          display_name: 'CRM',
        });
        // Only owner review may install a v2 policy. A display edit can still guard it.
        await ctx.run((tx) =>
          tx
            .update(schema.gatewayServers)
            .set({
              policy: {
                version: 2,
                generation: 3,
                tools: ['send'],
                rules: [
                  {
                    tool: 'send',
                    fingerprint: 'a'.repeat(64),
                    inputs: { '/to': ['email', 'name'] },
                  },
                ],
              },
            })
            .where(eq(schema.gatewayServers.id, id)),
        );
        const view = await run('get_gateway_server', { id });
        expect(view.policy.rules).toHaveLength(1);
        await edit('update_gateway_server', { id, display_name: 'Edited CRM' }, view);
      });

    it('tag', async () => {
      const { id } = await run('create_tag', {
        name: 'Roundtrip',
        ...(populated ? { description: 'Read me' } : {}),
      });
      const { tags } = await run('list_tags', { query: 'Roundtrip' });
      const tag = tags.find((t) => t.id === id);
      if (!tag) throw new Error('missing tag');
      await edit('update_tag', { tag: id, description: 'Edited' }, tag);
    });

    it('segment definition, shorthand filter and statuses', async () => {
      const segment = ids.segment;
      if (populated)
        await run('update_segment', {
          segment,
          description: 'Members',
          pinned: true,
          definition: { filter: { field: 'contact.tags', op: 'any_of', value: ['sweep-tag'] } },
          statuses: [{ key: 'new', label: 'New', tone: 'accent' }],
        });
      const view = await run('segment_status', { segment });
      await edit(
        'update_segment',
        { segment, description: 'Edited' },
        { ...view, filter: view.definition.filter },
      );
    });

    it('custom field definition', async () => {
      const field = 'canary_secret';
      if (populated)
        await run('update_custom_field', {
          field,
          name: 'Canary',
          description: 'Visible',
          agent_visible: true,
        });
      const { fields } = await run('list_custom_fields');
      const saved = fields.find((f) => f.key === field);
      if (!saved) throw new Error('missing definition');
      await edit(
        'update_custom_field',
        { field, name: 'Edited field' },
        { ...saved, agent_visible: saved.agentVisible },
      );
    });

    it('custom field values on a member and organisation', async () => {
      const member = { member_id: ids.member, field: 'roundtrip_member' };
      const org = { organisation: ids.organisation, field: 'roundtrip_org' };
      if (populated) {
        await run('set_custom_field', { ...member, value: 'Member' });
        await run('set_organisation_custom_field', { ...org, value: 'Organisation' });
      }
      const person = await run('get_member', { id: ids.member, fields: ['custom'] });
      const company = await run('get_organisation', { id: ids.organisation });
      const value = person.customFields?.find((f) => f.key === member.field)?.value ?? null;
      const orgValue = company.customFields.find((f) => f.key === org.field)?.value ?? null;
      expect(value).toBe(populated ? 'Member' : null);
      expect(orgValue).toBe(populated ? 'Organisation' : null);
      await edit('set_custom_field', { ...member, value: 'Edited' }, { value });
      await edit('set_organisation_custom_field', { ...org, value: 'Edited' }, { value: orgValue });
    });

    it.each([
      ['github', { org: 'sweep' }, { repos: ['sweep/repo'], perPage: 25, includeForks: true }],
      [
        'piece:typeform',
        {},
        { form_mode: 'single', form_id: 'Abcd1234', email_field_ref: 'email' },
      ],
      [
        'circle',
        { communityId: '123', monthlyRequestBudget: 500 },
        {
          posts: false,
          pageSize: 20,
          headlessMemberId: '5',
          attendanceEvents: [{ eventId: '7', spaceId: '9' }],
        },
      ],
      ['amplitude', {}, { region: 'eu' }],
    ] as const)('connection %s', async (kind, base, extra) => {
      const { id } = await run('create_connection', {
        name: `Roundtrip ${kind}`,
        kind,
        config: { ...base, ...(populated ? extra : {}) },
      });
      if (populated) await run('update_connection', { id, status: 'paused' });
      const view = await run('get_connection', { id });
      expect(view.config).toMatchObject({ ...base, ...(populated ? extra : {}) });
      await edit('update_connection', { id, status: populated ? 'active' : 'paused' }, view);
    });

    it('workspace settings including both spellings', async () => {
      // The sweep fixture opts in to personal data. Use a fresh workspace for defaults.
      const ws = await h.workspace('Roundtrip settings');
      const owner = {
        ...sweepTools(h.t, '').context(ws, false),
        surface: 'web' as const,
        ssoAccess: ssoAccess(h.auth, { workspaceId: ws, operator: true }),
      };
      if (populated) {
        // A positive cap needs a provider with stored credentials.
        await owner.run(async (tx) => {
          for (const provider of ['pdl', 'apollo', 'mcp']) {
            const id = await seedConnection(tx, 'enrichment');
            await tx
              .update(schema.connections)
              .set({
                config: { connector: 'enrichment', provider },
                credentialsEnc: Buffer.from('stored'),
              })
              .where(eq(schema.connections.id, id));
          }
        });
        await call(owner, 'set_workspace_settings', {
          requireTwoFactor: true,
          ssoDefaultRole: 'viewer',
          judgment: { enabled: false },
          team_domains: ['company.test'],
          reply_sla_hours: 5,
          enrichment_caps: { apollo: 7, mcp: 8, pdl: 9 },
          events_include_personal_data: true,
        });
      }
      const view = await call(owner, 'get_workspace_settings');
      expect(view.agent_privacy).toBe('standard');
      await edit(
        'set_workspace_settings',
        { reply_sla_hours: 13 },
        {
          ...view,
          judgment: { enabled: view.judgmentEnabled },
          team_domains: view.teamDomains,
          reply_sla_hours: view.replySlaHours,
          enrichment_caps: view.enrichmentCaps,
          events_include_personal_data: view.eventsIncludePersonalData,
        },
        owner,
      );
    });

    it('routing rule including both destination kinds', async () => {
      const channel = await run('create_routing_rule', {
        name: 'Channel',
        source: 'github',
        destination_connection_id: slack,
        destination_channel_id: 'C0123',
        enabled: false,
        ...(populated
          ? {
              filter: { tags: ['sweep-tag'], not_team: false },
              destination_channel_name: 'support',
              template: 'Incoming',
              event_types: ['issue_opened'],
            }
          : {}),
      });
      // The sweep's existing DM supplies a named user without contacting Slack.
      for (const rule of [channel.id, 'Private delivery']) {
        const view = await run('get_routing_rule', { rule });
        const d = view.destination;
        await edit(
          'update_routing_rule',
          { rule, name: `Edited ${view.name}` },
          {
            ...view,
            event_types: view.eventTypes,
            destination_connection_id: d.connectionId,
            destination_channel_id: d.channelId,
            destination_channel_name: d.channelName,
            destination_user_id: d.userId,
            destination_user_name: d.userName,
          },
        );
      }
    });

    it('local destination', async () => {
      const {
        destination: { id },
      } = await run('create_destination', {
        type: 'claude_routine',
        topics: ['member.created'],
        config: {
          url: 'https://api.anthropic.com/v1/claude_code/routines/trig_TEST/fire',
          ...(populated ? { instructions: 'Read this' } : {}),
        },
        ...(populated ? { filters: { 'member.created': { source: 'github' } } } : {}),
        credentials: { token: 'test-token' },
      });
      await edit(
        'update_destination',
        { id, topics: ['member.created', 'member.updated'] },
        await run('get_destination', { id }),
      );
    });

    it('sink including fields and warehouse config', async () => {
      const { id } = await run('create_connection', {
        kind: 'piece:s3',
        name: 'Export',
        config: { bucket: 'sweep-test' },
      });
      const { id: sink } = await run('create_sink', {
        mapping: 's3',
        connection_id: id,
        name: 'Export',
        ...(populated
          ? {
              topics: ['member.created', 'member.merged'],
              fields: ['member_id', 'name'],
              config: { mark_merges: true },
              filter: { segment_id: ids.segment },
            }
          : {}),
      });
      // Stand in for successful external verification, without contacting S3.
      if (populated)
        await ctx.run((tx) =>
          tx
            .update(schema.sinks)
            .set({ verifiedAt: new Date(), enabled: true })
            .where(eq(schema.sinks.id, sink)),
        );
      const view = await run('get_sink', { sink });
      if (populated)
        expect(view).toMatchObject({
          fields: ['member_id', 'name'],
          config: { mark_merges: true },
          enabled: true,
        });
      await edit('update_sink', { sink, name: 'Edited export' }, view);
    });

    it('notification preferences including a first save', async () => {
      const input = {
        target: 'workspace',
        connection: slack,
        destination: 'C0123',
        events: ['comment'],
        enabled: true,
      };
      if (populated)
        await run('set_attention_preferences', {
          ...input,
          first_failure: true,
          summary: true,
          time: '13:24',
          timezone: 'Europe/Paris',
        });
      const { settings } = await run('get_attention_preferences', { target: input.target });
      await edit('set_attention_preferences', { ...input, destination: 'C999' }, settings ?? {});
      // Daily is personal only. Disabled settings need no external identity lookup.
      const personal = { ...input, target: 'personal', enabled: false, events: [] };
      await run('set_attention_preferences', {
        ...personal,
        ...(populated ? { daily: ['assign'], summary: true } : {}),
      });
      const saved = await run('get_attention_preferences', { target: personal.target });
      if (!saved.settings) throw new Error('missing preferences');
      await edit('set_attention_preferences', { ...personal, destination: 'U999' }, saved.settings);
    });

    it('trusted issuer and gateway client', async () => {
      const { access } = await accessFixture(h);
      const grants = populated ? ['jwt_bearer', 'token_exchange'] : ['jwt_bearer'];
      const { issuer } = await call(access, 'add_trusted_issuer', {
        issuer: 'https://roundtrip.example.com',
        allowedGrants: grants,
        ...(populated ? { acceptedAudiences: ['urn:first', 'urn:second'], enabled: true } : {}),
      });
      const { issuers } = await call(access, 'list_trusted_issuers');
      const saved = issuers.find((i) => i.id === issuer.id);
      if (!saved) throw new Error('missing issuer');
      await edit('update_trusted_issuer', { id: saved.id, enabled: !saved.enabled }, saved, access);
      const { client } = await call(access, 'add_enterprise_client', {
        name: 'Roundtrip',
        allowedGrants: grants,
        ...(populated
          ? {
              authMethod: 'private_key_jwt',
              jwksUri: 'https://keys.example.com/jwks',
              enabled: true,
            }
          : { authMethod: 'client_secret_basic' }),
      });
      const {
        clients: [registration],
      } = await call(access, 'list_enterprise_clients', { id: client.id });
      if (!registration) throw new Error('missing client');
      await edit(
        'update_enterprise_client',
        { id: client.id, name: 'Edited client' },
        registration,
        access,
      );
    });
  });
});
