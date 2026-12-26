import { schema } from '@ocmgr/db';
import { createSegment } from '@ocmgr/engine';
import pg from 'pg';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { run } from '../src/program.js';

const id = '00000000-0000-4000-8000-000000000001';
const sink = {
  id,
  subject: 'member',
  verifiedAt: new Date(),
  lastTestAt: null as Date | null,
  filter: {},
};
// What the control plane sent, or nothing: a self-hosted instance has no row.
let hosting: object[] = [];
const tx = {
  insert: () => ({
    values: (values: object) => ({
      returning: () => [{ ...values, id, createdAt: new Date() }],
    }),
  }),
  select: () => ({
    from: (table: unknown) => ({
      limit: () => hosting,
      where: () => (table === schema.sinks ? { limit: () => [sink] } : [{ id, status: 'active' }]),
    }),
  }),
};

vi.mock('../src/workspace-selection.js', () => ({ validateSelectedWorkspace: async () => {} }));
vi.mock('../src/context.js', async (original) => ({
  ...(await original<typeof import('../src/context.js')>()),
  openHandles: () => ({
    db: { tenant: async (_ws: string, fn: (tx: object) => unknown) => fn(tx) },
    close: async () => {},
  }),
}));
vi.mock('@ocmgr/engine', async (original) => ({
  ...(await original<typeof import('@ocmgr/engine')>()),
  createSegment: vi.fn(async () => ({ id, created: true })),
  segmentStatus: async () => ({ id }),
  createConnection: async () => ({ id, config: {} }),
  readCredentials: async () => ({}),
  getRoutingRule: async () => ({ enabled: false }),
  updateRoutingRule: async (_tx: unknown, input: object) => input,
}));

beforeEach(() => {
  vi.stubEnv('OCMGR_WORKSPACE', id);
  vi.stubEnv('DATABASE_URL', 'postgres://nobody@127.0.0.1:1/nothing');
});
afterEach(() => {
  sink.lastTestAt = null;
  hosting = [];
  process.exitCode = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function preview(...args: string[]) {
  const out = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const err = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const exit = await run([...args, '--json', '--dry-run']);
  const stdout = out.mock.calls.map(([text]) => text).join('');
  return {
    exit,
    data: stdout ? JSON.parse(stdout) : undefined,
    err: err.mock.calls.map(([text]) => text).join(''),
  };
}

it.each([
  ['admin', 'user', 'list'],
  ['admin', 'agent', 'list'],
  ['admin', 'agent', 'disconnect', '--client-id', 'client', '--user-id', id],
  ['idp', 'client', 'list'],
  ['idp', 'trust', 'list'],
  ['sso', 'domain', 'list'],
  ['sso', 'provider', 'show'],
  ['sso', 'scim', 'status'],
])('%s %s %s only reads auth rows', async (...args) => {
  vi.stubEnv('OCMGR_AUTH_SECRET', 'a'.repeat(48));
  vi.stubEnv('OCMGR_PUBLIC_URL', 'http://localhost:3000');
  const query = vi.spyOn(pg.Pool.prototype, 'query').mockResolvedValue({ rows: [] } as never);
  const result = await preview(...args);
  expect(result.exit, result.err).toBe(args[2] === 'disconnect' ? 3 : 0);
  expect(query).toHaveBeenCalled();
  const text = (sql: string | pg.QueryConfig) => (typeof sql === 'string' ? sql : sql.text);
  for (const [statement] of query.mock.calls) expect(text(statement)).toMatch(/^select /i);
});

it('saves the instant the date flag names for a segment', async () => {
  const result = await preview('segments', 'create', 'Recent', '--seen-since', '0001-06');
  expect(result.exit, result.err).toBe(0);
  expect(createSegment).toHaveBeenCalledWith(
    tx,
    expect.objectContaining({
      definition: { activeSince: '0001-06-01T00:00:00.000Z' },
    }),
  );
});

it('shows the stored feedback without an id or timestamp', async () => {
  const result = await preview(
    'feedback',
    'send',
    'For ada@example.com',
    '--type',
    'bug',
    '--impact',
    'minor',
    '--agent-name',
    'ada@example.com',
  );
  expect(result.exit, result.err).toBe(0);
  expect(result.data.wouldSend).toMatchObject({
    message: 'For a***@example.com',
    agentName: 'a***@example.com',
    surface: 'cli',
  });
  expect(result.data.wouldSend).not.toHaveProperty('id');
  expect(result.data.wouldSend).not.toHaveProperty('createdAt');
  expect(JSON.stringify(result.data)).not.toContain('ada@example.com');
});

it('refuses a sink test while the hosted subscription is paused', async () => {
  vi.stubEnv('OCMGR_HOSTED', '1');
  hosting = [
    {
      status: 'canceled',
      readOnlyAt: new Date(0),
      pausedAt: new Date(0),
      manageUrl: null,
      sentAt: new Date(0),
    },
  ];
  const result = await preview('sink', 'test', id, id);
  expect(result.err).toContain('subscription');
});

it('refuses a sink test during its cooldown', async () => {
  sink.lastTestAt = new Date();
  const result = await preview('sink', 'test', id, id);
  expect(result.err).toContain('less than 60 seconds');
});

it('can preview an eligible sink without claiming the cooldown', async () => {
  sink.lastTestAt = new Date(Date.now() - 60000);
  const result = await preview('sink', 'test', id, id);
  expect(result.exit, result.err).toBe(0);
  expect(result.data).toEqual({ dryRun: true, sinkId: id, subjectKind: 'member', memberId: id });
});

it('clears routing overrides on update', async () => {
  const result = await preview(
    'routing',
    'rule',
    'update',
    id,
    '--template',
    '',
    '--user-name',
    '',
    '--channel-name',
    '',
    '--event-types',
    '',
  );
  expect(result.exit, result.err).toBe(0);
  expect(result.data).toMatchObject({
    template: null,
    destinationUserName: '',
    destinationChannelName: '',
    eventTypes: [],
  });
});

it.each(['access_token', 'refresh_token', 'accessToken', 'token', 'botToken'])(
  'checks Slack credential %s without reporting its value',
  async (name) => {
    const result = await preview(
      'connection',
      'create',
      '--kind',
      'slack',
      '--secret',
      `${name}=private-value`,
    );
    expect(result.exit, result.err).toBe(0);
    if (name === 'botToken') expect(result.err).toContain('slack has no credential named botToken');
    else expect(result.err).not.toContain('warning');
    expect(result.err + JSON.stringify(result.data)).not.toContain('private-value');
  },
);
