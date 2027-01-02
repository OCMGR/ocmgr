import { lookupConnector } from '@ocmgr/connectors';
import { ConnectorSetupError, parseSegmentFilter, SourceKind } from '@ocmgr/core';
import type { TenantDb } from '@ocmgr/db';
import {
  ConnectorError,
  classifyError,
  listRoutingRules,
  MissingConnectionInputsError,
  RequestRefusedError,
  ReservedTagError,
  RoutingDestinationError,
  RoutingDestinationNotTeamError,
  runDiscover,
  SinkConnectionError,
} from '@ocmgr/engine';
import { DestinationConfigError, UnpublishedEventRetryError } from '@ocmgr/events';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../../../apps/api/src/app.js';
import { toApiError } from '../../../apps/api/src/errors.js';
import { restText } from '../../../apps/api/src/rest-text.js';
import { boundRoutes } from '../../../apps/api/src/v1/bindings.js';
import { contractRouter } from '../../../apps/api/test/contract-harness.js';
import { toCliError } from '../../cli/src/errors.js';
import { run as runCli } from '../../cli/src/program.js';
import { guidanceText } from '../src/guidance.js';
import { publicError } from '../src/public-error.js';
import { TOOL_DEFINITIONS } from '../src/tools/index.js';

const id = '00000000-0000-4000-8000-000000000001';
const tenant = vi.fn(async () => {
  throw new Error('Unexpected database access');
});
const db = { tenant, keyResolution: async () => [] } as unknown as TenantDb;
const router = () => contractRouter(db);

it('keeps execution IDs to one path segment and rejects reporter-supplied links', () => {
  const callback = TOOL_DEFINITIONS.automation_callback.input;
  const begin = TOOL_DEFINITIONS.start_workflow_run.input;
  const progress = TOOL_DEFINITIONS.report_workflow_progress.input;
  const claim = { action: 'claim', subscription: 'cr_n', delivery: 'rd_1', workflow_id: 'abc' };
  const update = { update_id: 'u1', sequence: 1, state: 'running', steps: [] };
  const start = { subscription: claim.subscription, delivery: claim.delivery };
  function accepts(value: string) {
    const report = { ...update, external_id: value };
    return [
      callback.safeParse({ ...claim, execution_id: value }).success,
      begin.safeParse({ ...start, update: report }).success,
      progress.safeParse({ run_id: id, ...report }).success,
    ];
  }
  expect(accepts('231')).toEqual([true, true, true]);
  expect(accepts('retry_2')).toEqual([false, true, true]);
  for (const value of ['..', '../', '//evil.com', '@', '%2F', '#', '?', '231\n'])
    expect(accepts(value), value).toEqual([false, false, false]);
  const link = 'https://example.org/run';
  expect(callback.safeParse({ ...claim, execution_id: '231', link }).success).toBe(false);
  expect(begin.safeParse({ ...start, link }).success).toBe(false);
  expect(begin.safeParse({ ...start, update: { ...update, link } }).success).toBe(false);
  expect(progress.safeParse({ run_id: id, ...update, link }).success).toBe(false);
});

it('asks for the request body on an empty REST push', async () => {
  const response = await router().request(`/v1/sources/${id}/push`, { method: 'POST' });
  expect(response.status).toBe(400);
  const text = await response.text();
  expect(text).toContain('JSON request body');
  expect(text).not.toContain('as `payload`');
});

