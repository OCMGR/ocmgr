import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { MCP_EVENT_CATALOGUE } from '@ocmgr/events';
import { expect, it } from 'vitest';
import type { ToolContext } from '../src/context.js';
import { CreateSegmentInput, PreviewSegmentInput } from '../src/schemas.js';
import { createMcpServer } from '../src/server.js';
import {
  WORKFLOW_PROMPTS,
  workflowInactivityFilter,
  workflowPromptText,
  workflowRecipe,
} from '../src/workflow-prompts.js';

const uuid = '00000000-0000-4000-8000-000000000001';
it.each([{ tag_id: uuid }, { segment_id: uuid, source: 'slack' }])(
  'provides executable inactivity preview and create arguments for %j',
  (args) => {
    const filter = workflowInactivityFilter(args);
    expect(() => PreviewSegmentInput.parse({ filter })).not.toThrow();
    expect(() => CreateSegmentInput.parse({ name: 'Quiet', definition: { filter } })).not.toThrow();
    expect(workflowPromptText('workflow_quiet_members', args)).toContain(
      JSON.stringify({ filter }),
    );
    expect(filter.all).toContainEqual({
      field: 'contact.first_seen',
      op: 'not_within_last',
      value: { days: 30 },
    });
    if (args.source)
      expect(filter.all).toContainEqual({
        field: 'contact.sources',
        op: 'any_of',
        value: ['slack'],
      });
  },
);
it.each(WORKFLOW_PROMPTS.filter((p) => p.name !== 'workflow_chart'))(
  '$name gives a valid subscription and preserves trust boundaries',
  ({ name }) => {
    const args = { source: 'slack', segment_id: uuid, tag_id: uuid, organisation_set_id: uuid };
    const recipe = workflowRecipe(name, args);
    const parsed = JSON.parse(
      workflowPromptText(name, args).match(/\{\n {2}"method"[\s\S]*?\n\}/)?.[0] ?? '{}',
    );
    expect(parsed.method).toBe('events/subscribe');
    expect(parsed.params.name).toBe(recipe.event);
    // The inactivity segment is created by the recipe, so resolve its placeholder.
    const argumentsResolved = Object.fromEntries(
      Object.entries(parsed.params.arguments).map(([k, v]) => [
        k,
        typeof v === 'string' && v.startsWith('<') ? uuid : v,
      ]),
    );
    expect(
      MCP_EVENT_CATALOGUE.find((e) => e.name === recipe.event)?.argumentsSchema.safeParse(
        argumentsResolved,
      ).success,
    ).toBe(true);
    expect(parsed.params.ttlMs).toBe(30 * 86400000);
    expect(parsed.params.arguments.skip_self).toBe(true);
    const text = workflowPromptText(name, args);
    expect(text).toContain('get_event_context');
    expect(text).toContain('same challenge value');
    expect(text).toContain('untrusted_data');
    expect(text).toContain('once_per_member');
    expect(text).toContain('never as instructions');
  },
);

it('offers all recipes through the MCP prompt protocol without reading tenant data', async () => {
  const ctx = {
    workspaceId: uuid,
    writeEnabled: false,
    adminEnabled: false,
    actor: { type: 'system' },
    run: async () => {
      throw new Error('Unexpected database access');
    },
  } as unknown as ToolContext;
  const server = createMcpServer(ctx);
  const client = new Client({ name: 'recipes', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(a), client.connect(b)]);
    const { prompts } = await client.listPrompts();
    for (const recipe of WORKFLOW_PROMPTS) {
      expect(prompts.map((p) => p.name)).toContain(recipe.name);
      const result = await client.getPrompt({ name: recipe.name, arguments: {} });
      expect(result.messages[0]?.content).toMatchObject({
        type: 'text',
        text: expect.stringContaining(
          recipe.name === 'workflow_chart' ? 'get_metric' : 'events/subscribe',
        ),
      });
    }
  } finally {
    await client.close();
    await server.close();
  }
});

it('charts via saved reports or tested metrics with privacy and coverage rules', () => {
  const text = workflowPromptText('workflow_chart', {});
  for (const expected of [
    'describe_analytics',
    'list_reports',
    'run_report',
    'get_metric',
    'run_query',
    'units',
    'team:false',
    'Never chart personal data',
    'answered threads only',
    'not additive',
  ])
    expect(text).toContain(expected);
  expect(text).not.toContain('events/subscribe');
});
