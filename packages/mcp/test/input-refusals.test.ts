/**
 * Calls the CLI refuses are refused here too, before any transaction opens.
 *
 * - `update_tag` with neither `name` nor `description` must not write a
 *   `tag.updated` audit row for no change; `ocmgr tags update` refuses the
 *   same call as USAGE.
 * - `add_identity_fragment` with a value of spaces passes `min(1)`, and ingest
 *   drops a value that trims to nothing only after the fragment's identity is
 *   made and pinned to the member — an empty account on a real person.
 */
import { describe, expect, it } from 'vitest';
import type { ToolContext } from '../src/context.js';
import { renderError } from '../src/server.js';
import { TOOLS } from '../src/tools.js';

const tool = (name: string) => {
  const found = TOOLS.find((t) => t.name === name);
  if (found === undefined) throw new Error(`no tool ${name}`);
  return found;
};

const ctx = {
  workspaceId: '00000000-0000-4000-8000-000000000001',
  actor: { type: 'user', id: 'ada@acme.io' },
  writeEnabled: true,
  adminEnabled: true,
  run: () => {
    throw new Error('the transaction should not have opened');
  },
} as unknown as ToolContext;

async function failure(name: string, input: unknown) {
  const parsed = tool(name).input.parse(input);
  try {
    await tool(name).handler(ctx, parsed);
  } catch (err) {
    return renderError(err);
  }
  throw new Error(`${name} did not refuse`);
}

describe('refused before a transaction', () => {
  it('update_tag that changes nothing', async () => {
    expect(await failure('update_tag', { tag: 'champion' })).toMatchObject({
      code: 'USAGE',
      message: 'give name, description, or both',
    });
  });

  it('add_identity_fragment with a blank value', async () => {
    expect(
      await failure('add_identity_fragment', {
        member_id: '00000000-0000-4000-8000-000000000002',
        fragment: { source: 'manual', field: 'title', value: '   ' },
      }),
    ).toMatchObject({ code: 'USAGE', message: 'a fragment needs a value' });
  });
});

it('rejects an unknown routing source before opening a transaction', () => {
  expect(
    tool('create_routing_rule').input.safeParse({
      name: 'Invalid source',
      source: 'not-a-source',
      destination_connection_id: '00000000-0000-4000-8000-000000000001',
      destination_channel_id: 'C123',
    }).success,
  ).toBe(false);
});

it('send_member_card accepts exactly one destination and keeps activity separate from the retry event', () => {
  const base = { member_id: ctx.workspaceId, connection_id: ctx.workspaceId };
  const schema = tool('send_member_card').input;
  for (const destination of [
    { channel_id: 'C123' },
    { user_id: 'U123' },
    { user_email: 'team@example.com' },
  ]) {
    expect(
      schema.parse({
        ...base,
        ...destination,
        activity_id: ctx.workspaceId,
        event_id: ctx.workspaceId,
        idempotency_key: 'workflow',
      }),
    ).toMatchObject(destination);
  }
  for (const destination of [
    {},
    { channel_id: 'C123', user_email: 'team@example.com' },
    { user_id: 'U123', user_email: 'team@example.com' },
    { user_email: 'not-an-address' },
    { channel_id: 'C123', activity_id: 'not-a-uuid' },
  ]) {
    expect(schema.safeParse({ ...base, ...destination }).success).toBe(false);
  }
});

it('accepts aliases for the same UUID in different cases and rejects conflicting IDs', () => {
  const id = 'abcdefab-1234-4123-8123-abcdefabcdef';
  const other = '00000000-0000-4000-8000-000000000002';
  const schema = tool('get_review_queue').input;
  expect(schema.parse({ connection_id: id, connectionId: id.toUpperCase() })).toMatchObject({
    connection: id.toUpperCase(),
  });
  expect(schema.safeParse({ connection_id: id, connectionId: other }).success).toBe(false);
  const batch = tool('set_segment_member_status').input;
  const args = { segment: 'active', snooze_until: null, memberIds: [id, other] };
  expect(batch.parse({ ...args, member_ids: [id.toUpperCase(), other] })).toEqual(args);
  expect(batch.safeParse({ ...args, member_ids: [other, id] }).success).toBe(false);
});

it('reports a missing or wrong value as issues on every tool, aliased spellings included', () => {
  // A schema that throws out of safeParse reaches an MCP client as raw JSON.
  for (const { name, input } of TOOLS)
    for (const value of [{}, { member_id: 7 }, { memberId: 7 }])
      expect(() => input.safeParse(value), name).not.toThrow();
  const refused = tool('explain_link').input.safeParse({});
  expect(refused.success).toBe(false);
  expect(refused.error?.issues.map((issue) => issue.path)).toEqual([['member_id']]);
  expect(
    tool('explain_link').input.parse({ memberId: '00000000-0000-4000-8000-000000000002' }),
  ).toEqual({ member_id: '00000000-0000-4000-8000-000000000002' });
});
