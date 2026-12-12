/**
 * A tool that decides `admin` for itself refuses with `ToolAccessError`
 * FORBIDDEN, not a plain `Error`.
 *
 * A plain `Error` is a bug to every classifier downstream of the tool: REST
 * renders it as a 500 INTERNAL ("This is a bug in ocmgr"), when what happened
 * is a caller without the scope. The three refusals below are the ones the tool
 * layer makes itself rather than leaving to the route's scope; each runs before
 * the handler touches the database, so a context with no database is enough.
 */
import { describe, expect, it } from 'vitest';
import { TOOLS_BY_NAME, ToolAccessError, type ToolContext } from '../src/index.js';

const ctx = {
  workspaceId: '00000000-0000-4000-8000-000000000000',
  writeEnabled: true,
  adminEnabled: false,
  run: () => {
    throw new Error('the refusal must come before the database');
  },
} as unknown as ToolContext;

describe('admin decided inside a tool', () => {
  it.each([
    ['export_activity', {}],
    ['export_event_attendance', {}],
    ['export_presence', {}],
    ['send_to_sink', {}],
    ['list_event_subscriptions', { all: true }],
    ['list_event_subscriptions', { all: false }],
    ['set_workspace_settings', { team_domains: ['example.com'] }],
    ['set_workspace_settings', { judgment: { enabled: false } }],
    ['get_ops_status', {}],
    ['update_sink', { sink: 's', filter: { segment_id: 'segment' } }],
    ['update_routing_rule', { rule: 'r', destination_channel_id: 'C_TEST' }],
    ['get_db_statements', {}],
    ['reset_db_statements', { confirm: true }],
    ['list_pieces', {}],
    ['evaluate_judgment', {}],
    ['evaluate_tone', {}],
  ])('%s refuses without admin as FORBIDDEN', async (name, input) => {
    const tool = TOOLS_BY_NAME.get(name);
    if (tool === undefined) throw new Error(`missing tool ${name}`);
    const refusal = await Promise.resolve()
      .then(() => tool.handler(ctx, input))
      .catch((err: unknown) => err);
    expect(refusal).toBeInstanceOf(ToolAccessError);
    expect((refusal as ToolAccessError).code).toBe('FORBIDDEN');
    expect((refusal as Error).message).toMatch(/admin scope/);
  });
});

it.each(['evaluate_judgment', 'evaluate_tone'])(
  '%s tells clients that provider spending is neither read-only nor idempotent',
  (name) => {
    expect(TOOLS_BY_NAME.get(name)?.annotations).toMatchObject({
      readOnlyHint: false,
      idempotentHint: false,
      openWorldHint: true,
    });
  },
);
