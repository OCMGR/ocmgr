import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  type CallToolResult,
  CallToolResultSchema,
  type JSONRPCMessage,
  ListToolsRequestSchema,
  type ListToolsResult,
} from '@modelcontextprotocol/sdk/types.js';
import { memberLabel, memberRef } from '@ocmgr/core';
import {
  checkPolicy,
  findReferences,
  parseGatewayPolicy,
  redactGatewayResult,
  replaceGatewayArguments,
} from '@ocmgr/engine';
import { ActInput, ActOutput } from '../src/act/protocol.js';
import { type ActServices, executeAct } from '../src/act/runtime.js';
import { SearchMembersInput, SearchMembersOutput } from '../src/schemas.js';
import { toolListFixture } from './tool-list-fixture.js';

const FIXED_TIME = '2026-11-19T12:00:00.000Z';
const id = (n: number) => `${n.toString(16).padStart(8, '0')}-0000-4000-8000-000000000001`;
const SEARCH = { filters: { tags: ['meetup-speaker'] }, include: ['tags'], limit: 40 };
const definitions = [
  {
    slug: 'swag',
    tool: 'create_redeem_link',
    extra: 'pack',
    description: 'Email a swag redemption link.',
  },
  {
    slug: 'crm',
    tool: 'add_contact_note',
    extra: 'note',
    description: 'Add a note to a contact by email.',
  },
] as const;

/** This exact body is sent to act; only its aggregate crosses back into context. */
export const ACT_COMPARISON_CODE = `const speakers = await ocmgr.call('search_members', {filters: {tags: ['meetup-speaker']}, include: ['tags'], limit: 40});
if (speakers.error) return speakers;
if (speakers.nextCursor) throw new Error('Narrow this workflow to 40 members.');
const results = [];
for (const s of speakers.members) {
  const email = '{{datum:' + s.memberId + '.email}}';
  results.push(await ocmgr.gateway('swag', 'create_redeem_link', {email, pack: 'hoodie'}));
  results.push(await ocmgr.gateway('crm', 'add_contact_note', {email, note: 'Meetup speaker: hoodie offered.'}));
}
return {succeeded: results.filter(r => r.ok).length, failed: results.filter(r => !r.ok)};`;

type Message = { endpoint: string; message: JSONRPCMessage };
type Handler = (name: string, args: Record<string, unknown>) => Promise<CallToolResult>;

/** Real SDK request/response envelopes over linked memory transports: no sockets. */
async function endpoint(
  name: string,
  list: () => Promise<ListToolsResult>,
  call: Handler,
  transcript?: Message[],
) {
  const server = new Server({ name, version: '1' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, list);
  server.setRequestHandler(CallToolRequestSchema, ({ params }) =>
    call(params.name, params.arguments ?? {}),
  );
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'act-token-comparison', version: '1' });
  // Capture after initialization. The experiment counts discovery and tool exchanges only.
  await Promise.all([server.connect(a), client.connect(b)]);
  if (transcript) {
    for (const transport of [a, b]) {
      const send = transport.send.bind(transport);
      transport.send = async (message, ...rest) => {
        transcript.push({ endpoint: name, message: structuredClone(message) });
        await send(message, ...rest);
      };
    }
  }
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

/** Match Datum's text + structuredContent representation, including ordinary read indentation. */
function datumResult(value: Record<string, unknown>, compact: boolean): CallToolResult {
  return {
    structuredContent: value,
    content: [{ type: 'text', text: JSON.stringify(value, null, compact ? undefined : 2) }],
  };
}

export function measureMessages(messages: readonly Message[]) {
  // Sum compact JSON envelopes, with no transport framing or diagnostic endpoint labels.
  const json = messages.map(({ message }) => JSON.stringify(message));
  const chars = json.reduce((sum, value) => sum + value.length, 0);
  return {
    messages: messages.length,
    bytes: json.reduce((sum, value) => sum + Buffer.byteLength(value), 0),
    chars,
    estimatedTokens: Math.ceil(chars / 4),
  };
}

/**
 * Measurement fixture, not a replacement for the DB integration tests. Registration,
 * member lookup and gateway resolution use an in-memory registry; actual SDK peers,
 * policy checks, argument replacement, redaction and the act QuickJS runner execute.
 */
