/**
 * Datum's MCP Apps chart view: `run_report` is listed in compact discovery
 * with `_meta.ui.resourceUri`, the view is a readable `ui://` resource, and a
 * chart report's result carries Datum's own light and dark SVG renders in
 * `_meta` (kept out of model context by MCP Apps hosts) with a note telling
 * the agent not to redraw it. No database: `reportRun` is stubbed.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { describe, expect, it } from 'vitest';
import {
  CHART_APP_MIME_TYPE,
  CHART_APP_URI,
  CHART_META_KEY,
  CHART_SHOWN_NOTE,
} from '../src/chart-app.js';
import type { ToolContext } from '../src/context.js';
import { createMcpServer, type McpServerOptions } from '../src/server.js';
import { ESSENTIAL_READS } from '../src/tool-list.js';

const REPORT_ID = '00000000-0000-4000-8000-0000000000aa';

function report(chart: Record<string, unknown> | null) {
  return {
    id: REPORT_ID,
    name: 'Activity by source',
    description: 'Contributions per source.',
    sql: 'select 1',
    params: {},
    chart,
    pinned: false,
    default_key: null,
    created_by: 'system',
    starred: false,
    tags: [],
    via_agent: false,
    created_by_label: 'Datum',
    chart_type: chart ? 'Bar chart' : 'Table',
    updated_at: '2026-12-04T00:00:00.000Z',
  };
}

const BAR = {
  data: { name: 'rows' },
  mark: 'bar',
  encoding: {
    x: { field: 'source', type: 'nominal' },
    y: { field: 'n', type: 'quantitative' },
  },
};

function reportContext(
  chart: Record<string, unknown> | null,
  extra: Partial<ToolContext> = {},
): ToolContext {
  return {
    workspaceId: '00000000-0000-4000-8000-000000000000',
    actor: { type: 'system' },
    writeEnabled: false,
    adminEnabled: false,
    run: async () => {
      throw new Error('No database');
    },
    reportRun: async (input) => ({
      rows: [
        { source: 'slack', n: 3 },
        { source: 'github', n: 5 },
      ],
      columns: [
        { name: 'source', type: 'text' },
        { name: 'n', type: 'int4' },
      ],
      truncated: false,
      duration_ms: 1,
      sql: 'select 1',
      report: report(chart),
      caption: report(chart).description,
      format: input.format ?? 'json',
    }),
    ...extra,
  };
}

async function call(
  chart: Record<string, unknown> | null,
  args: Record<string, unknown>,
  extra: Partial<ToolContext> = {},
  options: McpServerOptions = {},
  apps = true,
) {
  const server = createMcpServer(reportContext(chart, extra), options);
  const client = new Client(
    { name: 'chart-app-test', version: '1' },
    {
      capabilities: apps
        ? { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: [CHART_APP_MIME_TYPE] } } }
        : {},
    },
  );
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  try {
    const listed = (await client.listTools()).tools;
    const resource = await client.readResource({ uri: CHART_APP_URI });
    const result = await client.callTool({
      name: 'run_report',
      arguments: { id: REPORT_ID, ...args },
    });
    return { listed, resource, result };
  } finally {
    await client.close();
    await server.close();
  }
}

// A real call can render both themes in separate bounded Vega workers.
describe('MCP Apps chart view', { timeout: 30_000 }, () => {
  it('lists run_report as an essential read pointing at the view resource', async () => {
    expect(ESSENTIAL_READS).toContain('run_report');
    const { listed, resource } = await call(null, {}, {}, { hostedScopes: ['read'] });
    const run = listed.find((t) => t.name === 'run_report');
    expect(run?._meta).toEqual({ ui: { resourceUri: CHART_APP_URI } });
    for (const tool of listed.filter((t) => t.name !== 'run_report'))
      expect(tool._meta?.ui).toBeUndefined();
    const [content] = resource.contents;
    expect(content?.mimeType).toBe(CHART_APP_MIME_TYPE);
    const html = content && 'text' in content ? content.text : '';
    expect(html).toMatch(/^<!DOCTYPE html>/);
    for (const method of [
      'ui/initialize',
      'ui/notifications/initialized',
      'ui/notifications/tool-result',
      'ui/notifications/size-changed',
    ])
      expect(html).toContain(method);
    // Self-contained: the host's default CSP allows no network.
    expect(html).not.toMatch(/<script[^>]+src=|https?:\/\//);
  });

  it("attaches Datum's light and dark renders to _meta, outside the model's content", async () => {
    const { result } = await call(BAR, { format: 'vega' });
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    const meta = (result._meta as Record<string, { svg: Record<string, string> }>)[CHART_META_KEY];
    expect(meta?.svg.light).toMatch(/^<svg[^>]*viewBox="0 0 800 450"/);
    expect(meta?.svg.dark).toMatch(/^<svg/);
    expect(meta?.svg.light).not.toEqual(meta?.svg.dark);
    expect(JSON.stringify(result.structuredContent)).not.toContain('<svg');
    const texts = (result.content as { type: string; text?: string }[])
      .filter((c) => c.type === 'text')
      .map((c) => c.text ?? '');
    expect(texts.join('\n')).not.toContain('<svg');
    expect(texts).toContain(CHART_SHOWN_NOTE);
  });

  it('captions both themes from the run, not the saved description', async () => {
    const caption = '2026-09-21 to 2026-12-14 (exclusive), UTC. Run caption.';
    const base = reportContext(BAR);
    const { result } = await call(
      BAR,
      { format: 'vega' },
      {
        reportRun: async (input) =>
          ({
            ...(await base.reportRun?.(input)),
            caption,
          }) as Awaited<ReturnType<NonNullable<ToolContext['reportRun']>>>,
      },
    );
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      caption,
      report: { description: 'Contributions per source.' },
    });
    const meta = (result._meta as Record<string, { svg: Record<string, string> }>)[CHART_META_KEY];
    for (const svg of [meta?.svg.light, meta?.svg.dark]) {
      expect(svg).toContain('2026-09-21');
      expect(svg).not.toContain('Contributions per source.');
    }
  });

  it('delivers a PNG and the structured report in one call without Apps', async () => {
    const { listed, result } = await call(BAR, {}, {}, {}, false);
    expect(listed.find((t) => t.name === 'run_report')).not.toHaveProperty('_meta');
    expect(result.structuredContent).toMatchObject({
      format: 'json',
      rows: [{ source: 'slack' }, { source: 'github' }],
    });
    expect(result.content).toContainEqual({
      type: 'image',
      mimeType: 'image/png',
      data: expect.stringMatching(/^iVBORw0KGgo/),
    });
    expect(result._meta).toBeUndefined();
  });

  it('returns both presentations with compact geometry on a stateless request', async () => {
    const server = createMcpServer(reportContext(BAR), { hostedScopes: ['read'] });
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    await server.connect(transport);
    try {
      const response = await transport.handleRequest(
        new Request('http://localhost/mcp', {
          method: 'POST',
          headers: {
            accept: 'application/json, text/event-stream',
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
              name: 'run_report',
              arguments: { id: REPORT_ID, compact: true, theme: 'dark' },
            },
          }),
        }),
      );
      expect(response.status).toBe(200);
      const compactSvg = expect.stringMatching(/^<svg(?![\s\S]*Generated )/);
      expect(await response.json()).toMatchObject({
        result: {
          structuredContent: { rows: [{ source: 'slack' }, { source: 'github' }] },
          content: expect.arrayContaining([
            { type: 'image', mimeType: 'image/png', data: expect.stringMatching(/^iVBORw0KGgo/) },
          ]),
          _meta: { [CHART_META_KEY]: { svg: { light: compactSvg, dark: compactSvg } } },
        },
      });
    } finally {
      await server.close();
    }
  });

  it('adds nothing for a table report', async () => {
    const { result } = await call(null, {});
    expect(result._meta?.[CHART_META_KEY]).toBeUndefined();
    expect(JSON.stringify(result.content)).not.toContain(CHART_SHOWN_NOTE);
  });

  it.each(['masked', 'pseudonymous'] as const)(
    'renders no image or metadata under %s privacy',
    async (mode) => {
      const { result } = await call(
        BAR,
        {},
        {
          agentChannel: true,
          agentPrivacy: { mode: Promise.resolve(mode) },
        },
      );
      expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
      expect(result.content).not.toContainEqual(expect.objectContaining({ type: 'image' }));
      expect(result._meta?.[CHART_META_KEY]).toBeUndefined();
      expect(JSON.stringify(result.content)).not.toContain(CHART_SHOWN_NOTE);
    },
  );
});
