import { checkExpected, ExpectedConflictError } from '@ocmgr/core';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { toApiError } from '../../../apps/api/src/errors.js';
import { toCliError } from '../../cli/src/errors.js';
import { invokeTool } from '../src/agent-privacy.js';
import type { ToolContext } from '../src/context.js';
import { publicError } from '../src/public-error.js';
import { TOOL_DEFINITIONS, TOOLS } from '../src/tools/index.js';

const exceptions: Record<string, string> = {
  save_outcome: 'Already requires the current revision for an edit.',
  set_sso_provider:
    'Replaces credentials and discovered metadata using its own locked snapshot. Its read cannot round-trip that configuration.',
  set_segment_member_status:
    'Bulk membership operation with a different current status per subject.',
  update_run_link_address:
    'Withdraw or restore an owner decision across runs, not an editable record.',
};
it('requires a conditional input or a reason for every edit', () => {
  const edits = TOOLS.filter(
    (t) => t.write && (/^(update|set|save)_/.test(t.name) || t.route?.startsWith('PATCH ')),
  );
  for (const t of edits) {
    if (exceptions[t.name]) continue;
    const schema = t.input instanceof z.ZodObject ? t.input.shape.expected : undefined;
    expect(schema, t.name).toBeDefined();
    expect(schema.safeParse({}).success, t.name).toBe(false);
    expect(schema.safeParse({ unknown: 'guess' }).success, t.name).toBe(false);
    expect(schema.safeParse(undefined).success, t.name).toBe(true);
  }
  for (const name of Object.keys(exceptions)) expect(edits.map((t) => t.name)).toContain(name);
});

it('reports all stale field names without values on each surface', () => {
  const error = (() => {
    try {
      checkExpected(
        { name: 'sent', description: 'guess' },
        { name: 'stored', description: 'secret' },
      );
    } catch (e) {
      return e;
    }
    throw new Error('did not conflict');
  })();
  expect(error).toBeInstanceOf(ExpectedConflictError);
  expect(toApiError(error).status).toBe(409);
  expect(toCliError(error).exitCode).toBe(6);
  for (const result of [publicError(error), toApiError(error).body.error, toCliError(error)]) {
    expect(result).toMatchObject({
      code: 'CONFLICT',
      message: 'Changed fields: description, name.',
    });
    expect(JSON.stringify(result)).not.toMatch(/sent|guess|stored|secret/);
  }
});

it('preserves omitted keys, defaults only supplied subobjects and distinguishes sequences from sets', () => {
  const { set_attention_preferences, update_gateway_server, update_report } = TOOL_DEFINITIONS;
  expect(set_attention_preferences.input.shape.expected.parse({ events: [] })).toEqual({
    events: [],
  });
  expect(
    update_gateway_server.input.shape.expected.parse({ display_name: ' hi ', policy: {} }),
  ).toMatchObject({ display_name: 'hi', policy: { embed: false, tools: [] } });
  expect(update_report.input.shape.expected.parse({ name: '  old ' })).toEqual({ name: 'old' });
  checkExpected(
    { note: null, tags: ['b', 'a'], config: { a: 1, b: 2 } },
    { tags: ['a', 'b'], config: { b: 2, a: 1 } },
    ['tags'],
  );
  expect(() => checkExpected({ statuses: ['b', 'a'] }, { statuses: ['a', 'b'] })).toThrow(
    ExpectedConflictError,
  );
});

it('treats only top-level empty text as unset', () => {
  checkExpected({ description: '', other: null }, { description: null, other: '' });
  checkExpected({ description: '' }, {});
  for (const value of [' ', false, 0, [], {}]) {
    expect(() => checkExpected({ description: '' }, { description: value })).toThrow(
      ExpectedConflictError,
    );
  }
  expect(() => checkExpected({ config: { name: '' } }, { config: { name: null } })).toThrow(
    ExpectedConflictError,
  );
});

it('never repeats rejected guesses or credential inputs', () => {
  for (const schema of [
    TOOL_DEFINITIONS.update_connection.input,
    TOOL_DEFINITIONS.update_gateway_server.input,
    TOOL_DEFINITIONS.update_destination.input,
  ]) {
    for (const expected of [
      { credentials: { token: 'CANARY' } },
      { CANARY: 1 },
      { auth_mode: 'CANARY' },
    ]) {
      const result = schema.shape.expected.safeParse(expected);
      expect(result.success).toBe(false);
      if (!result.success) expect(JSON.stringify(result.error.issues)).not.toContain('CANARY');
    }
  }
});

it.each(['masked', 'pseudonymous'])(
  'refuses guesses uniformly before the handler in %s',
  async (mode) => {
    const ctx = { agentChannel: true, run: async () => mode } as unknown as ToolContext;
    for (const [tool, key] of [
      [TOOL_DEFINITIONS.update_note, 'body'],
      [TOOL_DEFINITIONS.update_tag, 'name'],
      [TOOL_DEFINITIONS.update_routing_rule, 'destination_user_name'],
      [TOOL_DEFINITIONS.set_custom_field, 'value'],
    ] as const) {
      const handler = vi.fn();
      const answers = [];
      for (const value of ['right@example.com', 'wrong']) {
        const t = TOOLS.find((t) => t.name === tool.name);
        if (!t) throw new Error(tool.name);
        answers.push(
          await invokeTool({ ...t, handler }, ctx, { expected: { [key]: value } }).catch((e) => ({
            code: e.code,
            message: e.message,
          })),
        );
      }
      expect(answers[0]).toMatchObject({ code: 'FORBIDDEN' });
      expect(answers[1]).toEqual(answers[0]);
      expect(handler).not.toHaveBeenCalled();
    }
  },
);

it('refuses remote preconditions without contacting the service', async () => {
  const eventsClient = vi.fn();
  const ctx = { adminEnabled: true, eventsClient } as unknown as ToolContext;
  const tool = TOOL_DEFINITIONS.update_destination;
  await expect(
    tool.handler(
      ctx,
      tool.input.parse({
        id: 'remote',
        topics: ['member.updated'],
        expected: { topics: ['member.created'] },
      }),
    ),
  ).rejects.toMatchObject({ code: 'USAGE' });
  expect(eventsClient).not.toHaveBeenCalled();
});

it('checks permissions before access to an admin-only read', async () => {
  const run = vi.fn();
  const ctx = { adminEnabled: false, run } as unknown as ToolContext;
  const tool = TOOL_DEFINITIONS.update_connection;
  for (const org of ['current', 'wrong']) {
    await expect(
      tool.handler(
        ctx,
        tool.input.parse({
          id: '00000000-0000-4000-8000-000000000001',
          status: 'paused',
          expected: { config: { org } },
        }),
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  }
  expect(run).not.toHaveBeenCalled();
});

it('allows a legacy reply window only as the saved value', () => {
  const { input } = TOOL_DEFINITIONS.set_workspace_settings;
  for (const key of ['replySlaHours', 'reply_sla_hours']) {
    expect(input.safeParse({ [key]: 8760, expected: { [key]: 9000 } }).success).toBe(true);
    expect(input.safeParse({ [key]: 9000 }).success).toBe(false);
  }
});
