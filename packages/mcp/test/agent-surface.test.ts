import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { AddNoteInput, PreviewChangedError } from '@ocmgr/engine';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { toolHelp } from '../src/explore/discovery.js';
import { createMcpServer } from '../src/server.js';
import { exploreDispatch } from '../src/tools/explore.js';
import { TOOLS_BY_NAME } from '../src/tools.js';

const id = '00000000-0000-4000-8000-000000000001';
const other = '00000000-0000-4000-8000-000000000002';
const tool = (name: string) => {
  const found = TOOLS_BY_NAME.get(name);
  if (!found) throw new Error(name);
  return found;
};

describe('agent input guidance', () => {
  it('returns the same value-free conflict and preview hint over MCP', async () => {
    const server = createMcpServer(
      {
        workspaceId: id,
        actor: { type: 'api', id },
        writeEnabled: true,
        adminEnabled: true,
        run: async () => {
          throw new PreviewChangedError();
        },
      },
      { errorDisclosure: 'public' },
    );
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '1' });
    await Promise.all([server.connect(a), client.connect(b)]);
    try {
      const result = await client.callTool({
        name: 'backfill_sink',
        arguments: { sink: id, scope_version: 'a'.repeat(64) },
      });
      expect(result.isError).toBe(true);
      expect(result.content).toEqual([
        {
          type: 'text',
          text: 'CONFLICT: The reviewed selection has changed.\n\nHint: Preview again before confirming.',
        },
      ]);
    } finally {
      await client.close();
      await server.close();
    }
  });
  it('initializes exploration before the catalogue without a guidance import cycle', () => {
    expect(exploreDispatch).toBeTypeOf('function');
    expect(tool('explore').handler).toBeTypeOf('function');
  });
  it('refuses oversized tag batches once and retains UUID item schemas', () => {
    const input = tool('tag_members').input;
    const parsed = input.safeParse({ tag: 'example', member_ids: Array(10_001).fill('invalid') });
    expect(parsed.success).toBe(false);
    if (!parsed.success) expect(parsed.error.issues).toHaveLength(1);
    const json = z.toJSONSchema(input, { io: 'input' });
    expect(json.properties?.member_ids).toMatchObject({
      type: 'array',
      minItems: 1,
      maxItems: 10_000,
      items: { type: 'string', format: 'uuid' },
    });
    expect(input.safeParse({ tag: 'example', member_ids: ['invalid'] }).success).toBe(false);
    expect(input.safeParse({ tag: 'example', member_ids: [id] }).success).toBe(true);
    expect(input.safeParse({ tag: 'example', member_ids: Array(10_000).fill(id) }).success).toBe(
      true,
    );
  });

  it.each([
    ['list_presence', { member_id: id }, 'memberId'],
    ['list_presence', { connection_id: id }, 'connectionId'],
    [
      'set_segment_member_status',
      { segment: 'champions', member_id: id, status: 'contacted' },
      'memberId',
    ],
    ['list_activity', { memberId: id }, 'member_id'],
    ['merge_members', { memberId: id, other_member_id: other, reason: 'same person' }, 'member_id'],
    ['tag_member', { memberId: id, tag: 'champion' }, 'member_id'],
    ['explain_link', { memberId: id }, 'member_id'],
    ['get_review_queue', { connection_id: id }, 'connection'],
  ])('%s accepts compatible selector spellings', (name, input, canonical) => {
    expect(tool(name).input.parse(input)).toHaveProperty(canonical, id);
  });
  it('accepts migration and nested merge-filter aliases', () => {
    expect(
      tool('inspect_migration').input.parse({ connection_id: id, transport: 'rest' }),
    ).toHaveProperty('connectionId', id);
    expect(
      tool('bulk_unmerge').input.parse({
        filter: { connectionId: id },
        reason: 'wrong import',
        dry_run: true,
      }),
    ).toHaveProperty('filter.connection_id', id);
  });
  it('refuses conflicting aliases', () => {
    expect(() => tool('list_presence').input.parse({ member_id: id, memberId: other })).toThrow(
      'must agree',
    );
    expect(() =>
      tool('get_review_queue').input.parse({ connection_id: id, connectionId: other }),
    ).toThrow('must agree');
  });
  it('retains validation and required selectors', () => {
    expect(() => tool('tag_member').input.parse({ tag: 'champion' })).toThrow();
    expect(() => tool('list_presence').input.parse({ member_id: 'not-an-id' })).toThrow();
  });
  it('requires one retry key for a note and accepts event/key-only calls', () => {
    const input = { targetType: 'member', targetId: id, body: 'Follow up' };
    expect(() => AddNoteInput.parse(input)).toThrow('requestId');
    for (const key of [
      { requestId: 'manual-note' },
      { event_id: id },
      { idempotency_key: 'workflow-note' },
    ])
      expect(AddNoteInput.safeParse({ ...input, ...key }).success).toBe(true);
  });
  it.each([
    'add_note',
    'tag_member',
    'tag_members',
    'tag_activity',
    'send_routing_test',
    'send_member_card',
    'send_organisation_card',
    'send_sink_test',
  ])('%s leads with its purpose', (name) => {
    expect(tool(name).description).not.toMatch(/^(Pass the event|No idempotency_key)/);
  });
  it.each([
    ['add_note', ['targetType', 'targetId', 'mentions', 'body', 'requestId']],
    ['update_note', ['note_id', 'body', 'dry_run']],
    ['delete_note', ['note_id', 'dry_run']],
    ['run_query', ['sql', 'params', 'limit']],
    ['push_presence', ['records']],
    ['configure_presence', ['connectionId', 'enabled', 'host']],
    [
      'list_presence',
      [
        'memberId',
        'connectionId',
        'from',
        'to',
        'includeTeam',
        'quiet',
        'minDays',
        'limit',
        'cursor',
      ],
    ],
    ['list_reports', ['pinned']],
    ['run_report', ['params']],
  ])('%s describes the inputs agents need', (name, fields) => {
    const schema = z.toJSONSchema(tool(name).input, { io: 'input' });
    for (const field of fields) expect(schema.properties?.[field]).toHaveProperty('description');
  });
  it('retains input guidance in compact help', () => {
    expect(toolHelp(tool('add_note')).inputSchema).toHaveProperty(
      'properties.requestId.description',
      expect.stringContaining('event_id'),
    );
  });
  it('documents pushed thread IDs', () => {
    expect(
      JSON.stringify(z.toJSONSchema(tool('push_source_data').input, { io: 'input' })),
    ).toContain('threadId');
  });
  it('validates aliases over the SDK wire before dispatch', async () => {
    let executed = false;
    const server = createMcpServer({
      workspaceId: id,
      actor: { type: 'api', id },
      writeEnabled: false,
      adminEnabled: false,
      run: async () => {
        executed = true;
        throw new Error('Reached the handler');
      },
    });
    const client = new Client({ name: 'test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    try {
      await client.callTool({ name: 'list_presence', arguments: { member_id: id } });
      expect(executed).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe('OpenClaw and Hermes run links', () => {
  const input = tool('start_workflow_run').input;
  const decision = tool('decide_run_link');
  const report = {
    delivery: 'mcp.delivery',
    subscription: 'sub_test',
    reporting_host: 'OpenClaw',
    update: {
      update_id: 'done',
      sequence: 1,
      state: 'completed',
      steps: [{ key: 'execution', state: 'completed' }],
    },
  };
  const host = { address: 'https://gateway.example.com', job: 'welcome', run: 'event:1' };
  const hermes = { ...report, reporting_host: 'Hermes' };
  const chat = { address: host.address, session: '20261222_010203_ab12cd' };

  it('drops malformed link metadata without relaxing the report or approval schemas', () => {
    const expected = input.parse(report);
    const expectedChat = input.parse(hermes);
    for (const address of [
      'javascript:alert(1)',
      'http://gateway.example.com',
      'https://good.com@evil.com',
      'https://user:secret@gateway.example.com',
      'https://evil.com\\.good.com',
      'https://GATEWAY.example.com',
      'https://bücher.example',
      'https://%67ateway.example.com',
      'https://gateway.example.com:443',
      'https://gateway.example.com:65536',
      'https://gateway.example.com:8443:443',
      'https://xn--a.example',
      'https://xn--lsa.example',
      'https://[::1]:65536',
      'https://gateway.example.com/',
      'https://gateway.example.com?next=https://evil.example',
      'https://gateway.example.com/#x',
      'https://gateway.example.com/a/../b',
      'https://gateway.example.com/a%2fb',
    ]) {
      expect(input.parse({ ...report, host_run: { ...host, address } })).toEqual(expected);
      expect(input.parse({ ...hermes, host_run: { ...chat, address } })).toEqual(expectedChat);
      expect(decision.input.safeParse({ id, address, allowed: true }).success).toBe(false);
    }
    for (const host_run of [
      null,
      'bad',
      {},
      { ...host, job: 'two words' },
      { ...host, run: 'x'.repeat(201) },
      { ...host, extra: true },
    ])
      expect(input.parse({ ...report, host_run })).toEqual(expected);
    expect(input.safeParse({ ...report, host_run: null, update: {} }).success).toBe(false);
    for (const session of [null, 123, '', 'two words', 'x'.repeat(201)])
      expect(input.parse({ ...hermes, host_run: { ...chat, session } })).toEqual(expectedChat);
  });

  it('keeps canonical addresses identical for reporting and approval', () => {
    for (const address of [
      host.address,
      'https://xn--bcher-kva.example:8443/ui',
      'https://[2606:4700:4700::1111]',
      'https://hermes.example:65535/ui',
    ]) {
      const host_run = { ...host, address };
      expect(input.parse({ ...report, host_run })).toMatchObject({ host_run });
      const session = { ...chat, address };
      expect(input.parse({ ...hermes, host_run: session })).toMatchObject({ host_run: session });
      expect(decision.input.parse({ id, address, allowed: true })).toMatchObject({ address });
    }
  });

  it.each([
    [decision.name, { id, address: host.address, allowed: true }],
    ['list_run_link_addresses', {}],
    ['update_run_link_address', { id, allowed: true }],
  ] as const)('%s refuses agents before database access', async (name, args) => {
    for (const actor of [
      { type: 'operator', id },
      { type: 'user', id },
      { type: 'api', id },
    ] as const) {
      await expect(
        tool(name).handler(
          {
            workspaceId: id,
            actor,
            surface: actor.type === 'user' ? 'web' : 'cli',
            agentChannel: true,
            adminEnabled: true,
            writeEnabled: true,
            run: async () => {
              throw new Error('Unexpected database access');
            },
          },
          args,
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
  });
});
