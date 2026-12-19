import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('../src/context.js', async (original) => ({
  ...(await original<typeof import('../src/context.js')>()),
  openHandles: () => ({
    db: { tenant: async (_ws: string, fn: (tx: object) => unknown) => fn({}) },
    close: async () => {},
  }),
}));
vi.mock('../src/worker.js', () => ({
  createRelabelRouter: () => ({ close: async () => {}, activityTagged: vi.fn() }),
}));
vi.mock('@ocmgr/engine', async (original) => ({
  ...(await original<typeof import('@ocmgr/engine')>()),
  tagActivity: vi.fn(async (_tx, input) => ({ eventId: input.eventId, changed: true, tagId: ID })),
  createSegment: vi.fn(async () => ({ id: ID, created: false })),
  segmentStatus: vi.fn(async () => ({ id: ID, name: 'Existing', definition: {} })),
  segmentFieldCatalogue: vi.fn(async () => ({
    fields: [{ group: 'organisation', id: 'organisation.name' }],
    activityTypes: [{ source: 'generic', types: ['talk'] }],
  })),
  createRoutingRule: vi.fn(async () => ({ id: ID })),
  listReports: vi.fn(async () => ({
    reports: [
      {
        id: ID,
        name: 'Report',
        chart_type: 'Bar chart',
        tags: ['Review'],
        starred: true,
        created_by_label: 'Datum default',
        updated_at: '2026-11-08',
        description: 'Community contributors',
        sql: 'select private_detail',
      },
    ],
  })),
  restoreDefaultReports: vi.fn(async (_tx, input) => ({
    dryRun: Boolean(input.dry_run),
    message: 'Nothing was missing.',
    reports: { 'source-mix': { name: 'Where the community is active' } },
    added: [],
    updated: [],
    kept: ['source-mix'],
    removed: [],
    unpinned: [],
  })),
  updateReport: vi.fn(async () => {
    throw new Error('Missing parameter 1');
  }),
  resolveConnectionCredentials: vi.fn(async () => ({})),
  connectionForRouting: vi.fn(async () => ({ id: ID, kind: 'slack-export', config: {} })),
}));

const { commandRoot } = await import('../src/command-root.js');
const { registerLabels } = await import('../src/commands/labels.js');
const { registerMembers } = await import('../src/commands/members.js');
const { registerNotes, snoozeInstant } = await import('../src/commands/notes.js');
const { registerRouting } = await import('../src/commands/routing.js');
const { registerReports } = await import('../src/commands/reports.js');
const { registerEventDestinations } = await import('../src/commands/event-destinations.js');
const { slackSendPreview } = await import('../src/commands/slack-send-preview.js');
const { TOOL_DEFINITIONS } = await import('@ocmgr/mcp');
const engine = await import('@ocmgr/engine');
const ID = '00000000-0000-4000-8000-000000000001';

function root() {
  const program = commandRoot();
  registerLabels(program);
  registerNotes(program);
  registerMembers(program);
  registerRouting(program);
  registerReports(program);
  registerEventDestinations(program.command('events'));
  return program;
}
async function run(args: string[], json = true) {
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    await root().parseAsync(['--workspace', ID, ...(json ? ['--json'] : []), ...args], {
      from: 'user',
    });
    return {
      stdout: stdout.mock.calls.map(([s]) => String(s)).join(''),
      stderr: stderr.mock.calls.map(([s]) => String(s)).join(''),
    };
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
}
beforeEach(() => {
  process.exitCode = undefined;
  vi.clearAllMocks();
});
afterEach(() => {
  process.exitCode = undefined;
  vi.restoreAllMocks();
});