export async function actTokenComparison() {
  const discovery = await toolListFixture(true, false, {
    toolListMode: 'compact',
    hostedScopes: ['read', 'write'],
  });
  const leanDiscovery = await toolListFixture(true, false, {
    toolListMode: 'act',
    hostedScopes: ['read', 'write'],
  });
  const raw = SearchMembersOutput.parse({
    members: Array.from({ length: 40 }, (_, i) => ({
      memberId: id(i + 1),
      sources: ['github'],
      identityCount: 1,
      linkCount: 0,
      firstSeen: FIXED_TIME,
      lastSeen: FIXED_TIME,
      tags: ['meetup-speaker'],
    })),
    total: 40,
    totalCapped: false,
    limit: 40,
    sort: 'last_seen',
  });
  const members = raw.members.map((member) => ({
    ...member,
    memberRef: memberRef(member.memberId),
    memberLabel: memberLabel(member.memberId),
    memberResolvable: ['email'],
  }));
  const searchResult = { ...raw, members };
  const emails = new Map(
    members.map((member, i) => [member.memberId, `speaker${i + 1}@example.test`]),
  );
  const direct: Message[] = [];
  const act: Message[] = [];
  const reviewed: Message[] = [];
  const leanAct: Message[] = [];
  const reviewedLeanAct: Message[] = [];
  const received: { server: string; tool: string; args: Record<string, unknown> }[] = [];
  const closers: (() => Promise<void>)[] = [];
  try {
    // Registered gateway server IDs, slugs and policies are identical across routes.
    const registry = await Promise.all(
      definitions.map(async (definition, i) => {
        const tools: ListToolsResult = {
          tools: [
            {
              name: definition.tool,
              description: definition.description,
              inputSchema: {
                type: 'object',
                properties: { email: { type: 'string' }, [definition.extra]: { type: 'string' } },
                required: ['email', definition.extra],
                additionalProperties: false,
              },
            },
          ],
        };
        const upstream = await endpoint(
          `upstream-${definition.slug}`,
          async () => tools,
          async (tool, args) => {
            assert.equal(tool, definition.tool);
            assert.ok([...emails.values()].includes(String(args.email)));
            assert.equal(typeof args[definition.extra], 'string');
            received.push({ server: definition.slug, tool, args });
            const payload = {
              id: `${definition.slug}-${[...emails.values()].indexOf(String(args.email)) + 1}`,
              email: args.email,
              [definition.extra]: args[definition.extra],
              status: 'accepted',
              created_at: FIXED_TIME,
            };
            return datumResult(payload, true);
          },
        );
        closers.push(upstream.close);
        return {
          id: id(100 + i),
          slug: definition.slug,
          policy: parseGatewayPolicy({
            fields: ['email'],
            tools: [definition.tool],
            act_max_calls: 100,
            require_plan_over: 40,
          }),
          client: upstream.client,
        };
      }),
    );
    const server = (name: string) => {
      const found = registry.find((row) => row.slug === name || row.id === name);
      assert.ok(found, `Unknown fixture gateway ${name}`);
      return found;
    };
    const list = async (name: string) => {
      const listed = await server(name).client.listTools();
      return {
        ...listed,
        tools: listed.tools.map((tool) => ({
          ...tool,
          description: `${tool.description ?? ''}\nArguments accept {{datum:…}} references.`.trim(),
        })),
      };
    };
    const memberReferences = (args: unknown) =>
      findReferences(args).map((ref) => {
        assert.ok(ref.memberId, 'This fixture contains only member references');
        return { ...ref, memberId: ref.memberId };
      });
    const gateway = async (name: string, tool: string, args: Record<string, unknown>) => {
      const row = server(name);
      const refs = memberReferences(args);
      checkPolicy(row.policy, tool, refs);
      const injected = refs.map((ref) => {
        const value = emails.get(ref.memberId);
        assert.ok(value);
        assert.equal(ref.field, 'email');
        return { ...ref, value };
      });
      const arguments_ = replaceGatewayArguments(
        args,
        new Map(injected.map((ref) => [ref.path, ref.value])),
      ) as Record<string, unknown>;
      const result = CallToolResultSchema.parse(
        await row.client.callTool({ name: tool, arguments: arguments_ }),
      );
      return redactGatewayResult(result, injected, async () => new Map());
    };
    const read = async (name: string, args: unknown) => {
      assert.equal(name, 'search_members');
      assert.deepEqual(SearchMembersInput.parse(args), SEARCH);
      return searchResult;
    };
    const services: ActServices = {
      authorize: async () => {},
      read: (request) => read(request.name, request.args),
      server: async (name) => server(name),
      servers: async () => registry,
      list: async (row) => (await list(row.id)).tools,
      preview: async (row, tool, args) => {
        const refs = memberReferences(args);
        checkPolicy(row.policy, tool, refs);
        return {
          references: refs.map((ref) => ({
            memberRef: memberRef(ref.memberId),
            memberLabel: memberLabel(ref.memberId),
            field: ref.field,
            allowed: true,
            available: emails.has(ref.memberId),
            reason: null,
          })),
          would_call: refs.every((ref) => emails.has(ref.memberId)),
          reason: null,
        };
      },
      call: async (row, tool, args, _runKey, _ordinal, gate, resolved) => {
        await gate(row);
        resolved(memberReferences(args).map((ref) => ref.memberId));
        return gateway(row.id, tool, args);
      },
    };
    const datumCall: Handler = async (name, args) => {
      if (name === 'search_members') return datumResult(await read(name, args), false);
      assert.equal(name, 'act');
      const result = ActOutput.parse(
        await executeAct(
          ActInput.parse(args),
          services,
          { workspaceId: id(1000), cutoff: FIXED_TIME },
          id(1001),
        ),
      );
      assert.equal(result.error, undefined, JSON.stringify(result));
      assert.equal(result.partial, undefined);
      assert.equal(result.truncated, false);
      // Timing is deliberately normalized; all semantic results and byte counters are real.
      result.stats.ms = 0;
      return datumResult(result, true);
    };
    const datum = await endpoint('datum', async () => discovery.result, datumCall, direct);
    closers.push(datum.close);
    await datum.client.listTools();
    const gateways: Client[] = [];
    for (const row of registry) {
      const peer = await endpoint(
        row.slug,
        () => list(row.id),
        (tool, args) => gateway(row.id, tool, args),
        direct,
      );
      closers.push(peer.close);
      await peer.client.listTools();
      gateways.push(peer.client);
    }
    await datum.client.callTool({ name: 'search_members', arguments: SEARCH });
    const [swag, crm] = gateways;
    assert.ok(swag && crm);
    for (const member of members) {
      const email = `{{datum:${member.memberId}.email}}`;
      await swag.callTool({
        name: 'create_redeem_link',
        arguments: { email, pack: 'hoodie' },
      });
      await crm.callTool({
        name: 'add_contact_note',
        arguments: { email, note: 'Meetup speaker: hoodie offered.' },
      });
    }
    for (const [listing, singleTranscript, reviewedTranscript] of [
      [discovery.result, act, reviewed],
      [leanDiscovery.result, leanAct, reviewedLeanAct],
    ] as const) {
      for (const row of registry) row.policy.require_plan_over = 40;
      const single = await endpoint('datum', async () => listing, datumCall, singleTranscript);
      closers.push(single.close);
      await single.client.listTools();
      const singleResult = CallToolResultSchema.parse(
        await single.client.callTool({ name: 'act', arguments: { code: ACT_COMPARISON_CODE } }),
      );
      assert.deepEqual(singleResult.structuredContent?.value, { succeeded: 80, failed: [] });
      assert.equal(
        singleResult.structuredContent?.stats &&
          (singleResult.structuredContent.stats as Record<string, unknown>).gatewayCalls,
        80,
      );
      // Also price the review required by the default require_plan_over=10 policy.
      for (const row of registry) row.policy.require_plan_over = 10;
      const review = await endpoint('datum', async () => listing, datumCall, reviewedTranscript);
      closers.push(review.close);
      await review.client.listTools();
      const dry = CallToolResultSchema.parse(
        await review.client.callTool({
          name: 'act',
          arguments: { code: ACT_COMPARISON_CODE, dry_run: true },
        }),
      );
      const plan_hash = dry.structuredContent?.plan_hash;
      assert.equal(typeof plan_hash, 'string');
      const reviewResult = CallToolResultSchema.parse(
        await review.client.callTool({
          name: 'act',
          arguments: { code: ACT_COMPARISON_CODE, plan_hash },
        }),
      );
      assert.deepEqual(reviewResult.structuredContent?.value, { succeeded: 80, failed: [] });
    }
    assert.equal(received.length, 400);
    const metrics = {
      direct: measureMessages(direct),
      act: measureMessages(act),
      reviewedAct: measureMessages(reviewed),
      leanAct: measureMessages(leanAct),
      reviewedLeanAct: measureMessages(reviewedLeanAct),
    };
    return {
      report: {
        fixture: {
          members: 40,
          vendors: 2,
          gatewayCallsPerRoute: 80,
          datumTools: discovery.result.tools.length,
          actProfileTools: leanDiscovery.result.tools.length,
          actMaxCalls: 100,
          requirePlanOver: 40,
          reviewedRequirePlanOver: 10,
        },
        estimator:
          'ceil(total serialized JSON characters / 4), as mcp-tool-list-size.ts; not a tokenizer',
        ...metrics,
        directToLeanActRatio: Number((metrics.direct.bytes / metrics.leanAct.bytes).toFixed(4)),
        directToReviewedLeanActRatio: Number(
          (metrics.direct.bytes / metrics.reviewedLeanAct.bytes).toFixed(4),
        ),
        directToLeanActTokenRatio: Number(
          (metrics.direct.estimatedTokens / metrics.leanAct.estimatedTokens).toFixed(4),
        ),
        directToReviewedLeanActTokenRatio: Number(
          (metrics.direct.estimatedTokens / metrics.reviewedLeanAct.estimatedTokens).toFixed(4),
        ),
        directToActRatio: Number((metrics.direct.bytes / metrics.act.bytes).toFixed(4)),
        directToReviewedActRatio: Number(
          (metrics.direct.bytes / metrics.reviewedAct.bytes).toFixed(4),
        ),
        directToActTokenRatio: Number(
          (metrics.direct.estimatedTokens / metrics.act.estimatedTokens).toFixed(4),
        ),
        directToReviewedActTokenRatio: Number(
          (metrics.direct.estimatedTokens / metrics.reviewedAct.estimatedTokens).toFixed(4),
        ),
      },
      transcripts: { direct, act, reviewedAct: reviewed, leanAct, reviewedLeanAct },
      received,
    };
  } finally {
    await Promise.all(closers.map((close) => close()));
  }
}