describe('contract query validation', () => {
  it.each([true, false])('accepts is_contribution=%s on activity reads', (is_contribution) => {
    const filters = { is_contribution };
    for (const tool of ['list_activity', 'list_busy_threads', 'export_activity'] as const)
      expect(TOOL_DEFINITIONS[tool].input.parse({ filters })).toMatchObject({ filters });
    expect(
      TOOL_DEFINITIONS.get_activity_summary.input.parse({ member_id: id, is_contribution }),
    ).toMatchObject({ is_contribution });
  });

  it.each(['foo', 'pushapi'])('rejects enum source %s across REST, MCP and CLI', async (source) => {
    for (const [path, tool, args, method] of [
      [`/v1/members?source=${source}`, 'search_members', { source }, 'GET'],
      [`/v1/activity?source=${source}`, 'list_activity', { source }, 'GET'],
      [`/v1/activity/threads?source=${source}`, 'list_busy_threads', { source }, 'GET'],
      [`/v1/routing-rules?source=${source}`, 'list_routing_rules', { source }, 'GET'],
      [`/v1/stats?pulse=true&source=${source}`, 'workspace_stats', { pulse: true, source }, 'GET'],
      [
        '/v1/routing-rules',
        'create_routing_rule',
        {
          name: 'invalid enum',
          source,
          destination_connection_id: id,
          destination_channel_id: 'C1',
        },
        'POST',
      ],
      ['/v1/segments', 'create_segment', { name: 'invalid enum', definition: { source } }, 'POST'],
    ] as const) {
      tenant.mockClear();
      const res = await router().request(path, {
        method,
        ...(method === 'POST' ? { body: JSON.stringify(args) } : {}),
      });
      expect(res.status, `${path}: ${await res.clone().text()}`).toBe(400);
      const error = ((await res.json()) as { error: { code: string; message: string } }).error;
      expect(error.code).toBe('USAGE');
      for (const accepted of SourceKind.options) expect(error.message).toContain(accepted);
      expect(tenant).not.toHaveBeenCalled();
      const input = ['search_members', 'list_activity', 'list_busy_threads'].includes(tool)
        ? { filters: args }
        : args;
      const parsed = TOOL_DEFINITIONS[tool].input.safeParse(input);
      expect(parsed.success).toBe(false);
      if (parsed.success) throw new Error('Expected invalid enum');
      expect(publicError(parsed.error).code).toBe('USAGE');
      expect(toCliError(parsed.error)).toMatchObject({ code: 'USAGE', exitCode: 2 });
      for (const accepted of SourceKind.options) {
        expect(publicError(parsed.error).message).toContain(accepted);
        expect(toCliError(parsed.error).message).toContain(accepted);
      }
    }
    // Trees share the engine parser, including CLI JSON filters. Unlike a
    // scalar tool field, their full validation runs while resolving references.
    for (const filter of [
      { field: 'contact.sources', op: 'any_of', value: ['github', source] },
      { field: 'activity.count', op: 'gte', value: 1, where: { source } },
    ]) {
      let error: unknown;
      try {
        parseSegmentFilter(filter);
      } catch (caught) {
        error = caught;
      }
      expect(toApiError(error).status).toBe(400);
      expect(publicError(error).code).toBe('USAGE');
      expect(toCliError(error)).toMatchObject({ code: 'USAGE', exitCode: 2 });
      for (const accepted of SourceKind.options)
        expect(publicError(error).message).toContain(accepted);
    }
  });
  it.each([
    ['/v1/review?status=foo', 'open'],
    [`/v1/members/${id}/review?status=foo`, 'skipped'],
    ['/v1/routing-deliveries?status=foo', 'pending'],
    ['/v1/inbound?status=foo', 'received'],
    ['/v1/audit?actor_type=foo', 'operator'],
    ['/v1/links?created_by=foo', 'import'],
  ])('rejects other enum filters at %s', async (path, accepted) => {
    tenant.mockClear();
    const res = await router().request(path);
    expect(res.status).toBe(400);
    const error = ((await res.json()) as { error: { code: string; message: string } }).error;
    expect(error.code).toBe('USAGE');
    expect(error.message).toContain(accepted);
    expect(tenant).not.toHaveBeenCalled();
  });
  it.each([
    ['/v1/members?tgas=team', 'tgas', 'tags'],
    ['/v1/judgments?identity_a=x', 'identity_a', 'pair'],
    ['/v1/activity?needsReply=true', 'needsReply', 'needs_reply'],
    ['/v1/activity?connectionId=x', 'connectionId', 'source'],
    ['/v1/activity?connection_id=x', 'connection_id', 'source'],
    ['/v1/activity?activity=', 'activity', 'type'],
    ['/v1/routing-deliveries?member=x', 'member', 'member_id'],
    ['/v1/members/x/avatar?typo=1', 'typo', 'identity'],
  ])('rejects %s before touching data', async (path, bad, accepted) => {
    tenant.mockClear();
    const res = await router().request(path);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('USAGE');
    expect(body.error.message).toContain(bad);
    expect(body.error.message).toContain(accepted);
    if (bad === 'needsReply') expect(body.error.message).toContain('did you mean needs_reply');
    expect(tenant).not.toHaveBeenCalled();
  });
  it('refuses query dry runs on writes instead of performing the write', async () => {
    const res = await router().request('/v1/routing-rules?dry_run=true', {
      method: 'POST',
      body: '{}',
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('dry_run');
  });
  it('MCP rejects the same unknown inputs', () => {
    for (const [tool, input] of [
      [TOOL_DEFINITIONS.list_activity, { needsReply: true }],
      [TOOL_DEFINITIONS.list_activity, { connection_id: id }],
      [TOOL_DEFINITIONS.search_members, { tgas: 'team' }],
    ] as const)
      expect(tool.input.safeParse(input).success).toBe(false);
  });
  it('rejects unknown routing source values on the shared layer and REST', async () => {
    await expect(listRoutingRules({} as never, { source: 'nonsense' as never })).rejects.toThrow();
    const res = await router().request('/v1/routing-rules?source=nonsense');
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('USAGE');
  });
});

it('a logo is bounded base64, or null, and is never read as a data URL', () => {
  const input = TOOL_DEFINITIONS.set_workspace_settings.input;
  const largest = Buffer.alloc(8 * 1024 * 1024).toString('base64');
  expect(input.safeParse({ logo: largest }).success).toBe(true);
  expect(input.safeParse({ logo: `${largest}AAAA` }).success).toBe(false);
  expect(input.safeParse({ logo: null }).success).toBe(true);
  for (const logo of ['', 'data:image/png;base64,AAAA', 'AA AA', 'https://example.com/a.png'])
    expect(input.safeParse({ logo }).success).toBe(false);
});

it('settings accept GET spellings, retain aliases, and reject conflicts', () => {
  const input = TOOL_DEFINITIONS.set_workspace_settings.input;
  expect(
    input.parse({
      teamDomains: ['example.com'],
      replySlaHours: 8,
      judgmentEnabled: false,
      eventsIncludePersonalData: true,
      enrichmentCaps: {},
    }),
  ).toMatchObject({
    team_domains: ['example.com'],
    reply_sla_hours: 8,
    judgment: { enabled: false },
    events_include_personal_data: true,
    enrichment_caps: {},
  });
  expect(input.parse({ team_domains: [], judgment: { enabled: true } })).toMatchObject({
    team_domains: [],
    judgment: { enabled: true },
  });
  expect(() => input.parse({ judgmentEnabled: true, judgment: { enabled: false } })).toThrow(
    /must agree/,
  );
  expect(() => input.parse({ teamDomains: [], team_domains: ['example.com'] })).toThrow(
    /must agree/,
  );
});

it('all POST delete capabilities also have DELETE with the same handler and schema', () => {
  const routes = boundRoutes();
  for (const post of routes.filter((r) => r.method === 'POST' && r.path.endsWith('/delete'))) {
    const del = routes.find((r) => r.method === 'DELETE' && r.path === post.path.slice(0, -7));
    expect(del?.definition).toBe(post.definition);
    expect(del?.alias).toBe(true);
  }
});

it('caller setup errors keep their explanation and operator configuration remains 500', () => {
  for (const error of [
    new ConnectorSetupError('Missing token'),
    new ConnectorError('slack', 'discover', new ConnectorSetupError('Missing token')),
    new RoutingDestinationError(id, 'Use a Slack Web API connection'),
    new RoutingDestinationNotTeamError('U1', false),
    new SinkConnectionError('Wrong connector'),
  ]) {
    expect(classifyError(error).code).toBe('USAGE');
    expect(publicError(error).code).toBe('USAGE');
    expect(toApiError(error).status).toBe(400);
  }
  expect(
    toApiError(new ConnectorError('slack', 'discover', new ConnectorSetupError('Missing token')))
      .message,
  ).toBe('Missing token');
  expect(toApiError(new RequestRefusedError('CONFIG', 'Server configuration missing')).status).toBe(
    500,
  );
  expect(toApiError(new MissingConnectionInputsError(['apiKey'])).body.error).toMatchObject({
    code: 'USAGE',
    details: { missing: ['apiKey'] },
    hint: expect.stringContaining('PATCH /v1/connections/{id}'),
  });
});

it('discovery names missing Slack and Typeform authorization before provider access', async () => {
  for (const kind of ['slack', 'piece:typeform']) {
    const connector = lookupConnector(kind);
    if (!connector) throw new Error(kind);
    await expect(runDiscover({ id, kind, config: {} }, connector, {})).rejects.toThrow(
      /Missing connection inputs:.*(token|authorization)/,
    );
  }
});

it('guidance uses each caller surface without losing the corrective argument', () => {
  const text =
    'Use update_connection credentials.token, then verify_connection. See docs/events.md.';
  expect(restText(text)).toContain('PATCH /v1/connections/{id} credentials.token');
  expect(guidanceText(text, 'cli')).toContain('ocmgr connection update');
  expect(guidanceText(text, 'mcp')).toContain('update_connection');
  expect(restText(text)).not.toMatch(/docs\/events\.md|update_connection|ocmgr\.help/);
  expect(restText('Unpin with update_report pinned: false')).toContain(
    'PATCH /v1/reports/{id} pinned: false',
  );
  const replayHint = toApiError(
    new UnpublishedEventRetryError(id, new Date('2026-11-08T00:00:00.000Z')),
  ).hint;
  expect(replayHint).toBe(
    'Preview recorded history with POST /v1/events/publish and {"since":"2026-11-08T00:00:00.000Z","dry_run":true}, then send it with "dry_run":false (admin).',
  );
  expect(replayHint).not.toContain('--');
  const error = TOOL_DEFINITIONS.create_tag.input.safeParse({ name: 'x', typo: true });
  if (error.success) throw new Error('expected invalid input');
  expect(toApiError(error.error).message).not.toContain('ocmgr.help');
});

it.each([
  ['`ocmgr reports update report-id --unpin`', '`PATCH /v1/reports/{id}` with `pinned: false`'],
  [
    '`ocmgr connection update connection-id --secret-file token.json`',
    '`PATCH /v1/connections/{id}` with `credentials.token`',
  ],
])('REST error rendering preserves corrective arguments in %s', (command, correction) => {
  const error = new RequestRefusedError('USAGE', `Try ${command}.`, `Fix it with ${command}.`);
  expect(toApiError(error).body.error).toEqual({
    code: 'USAGE',
    message: `Try ${correction}.`,
    hint: `Fix it with ${correction}.`,
  });
  // Hosted MCP keeps its own tool vocabulary when no HTTP renderer is supplied.
  expect(publicError(error).hint).toContain(
    command.includes('reports') ? 'update_report' : 'update_connection',
  );
});

it('health, errors and OpenAPI identify the same build; compat misses keep their envelopes', async () => {
  const app = createApp({ db });
  const health = await app.request('/healthz');
  const version = ((await health.json()) as { version: string }).version;
  expect(version).toBeTruthy();
  expect(health.headers.get('X-OCMGR-Version')).toBe(version);
  const doc = await app.request('/openapi.json');
  expect(((await doc.json()) as { info: { version: string } }).info.version).toBe(version);
  const missing = await app.request('/missing');
  expect(missing.headers.get('X-OCMGR-Version')).toBe(version);
});

it('disconnecting an unknown agent is NOT_FOUND on the shared tool', async () => {
  await expect(
    TOOL_DEFINITIONS.disconnect_agent.handler(
      {
        adminEnabled: true,
        workspaceAccess: { disconnect: async () => ({ revoked: 0 }) },
      } as never,
      { client_id: 'missing', user_id: id },
    ),
  ).rejects.toMatchObject({ code: 'NOT_FOUND' });
});

it('gives the CLI team hint only for a reserved tag', () => {
  const hint =
    'Settings are config.url and config.instructions; the token goes in credentials.token.';
  const error = new DestinationConfigError(
    'A Claude routine has no setting named config.untag_member.',
    hint,
  );
  expect(toCliError(error).hint).toBe(hint);
  expect(toCliError(new ReservedTagError('team', 'deleted')).hint).toContain('ocmgr tags remove');
});

it('names the routine token in the destination update file', async () => {
  const rotation = TOOL_DEFINITIONS.rotate_destination_secret.handler(
    { adminEnabled: true, surface: 'cli' } as never,
    { id: 'cr_example' },
  );
  await expect(rotation.catch(toCliError)).resolves.toMatchObject({
    hint: 'Replace credentials.token using ocmgr events destination update <id> --file <path>.',
  });
});

it('CLI rejects unknown flags with USAGE before loading a command', async () => {
  let stderr = '';
  const code = await runCli(['activity', '--needsReply', '--json'], {
    stdout: () => {},
    stderr: (text) => {
      stderr += text;
    },
  });
  expect(code).toBe(2);
  expect(JSON.parse(stderr).error.code, stderr).toBe('USAGE');
  expect(stderr).toContain('--needsReply');
});

it.each(['foo', 'pushapi'])(
  'CLI rejects source %s before connecting to Postgres',
  async (source) => {
    for (const command of [
      ['members', 'search'],
      ['routing', 'rule', 'list'],
      ['activity'],
      ['activity', 'threads'],
      ['export'],
    ]) {
      let stderr = '';
      const code = await runCli([...command, '--source', source, '--workspace', id, '--json'], {
        stdout: () => {},
        stderr: (text) => {
          stderr += text;
        },
      });
      expect(code, stderr).toBe(2);
      expect(JSON.parse(stderr).error.code).toBe('USAGE');
      for (const accepted of SourceKind.options) expect(stderr).toContain(accepted);
    }
  },
);

it.each([
  [['review', 'list', '--status', 'foo'], 'open'],
  [['inbound', 'list', '--status', 'foo'], 'received'],
  [['routing', 'deliveries', '--status', 'foo'], 'pending'],
  [['audit', 'list', '--actor-type', 'foo'], 'operator'],
  [['merge', 'list', '--created-by', 'foo'], 'import'],
] as const)('CLI rejects enum flags %j before workspace lookup', async (args, accepted) => {
  let stderr = '';
  const code = await runCli([...args, '--workspace', id, '--json'], {
    stdout: () => {},
    stderr: (text) => {
      stderr += text;
    },
  });
  expect(code, stderr).toBe(2);
  expect(JSON.parse(stderr).error.code, stderr).toBe('USAGE');
  expect(stderr).toContain(accepted);
});

it('required destination credentials fail locally before an external write', async () => {
  const { createOutpostClient } = await import('@ocmgr/events');
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    if (!String(input instanceof Request ? input.url : input).endsWith('/destination-types'))
      throw new Error('Unexpected delivery service mutation');
    return Response.json([
      {
        type: 'hookdeck',
        label: 'Hookdeck',
        config_fields: [],
        credential_fields: [{ key: 'token', type: 'text', required: true, sensitive: true }],
      },
    ]);
  });
  try {
    const client = createOutpostClient({ url: 'http://localhost:9999', apiKey: 'test-only' });
    const error = await client
      .createDestination('workspace', { type: 'hookdeck', topics: ['member.created'], config: {} })
      .catch((e: unknown) => e);
    expect(toApiError(error)).toMatchObject({
      code: 'USAGE',
      status: 400,
      message: expect.stringMatching(/credentials.*token/),
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  } finally {
    fetcher.mockRestore();
  }
});

it('keeps an explicitly terminal recovery command intact on remote surfaces', () => {
  const hint = 'Run `ocmgr workspace create --from <workspace> --owner-email <you>` at a terminal.';
  expect(guidanceText(hint, 'rest')).toBe(hint);
  expect(guidanceText(hint, 'mcp')).toBe(hint);
});

describe('capped member output contract', () => {
  it('requires the cap flag and retains optional aggregate metadata', () => {
    const page = {
      members: [],
      total: 10000,
      totalCapped: true,
      limit: 1,
      sort: 'last_seen',
      estimatedTotal: 553214,
      estimatedAt: '2026-12-11T20:00:00.000Z',
    };
    expect(TOOL_DEFINITIONS.search_members.output.parse(page)).toEqual(page);
    const { totalCapped: _flag, ...missing } = page;
    expect(TOOL_DEFINITIONS.search_members.output.safeParse(missing).success).toBe(false);
    expect(TOOL_DEFINITIONS.search_members.input.safeParse({ totalCapForTest: 5 }).success).toBe(
      false,
    );
  });
});

it('keeps the spelling of a request parameter that shares its name with a tool', () => {
  const text = 'segment_status needs segment. Accepted parameters: segment, segment_status, sort.';
  expect(guidanceText(text, 'rest')).toBe(text);
  expect(guidanceText(text, 'cli')).toBe(text);

  // No other parameter may collide with a tool name unnoticed.
  const tools = new Set(Object.keys(TOOL_DEFINITIONS));
  const collisions = new Set<string>();
  for (const tool of Object.values(TOOL_DEFINITIONS)) {
    const shape = (tool.input as { shape?: Record<string, unknown> }).shape ?? {};
    for (const name of Object.keys(shape)) if (tools.has(name)) collisions.add(name);
  }
  for (const name of collisions) expect(guidanceText(name, 'rest')).toBe(name);
  expect(collisions).toContain('segment_status');
});