it('includes actor names and status markers even with extra include groups', async () => {
  const handler = vi
    .spyOn(TOOL_DEFINITIONS.list_activity, 'handler')
    .mockResolvedValue({ events: [] } as never);
  await run(['activity', '--needs-reply', '--include', 'daily']);
  expect(handler).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      include: ['actor', 'status', 'daily'],
      filters: expect.objectContaining({ needs_reply: true }),
    }),
  );
});
it('reports duplicate segment reuse and the command that applies changes', async () => {
  const result = await run(['segments', 'create', 'Existing', '--description', 'different']);
  expect(JSON.parse(result.stdout).created).toBe(false);
  expect(result.stderr).toMatch(/reused it.*not applied.*segments update/);
});
it('accepts organization as a catalogue group alias', async () => {
  expect(
    JSON.parse((await run(['segments', 'fields', '--group', 'organization'])).stdout).fields,
  ).toEqual([{ group: 'organisation', id: 'organisation.name' }]);
});
it('accepts a calendar day at midnight UTC and refuses invalid dates without a regex', () => {
  expect(snoozeInstant('2026-12-01')).toBe('2026-12-01T00:00:00Z');
  expect(snoozeInstant('2026-12-01T13:00:00Z')).toBe('2026-12-01T13:00:00Z');
  expect(() => snoozeInstant('2026-02-30')).toThrow('Use a date such as');
});
it('explains segment trigger conflicts and source vocabulary before connecting', async () => {
  const conflict = await run([
    'routing',
    'rule',
    'create',
    'Rule',
    '--segment',
    'Audience',
    '--source',
    'generic',
    '--connection',
    ID,
  ]);
  expect(conflict.stderr).toContain('drop --source and --member');
  const invalid = await run([
    'routing',
    'rule',
    'create',
    'Rule',
    '--source',
    'pushapi',
    '--connection',
    ID,
  ]);
  expect(invalid.stderr).toContain('generic');
  expect(invalid.stderr).toContain('Valid source kinds');
});
it('warns about unobserved event types while allowing future types', async () => {
  const result = await run([
    'routing',
    'rule',
    'create',
    'Rule',
    '--source',
    'generic',
    '--event-types',
    'talkz',
    '--disabled',
    '--connection',
    ID,
    '--channel',
    'C12345',
  ]);
  expect(result.stderr).toContain('talkz');
  expect(result.stderr).toContain('Known types: talk');
  expect(engine.createRoutingRule).toHaveBeenCalled();
});
it('uses the same connector and token refusals for send previews', async () => {
  const run = async <T>(fn: (tx: never) => Promise<T>) => fn({} as never);
  expect(await slackSendPreview(run, ID)).toMatchObject({
    wouldSend: false,
    reason: expect.stringContaining('only a Slack Web API'),
  });
  vi.mocked(engine.connectionForRouting).mockResolvedValueOnce({
    id: ID,
    kind: 'slack',
    config: { connector: 'slack' },
  } as never);
  const previous = process.env.SLACK_BOT_TOKEN;
  delete process.env.SLACK_BOT_TOKEN;
  try {
    expect(await slackSendPreview(run, ID)).toMatchObject({
      wouldSend: false,
      reason: expect.stringContaining('No bot token'),
    });
  } finally {
    if (previous !== undefined) process.env.SLACK_BOT_TOKEN = previous;
  }
  expect(engine.resolveConnectionCredentials).toHaveBeenCalledWith(
    expect.anything(),
    expect.anything(),
    expect.anything(),
    { dryRun: true },
  );
});
it('lists concise reports and marks named restoration previews', async () => {
  const listing = await run(['reports', 'list'], false);
  expect(listing.stdout).toContain('Datum default');
  expect(listing.stdout).toContain('Review');
  expect(listing.stdout).not.toContain('select private_detail');
  const preview = JSON.parse((await run(['reports', 'restore-defaults', '--dry-run'])).stdout);
  expect(preview.dryRun).toBe(true);
  expect(preview.names['source-mix']).toBe('Where the community is active');
  expect((await run(['reports', 'restore-defaults'], false)).stdout).toContain(
    'Nothing was missing.',
  );
});
it('gives a saved parameter flag for a missing SQL parameter', async () => {
  const result = await run(['reports', 'update', ID, '--sql', 'select $1']);
  expect(JSON.parse(result.stderr).error.hint).toContain('--params');
});
it('makes local help discoverable and defaults routines to on-demand', () => {
  const program = root();
  const activity = program.commands.find((c) => c.name() === 'activity');
  expect(
    activity?.commands
      .find((c) => c.name() === 'export')
      ?.helpInformation()
      .replace(/\s+/g, ' '),
  ).toContain('every `ocmgr activity --help` filter');
  expect(activity?.commands.find((c) => c.name() === 'tag')?.helpInformation()).toContain('--also');
  const events = program.commands.find((c) => c.name() === 'events');
  const create = events?.commands
    .find((c) => c.name() === 'destination')
    ?.commands.find((c) => c.name() === 'create');
  expect(create?.opts().topics).toBe('none');
  expect(create?.helpInformation()).toContain('on demand only');
});

it('tags several activities and reports each result', async () => {
  const second = '00000000-0000-4000-8000-000000000002';
  const previous = process.env.DATABASE_URL;
  process.env.DATABASE_URL = 'postgres://unused:unused@localhost:1/unused';
  try {
    const result = await run(['activity', 'tag', ID, 'question', '--also', second]);
    expect(result.stderr).toBe('');
    expect(
      JSON.parse(result.stdout).results.map((row: { eventId: string }) => row.eventId),
    ).toEqual([ID, second]);
    expect(engine.tagActivity).toHaveBeenCalledTimes(2);
  } finally {
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  }
});
it('rejects invalid routine URLs in dry runs and never prints the token', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'routine-parity-'));
  const file = join(dir, 'routine.json');
  try {
    const input = {
      type: 'claude_routine',
      topics: [],
      config: { url: 'https://example.com/request-bin' },
      credentials: { token: 'PRIVATE-TOKEN' },
    };
    await writeFile(file, JSON.stringify(input), { mode: 0o600 });
    const refused = await run(['events', 'destination', 'create', '--file', file, '--dry-run']);
    expect(refused.stderr).toContain('Fire URL');
    expect(refused.stderr + refused.stdout).not.toContain('PRIVATE-TOKEN');
    input.config.url = 'https://api.anthropic.com/v1/claude_code/routines/trig_example/fire';
    await writeFile(file, JSON.stringify(input));
    const create = vi
      .spyOn(TOOL_DEFINITIONS.create_destination, 'handler')
      .mockResolvedValue({} as never);
    const accepted = await run(['events', 'destination', 'create', '--file', file, '--dry-run']);
    expect(accepted.stderr).toBe('');
    expect(create).toHaveBeenCalledWith(expect.anything(), input);
    expect(JSON.parse(accepted.stdout)).toMatchObject({ dryRun: true, request: { topics: [] } });
    expect(accepted.stderr + accepted.stdout).not.toContain('PRIVATE-TOKEN');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
