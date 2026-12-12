import type { AgentPrivacyMode } from '@ocmgr/engine';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { AGENT_PRIVACY_INPUTS, invokeTool } from '../src/agent-privacy.js';
import type { ToolContext } from '../src/context.js';
import { TOOLS } from '../src/tools.js';

function fixture(mode: AgentPrivacyMode, agentChannel: boolean, name = 'get_member') {
  const handler = vi.fn(async () => ({ untouched: ['a', 'b'] }));
  const run = vi.fn(async () => mode) as unknown as ToolContext['run'];
  const ctx: ToolContext = {
    workspaceId: 'test',
    actor: { type: 'api' },
    writeEnabled: true,
    adminEnabled: true,
    agentChannel,
    run,
  };
  const definition = TOOLS.find((tool) => tool.name === name);
  if (!definition) throw new Error(name);
  return { ctx, handler, tool: { ...definition, handler } };
}

it('refuses legacy segment text selection before saving', async () => {
  const { ctx, handler, tool } = fixture('pseudonymous', true, 'create_segment');
  await expect(
    invokeTool(tool, ctx, { name: 'Audience', definition: { query: 'Ada' } }),
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(handler).not.toHaveBeenCalled();
});

describe('agent invocation input policy', () => {
  it.each(['get_member', 'get_review_queue', 'list_crm_assertions'])(
    'refuses %s reveals before the handler',
    async (name) => {
      const { ctx, handler, tool } = fixture('masked', true, name);
      await expect(
        invokeTool(
          tool,
          ctx,
          name === 'get_member' ? { fields: ['emails'] } : { unmask: 'emails' },
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', message: expect.stringContaining('masked') });
      expect(handler).not.toHaveBeenCalled();
    },
  );
  it.each(['get_member', 'get_review_queue', 'list_crm_assertions'])(
    'does not query policy for non-agent %s calls',
    async (name) => {
      const { ctx, handler, tool } = fixture('masked', false, name);
      await invokeTool(
        tool,
        ctx,
        name === 'get_member' ? { fields: ['emails'] } : { unmask: 'emails' },
      );
      expect(ctx.run).not.toHaveBeenCalled();
      expect(handler).toHaveBeenCalledOnce();
    },
  );
  it.each(['emails_masked', 'masked_emails'])('allows masked group %s', async (field) => {
    const { ctx, tool, handler } = fixture('masked', true);
    await invokeTool(tool, ctx, { fields: [field] });
    expect(handler).toHaveBeenCalledOnce();
  });
  it.each(['emails', 'emails_masked', 'masked_emails', 'urls', 'profile', 'provenance'])(
    'refuses pseudonymous group %s',
    async (field) => {
      const { ctx, tool, handler } = fixture('pseudonymous', true);
      await expect(invokeTool(tool, ctx, { fields: [field] })).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: expect.stringContaining('pseudonymous'),
      });
      expect(handler).not.toHaveBeenCalled();
    },
  );
  it.each(['get_review_queue', 'list_crm_assertions'])(
    'refuses pseudonymous %s unmask',
    async (name) => {
      const { ctx, tool, handler } = fixture('pseudonymous', true, name);
      await expect(invokeTool(tool, ctx, { unmask: 'emails' })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      expect(handler).not.toHaveBeenCalled();
    },
  );
  it('reads once per agent call and preserves the standard result exactly', async () => {
    const { ctx, tool, handler } = fixture('standard', true);
    const expected = await handler();
    handler.mockResolvedValue(expected);
    expect(await invokeTool(tool, ctx, { fields: ['emails'] })).toBe(expected);
    expect(ctx.run).toHaveBeenCalledTimes(1);
    await invokeTool(tool, ctx, {});
    expect(ctx.run).toHaveBeenCalledTimes(2);
  });
  it('declares every email reveal and member-field input in the catalogue', () => {
    for (const tool of TOOLS) {
      const json = z.toJSONSchema(tool.input, { unrepresentable: 'any' });
      const properties = json.properties ?? {};
      if ('unmask' in properties)
        expect(AGENT_PRIVACY_INPUTS[tool.name]?.unmask, tool.name).toBe('unmask');
      if (JSON.stringify(properties.fields ?? {}).includes('emails'))
        expect(AGENT_PRIVACY_INPUTS[tool.name]?.memberFields, tool.name).toBe('fields');
    }
  });
});

describe('agent refusals run before the handler', () => {
  const nonStandard = ['masked', 'pseudonymous'] as const;
  const files: [string, Record<string, unknown>][] = [
    ['export_members', {}],
    ['export_activity', {}],
    ['export_organisations', {}],
    ['export_event_attendance', {}],
    ['export_presence', {}],
    ['mint_link_recipients', { segment: 'champions' }],
    ['run_report', { id: '11111111-1111-4111-8111-111111111111', format: 'csv' }],
    ['run_report', { id: '11111111-1111-4111-8111-111111111111', format: 'svg' }],
    ['run_report', { id: '11111111-1111-4111-8111-111111111111', format: 'png' }],
  ];
  const egress: [string, Record<string, unknown>][] = [
    ['create_gateway_server', {}],
    ['update_gateway_server', {}],
    ['set_gateway_policy', {}],
    ['create_destination', {}],
    ['update_destination', {}],
    ['enable_destination', {}],
    ['create_destinations_portal', {}],
    ['create_sink', {}],
    ['update_sink', {}],
    ['set_workspace_settings', { events_include_personal_data: true }],
    ['set_workspace_settings', { eventsIncludePersonalData: true }],
    ['create_api_key', { name: 'zap', scopes: ['read'], purpose: 'integration' }],
  ];
  for (const mode of nonStandard)
    it.each([...files, ...egress])(`${mode}: refuses %s %j`, async (name, args) => {
      const { ctx, handler, tool } = fixture(mode, true, name);
      await expect(invokeTool(tool, ctx, args)).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: expect.stringContaining(`Agent privacy is ${mode}`),
      });
      expect(handler).not.toHaveBeenCalled();
    });
  it.each([...files, ...egress])('standard: allows %s %j', async (name, args) => {
    const { ctx, handler, tool } = fixture('standard', true, name);
    await invokeTool(tool, ctx, args);
    expect(handler).toHaveBeenCalledOnce();
  });
  it.each([...files, ...egress])('non-agent callers are never refused: %s', async (name, args) => {
    const { ctx, handler, tool } = fixture('pseudonymous', false, name);
    await invokeTool(tool, ctx, args);
    expect(handler).toHaveBeenCalledOnce();
  });
  it.each(nonStandard)(
    '%s: keeps JSON reports, turning personal data off and agent keys',
    async (mode) => {
      for (const [name, args] of [
        ['run_report', { id: '11111111-1111-4111-8111-111111111111', format: 'json' }],
        ['run_report', { id: '11111111-1111-4111-8111-111111111111', format: 'vega' }],
        ['set_workspace_settings', { events_include_personal_data: false }],
        ['create_api_key', { name: 'agent', scopes: ['read'], purpose: 'agent' }],
        ['send_to_sink', {}],
        ['send_destination_test', {}],
      ] as const) {
        const { ctx, handler, tool } = fixture(mode, true, name);
        await invokeTool(tool, ctx, args);
        expect(handler, name).toHaveBeenCalledOnce();
      }
    },
  );
  it.each(nonStandard)('%s: an omitted key purpose is minted as an agent key', async (mode) => {
    const { ctx, handler, tool } = fixture(mode, true, 'create_api_key');
    await invokeTool(tool, ctx, { name: 'zap', scopes: ['read'] });
    expect(handler).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ purpose: 'agent' }),
    );
  });
  it.each(['standard', ...nonStandard] as const)(
    '%s: no agent channel can make a custom field agent-visible',
    async (mode) => {
      const { ctx, handler, tool } = fixture(mode, true, 'update_custom_field');
      await expect(
        invokeTool(tool, ctx, { field: 'plan', agent_visible: true }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(handler).not.toHaveBeenCalled();
      await invokeTool(tool, ctx, { field: 'plan', agent_visible: false });
      expect(handler).toHaveBeenCalledOnce();
    },
  );
  it('reads the mode once per request when the context carries a cache', async () => {
    const { ctx, tool } = fixture('pseudonymous', true, 'run_report');
    const cached = { ...ctx, agentPrivacy: {} };
    for (let i = 0; i < 3; i++)
      await expect(invokeTool(tool, cached, { format: 'csv' })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
    expect(ctx.run).toHaveBeenCalledTimes(1);
  });
  it('declares every export tool as a file refusal', () => {
    for (const tool of TOOLS.filter((t) => t.name.startsWith('export_')))
      expect(
        tool.privacy.refuse?.some((r) => r.kind === 'file' && r.when === undefined),
        tool.name,
      ).toBe(true);
  });
});

it.each([
  { filter: { field: 'contact.name', op: 'contains', value: 'Ada' } },
  { filter: { all: [{ not: { any: [{ field: 'contact.handle', op: 'is', value: 'ada' }] } }] } },
  { filter: { field: 'contact.search', op: 'contains', value: 'Ada' } },
  { sort: 'name' },
  { query: 'Ada' },
])('refuses personal member selection in pseudonymous channels: %j', async (args) => {
  const { ctx, handler, tool } = fixture('pseudonymous', true, 'search_members');
  await expect(invokeTool(tool, ctx, args)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(handler).not.toHaveBeenCalled();
  for (const context of [{ ...ctx, agentChannel: false }, fixture('masked', true).ctx]) {
    await invokeTool(tool, context, args);
    expect(handler).toHaveBeenCalled();
  }
});
