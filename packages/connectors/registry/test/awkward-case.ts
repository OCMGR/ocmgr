import { commonRoomRestSource } from '@ocmgr/engine';
import { createApollo } from '@ocmgr/enrichment-apollo';
import { createMcp, McpConfig } from '@ocmgr/enrichment-mcp';
import { createPdl } from '@ocmgr/enrichment-pdl';
import {
  slackWorkflowsConnector as slack,
  tightknitConnector as tk,
} from '../src/community-outcomes.js';
import { teamsConnector } from '../src/teams.js';
import { type Case, collect, context, now, page, transport } from './awkward.js';

// These three registry connectors use fetchForKind directly. The suite binds it
// to this transport and runs scenarios serially.
export const registryTransport: { fetch: typeof fetch } = {
  fetch: async () => {
    throw Error('Unexpected network request');
  },
};
const teamId = '12345678-1234-4000-9000-123456789013';
export default [
  {
    kind: 'teams',
    name: true,
    spelling: true,
    profileOnly: 'Microsoft Graph roster contains no activity dates',
    read({ rows, size }) {
      const members = rows.map((r) => ({
        userId: `${r.upper ? 'ABCDEF' : 'abcdef'}12-1234-4000-9000-123456789${r.author}`,
        displayName: r.name,
        email: `${r.author}@example.org`,
        roles: [],
      }));
      registryTransport.fetch = transport((u) => {
        const n = Number(u.searchParams.get('page') ?? 1);
        return {
          value: page(members, size, n),
          ...(n * size < rows.length
            ? { '@odata.nextLink': `${u.origin + u.pathname}?page=${n + 1}` }
            : {}),
        };
      });
      return collect(
        teamsConnector,
        context(
          { tenantId: '12345678-1234-4000-9000-123456789012', teamId },
          { access_token: 'fixture' },
        ),
      );
    },
  },
  {
    kind: 'tightknit',
    stop: {
      reason: 'A malformed log must not advance the creation window',
      error: /Unexpected community activity response/,
      inputs: ['impossible', 'missing', 'blank'],
    },
    name: true,
    fallback: true,
    limits: [320],
    read({ rows, size }) {
      const logs = rows.map((r) => ({
        id: `alog_SAMPLE000${r.id}`,
        type: 'milestone.completed',
        created_at: now,
        occurred_at: r.time,
        initiator_id: `prof_SAMPLE000${r.author}`,
        initiator: { id: `prof_SAMPLE000${r.author}`, display_name: r.name, name: r.fallback },
      }));
      registryTransport.fetch = transport((u) => {
        if (u.pathname.endsWith('/api_key')) return { community_name: 'Community' };
        const n = Number(u.searchParams.get('starting_after') ?? 1);
        const list = u.pathname.endsWith('/activity_logs') ? logs : [];
        return {
          object: 'list',
          data: page(list, size, n),
          ...(n * size < list.length ? { next_cursor: String(n + 1) } : {}),
        };
      });
      return collect(
        tk,
        context(tk.configSchema.parse({ communityName: 'Community' }), { apiKey: 'key' }),
      );
    },
  },
  {
    kind: 'slack-workflows',
    stop: {
      reason: 'Slack execution logs require integer microseconds before checkpointing',
      error: /Unexpected community activity response/,
      inputs: ['impossible', 'missing', 'blank'],
    },
    read({ rows, size }) {
      const config = slack.configSchema.parse({
        teamId: 'T12345',
        appId: 'A12345',
        workflowId: 'Wf12345',
      });
      const logs = rows.map((r) => ({
        trace_id: `Tr12345${r.id}`,
        created: r.micros,
        event_type: 'workflow_execution_result',
        component_id: config.workflowId,
        source: 'slack',
        component_type: 'workflows',
        payload: { exec_outcome: 'Success' },
      }));
      registryTransport.fetch = transport((u) => {
        const n = Number(u.searchParams.get('cursor') ?? 1);
        return {
          ok: true,
          activities: page(logs, size, n),
          response_metadata: { next_cursor: n * size < logs.length ? String(n + 1) : '' },
        };
      });
      const ctx = context(config, { serviceToken: 'service' });
      ctx.now = () => '2026-02-20T12:00:00.000Z';
      return collect(slack, ctx);
    },
  },
  {
    kind: 'commonroom',
    name: true,
    title: true,
    async read({ rows, size }) {
      // Registry backfill always refuses. This is the last database-free boundary
      // before staging and reconciliation. Preserve the actual migration pages.
      const source = commonRoomRestSource({
        token: 'key',
        now: () => new Date(now),
        fetch: transport((u) => {
          const n = Number(u.searchParams.get('cursor') ?? 1);
          return {
            success: true,
            data: page(rows, size, n).map((r) => ({
              id: r.id,
              contactId: r.author,
              fullName: r.name,
              job_title: r.title,
              activityTime: r.time,
              type: 'message',
              url: r.url,
            })),
            meta: { nextCursor: n * size < rows.length ? String(n + 1) : null },
          };
        }),
      });
      const migration = [];
      let cursor: string | null = null;
      do {
        if (migration.length >= 100) throw Error('Common Room page limit');
        const result = await source.page('activities', cursor);
        migration.push(result);
        cursor = result.nextCursor;
      } while (cursor !== null);
      return { walk: [], hook: [], errors: [], migration };
    },
  },
  {
    kind: 'enrichment',
    async read({ rows }) {
      const key = { kind: 'email' as const, value: 'member@example.org' };
      const enrichment: Record<string, unknown> = {};
      for (const r of rows) {
        enrichment.apollo = await createApollo({
          fetch: transport(() => ({
            person: {
              title: r.title,
              organization_name: r.name,
              organization: { name: r.fallback },
              linkedin_url: r.url,
            },
          })),
        }).lookup(key, 'key');
        enrichment.pdl = await createPdl({
          fetch: transport(() => ({
            status: 200,
            data: { job_title: r.title, job_company_name: r.name, linkedin_url: r.url },
          })),
        }).lookup(key, 'key');
        enrichment.mcp = await createMcp(
          McpConfig.parse({
            url: 'https://provider.example/mcp',
            tool: 'lookup',
            argument: 'key',
            keyKinds: ['email'],
            mapping: 'mcp-example',
            costRank: 0,
          }),
          {
            fetch: async (_, init) => {
              const rpc = JSON.parse(String(init?.body));
              if (rpc.method.startsWith('notifications/'))
                return new Response(null, { status: 202 });
              const result =
                rpc.method === 'initialize'
                  ? {
                      protocolVersion: rpc.params.protocolVersion,
                      capabilities: { tools: {} },
                      serverInfo: { name: 'fixture', version: '1' },
                    }
                  : {
                      content: [],
                      structuredContent: {
                        result: { email: key.value, name: r.name, title: r.title, url: r.url },
                      },
                    };
              return Response.json({ jsonrpc: '2.0', id: rpc.id, result });
            },
          },
        ).lookup(key, 'key');
      }
      return { walk: [], hook: [], errors: [], enrichment };
    },
  },
] satisfies Case[];
