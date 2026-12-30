import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import { mappingById } from '@ocmgr/connector-catalogue';
import { describe, expect, it, vi } from 'vitest';
import { openMigrationBundle } from '../src/migration/bundle.js';
import { inspectMigration } from '../src/migration/inspect.js';
import { commonRoomMcpSource } from '../src/migration/mcp.js';
import { normalizeMigrationRecord } from '../src/migration/normalize.js';
import { commonRoomRestSource } from '../src/migration/rest.js';
import { type MigrationSource, MigrationSourceError } from '../src/migration/types.js';

const extractedAt = '2026-09-11T10:00:00.000Z';
const contact = (r: unknown, dialect: 's3' | 'api' = 'api') =>
  normalizeMigrationRecord(r, {
    dataset: 'contacts',
    dialect,
    extractedAt,
    fallbackId: 'bundle:file:1',
  });
describe('Common Room migration extraction', () => {
  it('copies fragmented JSON without retaining each source buffer', async () => {
    const text = JSON.stringify({ communityId: 'community-1' });
    const reusable = new Uint8Array(1);
    let index = 0;
    const source = commonRoomRestSource({
      token: 'test',
      fetch: async () =>
        new Response(
          new ReadableStream(
            {
              pull(controller) {
                if (index === text.length) return controller.close();
                reusable[0] = text.charCodeAt(index++);
                controller.enqueue(reusable);
              },
            },
            { highWaterMark: 0 },
          ),
        ),
    });
    await expect(source.workspace()).resolves.toBe('community-1');
  });

  it('cleans identifiers, token aliases and nested fields before normalization', () => {
    const record = contact({
      id: 'c\0_1',
      contactTokens: ['a\ud800', 'b\0c'],
      customFields: { note: ['x\0y\udc00😀'] },
    });
    expect(record.id).toBe('c_1');
    expect(record.aliases).toEqual(['token:a�', 'token:bc']);
    expect(record.customFields).toEqual({ note: ['xy�😀'] });
  });

  it('stores profile dates in UTC and warns about invalid values', () => {
    const valid = contact({
      id: 'c',
      firstActivityDate: 'Mar 3 2026',
      lastActivityDate: '2026-03-03 11:23 +1:00',
    });
    expect(valid.attributes).toEqual({
      joined_at: '2026-03-03T00:00:00.000Z',
      reported_last_activity: '2026-03-03T10:23:00.000Z',
    });
    const invalid = contact({
      id: 'c',
      first_activity_date: '0000-02-29',
      last_activity_date: '2026-02-30',
    });
    expect(invalid.attributes).toEqual({});
    expect(invalid.warnings).toEqual([
      'Invalid joined_at excluded.',
      'Invalid reported_last_activity excluded.',
    ]);
  });

  it('reads an activity time without a zone as UTC and refuses a day that does not exist', () => {
    const at = (activity_timestamp: string) =>
      normalizeMigrationRecord(
        { id: 'a_1', contact_token: 't1', type: 'message', activity_timestamp },
        { dataset: 'activities', dialect: 's3', extractedAt, fallbackId: 'unused' },
      ).occurredAt;
    const zone = process.env.TZ;
    process.env.TZ = 'America/New_York';
    try {
      expect(at('2024-01-05 10:22:33.120')).toBe('2024-01-05T10:22:33.120Z');
      expect(at('2024-01-05T10:22:33-05:00')).toBe('2024-01-05T15:22:33.000Z');
      expect(at('0001-01-01')).toBe('0001-01-01T00:00:00.000Z');
      expect(at('0099-01-01')).toBe('0099-01-01T00:00:00.000Z');
      expect(() => at('0000-02-29')).toThrow('requires a timestamp');
      expect(() => at('9999-12-31T23:00:00-02:00')).toThrow('requires a timestamp');
      expect(() => at('2024-02-30')).toThrow('requires a timestamp');
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });

  it('preserves v2 dictionary identifiers and primary organization domains', () => {
    const c = contact({
      id: 'c_1',
      tags: ['l_7'],
      segments: [{ id: 's_9', name: 'Champions' }],
      customFields: { cf_8: { type: 'date', value: extractedAt } },
    });
    expect(c.tagIds).toEqual(['l_7']);
    expect(c.tags).toEqual([]);
    expect(c.segmentIds).toEqual(['s_9']);
    const org = normalizeMigrationRecord(
      { id: 'o_1', name: 'Acme', primaryDomain: 'acme.test', contactsCount: 12 },
      { dataset: 'organizations', dialect: 'api', extractedAt, fallbackId: 'unused' },
    );
    expect(org.domain).toBe('acme.test');
    expect(org.customFields.reported_contactsCount).toBe(12);
    const field = normalizeMigrationRecord(
      {
        id: 'cf_8',
        name: 'Joined program',
        valueType: 'date',
        entityTypes: ['contact'],
        sampleValues: [{ value: 'private' }],
      },
      { dataset: 'customFields', dialect: 'api', extractedAt, fallbackId: 'unused' },
    );
    expect(field.definition).toMatchObject({ valueType: 'date', entityTypes: ['contact'] });
    expect(JSON.stringify(field)).not.toContain('private');
  });
  it('keeps all S3 token aliases and comma-separated account references', () => {
    const r = contact(
      {
        full_name: 'Ada',
        contact_tokens: 'one,two,three',
        emails: 'ada@example.test,other@example.test',
        primary_email: 'ada@example.test',
        profiles: 'https://github.com/ada,https://www.linkedin.com/in/ada',
        tags: 'champion,speaker',
        segment_names: 'Advocates,Speakers',
        content: 'PRIVATE MESSAGE',
        phone: 'PRIVATE PHONE',
        sparkSummary: 'PRIVATE SUMMARY',
      },
      's3',
    );
    expect(r.aliases).toEqual(['token:one', 'token:two', 'token:three']);
    expect(r.accounts).toHaveLength(2);
    expect(r.emails).toHaveLength(2);
    expect(r.tags).toEqual(['champion', 'speaker']);
    expect(r.segments).toEqual(['Advocates', 'Speakers']);
    expect(JSON.stringify(r)).not.toContain('PRIVATE');
  });
  it('normalizes activity times in UTC without rolling invalid dates into another day', () => {
    const read = (activityTime: string) =>
      normalizeMigrationRecord(
        { activityId: 'a_9', contactId: 'c_4', activityTime, type: 'SlackPost' },
        { dataset: 'activities', dialect: 'api', extractedAt, fallbackId: 'row' },
      ).occurredAt;
    expect(() => read('2026-02-30T10:00:00Z')).toThrow(/requires a timestamp/);
    expect(read('2026-09-01 10:15:00')).toBe('2026-09-01T10:15:00.000Z');
    expect(read('2026-09-01T00:15:00.06405700000+01:00')).toBe('2026-08-31T23:15:00.064057Z');
  });
  it.each([
    ['contact_id', 'c_1', 'Activity Timestamp', 'Activity Type', 'Service Name'],
    ['Contact Token', 'token:c_1', 'occurred_at', 'Type', 'Source'],
    ['contactToken', 'token:c_1', 'activityTimestamp', 'activity_type', 'serviceName'],
  ])(
    'joins product exports by %s and keeps activity details',
    (key, expected, date, kind, from) => {
      const context = { dialect: 'product', extractedAt, fallbackId: 'row' } as const;
      const actor = normalizeMigrationRecord({ [key]: 'c_1' }, { ...context, dataset: 'contacts' });
      const event = normalizeMigrationRecord(
        {
          'Activity ID': 'a_1',
          [key]: 'c_1',
          [date]: extractedAt,
          [kind]: 'message',
          [from]: 'Slack',
        },
        { ...context, dataset: 'activities' },
      );
      expect(actor.id).toBe(expected);
      expect(event).toMatchObject({
        id: 'a_1',
        contactId: actor.id,
        occurredAt: extractedAt,
        activityType: 'message',
        provider: 'Slack',
        warnings: [],
      });
    },
  );
  it('reads every contact and activity header that the CSV importer reads', () => {
    const { streams } = mappingById('commonroom-export');
    const contacts = streams.contacts?.columns ?? {};
    const unread: string[] = [];
    for (const [column, { aliases }] of Object.entries(contacts))
      for (const header of aliases) {
        const value =
          /_date$/.test(column) || column === 'primary_email' ? extractedAt : 'https://a.example/b';
        const { warnings } = normalizeMigrationRecord(
          { id: 'c_1', [header]: value },
          { dataset: 'contacts', dialect: 'product', extractedAt, fallbackId: 'row' },
        );
        if (warnings.some((w) => w.startsWith('Column not imported'))) unread.push(header);
      }
    // A username names no platform, and a user ID need not be a contact ID.
    // Both stay available through `customColumns`.
    expect(unread).toEqual([
      ...['user_id', 'User ID'],
      ...['username', 'Username', 'handle', 'Handle', 'identifier', 'Identifier'],
    ]);

    const activities = streams.activities?.columns ?? {};
    const base = { activity_id: 'a_1', contact_id: 'c_1' };
    const values = {
      activity_timestamp: ['occurredAt', extractedAt],
      activity_type: ['activityType', 'message'],
      service_name: ['provider', 'Slack'],
      url: ['url', 'https://example.test/1'],
    } as const;
    for (const [column, [field, value]] of Object.entries(values))
      for (const header of activities[column]?.aliases ?? []) {
        const row: Record<string, string> = {
          ...base,
          ...(column === 'activity_timestamp' ? {} : { activity_timestamp: extractedAt }),
          ...(column === 'activity_type' ? {} : { activity_type: 'message' }),
          [header]: value,
        };
        const record = normalizeMigrationRecord(row, {
          dataset: 'activities',
          dialect: 'product',
          extractedAt,
          fallbackId: 'row',
        });
        expect(record[field], header).toBe(value);
      }
  });
  it('keeps the details of a contact exported with column labels', () => {
    const context = {
      dataset: 'contacts',
      dialect: 'product',
      extractedAt,
      fallbackId: 'row',
    } as const;
    const record = normalizeMigrationRecord(
      {
        'Contact ID': 'c_1',
        'First Name': 'Annie',
        'Last Name': 'Easley',
        'Full Name': ' ',
        'Primary Email': 'annie@example.test',
        'Other Emails': 'a@example.test;b@example.test',
        'Organization Name': 'Orbit',
        'Organization Domain': 'orbit.test',
        'GitHub URL': 'github.com/annie',
        LinkedIn: 'https://www.linkedin.com/in/annie',
        'Discord Username': 'annie.easley',
        'Website URL': 'annie.example',
        Bio: 'Engineer',
        City: 'Cleveland',
        Location: 'Cleveland, Ohio',
        Country: 'United States',
        'First Activity Date': '2024-03-11',
        'NPS Score': '9',
        'Renewal Quarter': 'Q3',
        Team: '',
        'Phone Numbers': 'PRIVATE',
        'Common Room URL': 'https://app.commonroom.io/x',
      },
      { ...context, customColumns: ['NPS Score'] },
    );
    expect(record).toMatchObject({
      name: 'Annie Easley',
      attributes: {
        company: 'Orbit',
        company_domain: 'orbit.test',
        website: 'https://annie.example/',
        bio: 'Engineer',
        location_city: 'Cleveland',
        location_country: 'United States',
        joined_at: '2024-03-11T00:00:00.000Z',
      },
      accounts: [
        { provider: 'github', url: 'https://github.com/annie' },
        { provider: 'discord', handle: 'annie.easley' },
        { provider: 'linkedin', url: 'https://www.linkedin.com/in/annie' },
      ],
      customFields: { 'NPS Score': '9' },
    });
    expect(record.attributes.location).toBeUndefined();
    expect([...record.emails].sort()).toEqual([
      'a@example.test',
      'annie@example.test',
      'b@example.test',
    ]);
    expect(record.warnings).toEqual([
      'Column not imported: Renewal Quarter. Add it to customColumns in manifest.json to keep it.',
    ]);
    expect(JSON.stringify(record)).not.toContain('PRIVATE');
  });
  it('never names a contact after their company, and bounds the column warnings', () => {
    const wide = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`Column ${i}`, 'x']));
    const record = contact({ contact_tokens: 't1', organization_name: 'Orbit', ...wide }, 's3');
    expect(record.name).toBeUndefined();
    expect(record.attributes.company).toBe('Orbit');
    expect(record.warnings).toHaveLength(51);
    // API objects have fields that nobody chose to export.
    expect(contact({ id: 'c_1', whatever: 'x' }).warnings).toEqual([]);
  });
  it('uses the membership row ID or fallback independently of the organization', () => {
    const row = {
      organizationId: 'o_1',
      contactId: 'c_1',
      membership: { kind: 'organization', targetId: 'o_1' },
    };
    const context = {
      dataset: 'memberships',
      dialect: 'api',
      extractedAt,
      fallbackId: 'row',
    } as const;
    expect(normalizeMigrationRecord(row, context)).toMatchObject({ id: 'row', ...row });
    expect(normalizeMigrationRecord({ ...row, id: 'm_1' }, context).id).toBe('m_1');
  });
  it('keeps API ids independent from mutable emails and S3 aliases', () => {
    expect(contact({ id: 'c_4', primaryEmail: 'one@example.test' }).id).toBe('c_4');
    expect(contact({ id: 'c_4', primaryEmail: 'two@example.test' }).id).toBe('c_4');
    const activity = normalizeMigrationRecord(
      {
        activityId: 'a_9',
        contactId: 'c_4',
        activityTime: extractedAt,
        type: 'SlackPost',
        content: 'PRIVATE',
      },
      { dataset: 'activities', dialect: 'api', extractedAt, fallbackId: 'row' },
    );
    expect(activity.id).toBe('a_9');
    expect(activity.contactId).toBe('c_4');
    expect(JSON.stringify(activity)).not.toContain('PRIVATE');
  });
  it('reports rejected emails and retains typed custom values and job history', () => {
    const r = contact({
      id: 'c_4',
      emails: ['invalid', 'ada@example.test'],
      customFields: { optedIn: { type: 'boolean', value: false } },
      jobHistory: [{ company: 'Example', title: 'Engineer', extra: 'PRIVATE' }],
    });
    expect(r.emails).toEqual(['ada@example.test']);
    expect(r.warnings).toContain('Invalid email values excluded.');
    expect(r.customFields.optedIn).toEqual({ type: 'boolean', value: false });
    // One address in two spellings is kept once and excludes nothing.
    const cased = contact({
      id: 'c_5',
      emails: ['Ada@Example.test'],
      primaryEmail: 'ada@example.test',
    });
    expect(cased.emails).toEqual(['ada@example.test']);
    expect(cased.warnings).not.toContain('Invalid email values excluded.');
    expect(JSON.stringify(r.customFields.reported_job_history)).not.toContain('PRIVATE');
  });
  it('requests full community fields and a separate activity stream', async () => {
    const calls: URL[] = [];
    const source = commonRoomRestSource({
      token: 'SECRET',
      now: () => new Date(extractedAt),
      fetch: vi.fn(async (url) => {
        const u = new URL(String(url));
        calls.push(u);
        if (u.pathname.endsWith('api-token-status')) return Response.json({ communityId: 'room' });
        return Response.json({
          success: true,
          data: [
            {
              id: 'a_1',
              contactId: 'c_4',
              activityTime: extractedAt,
              type: 'SlackPost',
              content: 'PRIVATE',
            },
          ],
          meta: { nextCursor: 'next', recordCount: 2 },
        });
      }) as typeof fetch,
    });
    expect(await source.workspace()).toBe('room');
    const page = await source.page('activities', null);
    expect(calls[1]?.pathname).toBe('/api/v2/activities');
    expect(calls[1]?.searchParams.get('cols')).toContain('contactId');
    expect(calls[1]?.searchParams.get('cols')).not.toContain('content');
    expect(page.records[0]?.contactId).toBe('c_4');
    expect(page.nextCursor).toBe('next');
    expect(JSON.stringify(page)).not.toContain('PRIVATE');
    await expect(source.page('activities', 'next')).rejects.toMatchObject({ kind: 'contract' });
  });
  it.each([
    [401, 'auth'],
    [403, 'permission'],
    [429, 'rate_limit'],
    [503, 'network'],
  ] as const)('classifies %s without echoing provider responses', async (status, kind) => {
    const source = commonRoomRestSource({
      token: 'SECRET',
      fetch: vi.fn(
        async () => new Response('SECRET PRIVATE', { status, headers: { 'retry-after': '17' } }),
      ) as typeof fetch,
    });
    await expect(source.workspace()).rejects.toMatchObject({ kind });
    await expect(source.workspace()).rejects.not.toThrow('SECRET');
  });
  it.each(['bundle', 'rest'] as const)(
    'compares mixed precision activity dates in %s inspection',
    async (transport) => {
      const activity = (id: string, activityTime: string) =>
        normalizeMigrationRecord(
          { id, contactId: 'c_1', type: 'message', activityTime },
          { dataset: 'activities', dialect: 'api', extractedAt, fallbackId: 'unused' },
        );
      const early = activity('a_1', extractedAt);
      const late = activity('a_2', '2026-09-11T10:00:00.000001Z');
      const page: MigrationSource['page'] = async (_, cursor, options) => ({
        records:
          transport === 'rest' && options?.oldest ? [early, late] : cursor ? [early] : [late],
        nextCursor: cursor || options?.oldest ? null : 'more',
        warnings: [],
        rejected: 0,
        total: 2,
      });
      const source: MigrationSource = {
        transport,
        workspace: async () => 'room',
        capabilities: async () => ({ activities: [] }),
        page,
      };
      const report = await inspectMigration(source, 'room');
      expect(report.datasets.find((d) => d.dataset === 'activities')).toMatchObject({
        oldestActivity: extractedAt,
        sampled: 2,
        status: 'available',
      });
    },
  );
  it('does not claim an oldest date while an unsorted bundle still has unseen pages', async () => {
    const activity = normalizeMigrationRecord(
      { id: 'a', contactId: 'c', type: 'message', activityTime: extractedAt },
      { dataset: 'activities', dialect: 'api', extractedAt, fallbackId: 'unused' },
    );
    const page = vi.fn(async (_dataset: string, cursor: string | null) => ({
      records: [activity],
      nextCursor: cursor ? 'third' : 'second',
      rejected: 0,
      total: 3,
      warnings: [],
    }));
    const report = await inspectMigration(
      {
        transport: 'bundle',
        workspace: async () => 'room',
        capabilities: async () => ({ activities: [] }),
        page,
      },
      'room',
    );
    expect(page).toHaveBeenCalledTimes(2);
    expect(report.datasets.find((d) => d.dataset === 'activities')).toMatchObject({
      status: 'available',
      sampled: 2,
      oldestActivity: null,
      reason: expect.stringContaining('unverified'),
    });
  });
  it('refuses a workspace mismatch before reading any records', async () => {
    const page = vi.fn();
    await expect(
      inspectMigration({ transport: 'rest', workspace: async () => 'other', page }, 'room'),
    ).rejects.toMatchObject({ kind: 'workspace' });
    expect(page).not.toHaveBeenCalled();
  });
  it('distinguishes inaccessible and unverified datasets from empty accessible ones', async () => {
    const source: MigrationSource = {
      transport: 'rest',
      workspace: async () => 'room',
      page: async (dataset) => {
        if (dataset === 'activities') throw new MigrationSourceError('permission');
        if (dataset === 'organizations') throw new MigrationSourceError('network');
        return { records: [], nextCursor: null, total: 0, rejected: 0, warnings: [] };
      },
    };
    const report = await inspectMigration(source, 'room');
    expect(report.datasets.find((x) => x.dataset === 'contacts')?.status).toBe('available');
    expect(report.datasets.find((x) => x.dataset === 'activities')?.status).toBe('unavailable');
    expect(report.datasets.find((x) => x.dataset === 'organizations')?.status).toBe('unverified');
  });
  it('walks paginated MCP tool discovery and refuses cursor cycles before reading records', async () => {
    const close = vi.fn(async () => {});
    const callTool = vi.fn(async () => ({ structuredContent: { roomId: 'room', objects: [] } }));
    const listTools = vi.fn(async (input?: { cursor?: string }) =>
      input?.cursor
        ? { tools: [{ name: 'commonroom_get_catalog', inputSchema: {} }] }
        : { tools: [{ name: 'unrelated_write_tool', inputSchema: {} }], nextCursor: 'more' },
    );
    await (
      await commonRoomMcpSource({ sourceWorkspace: 'room', client: { close, callTool, listTools } })
    ).close?.();
    expect(listTools.mock.calls).toEqual([[undefined], [{ cursor: 'more' }]]);
    expect(callTool).toHaveBeenCalledTimes(1);
    callTool.mockClear();
    await expect(
      commonRoomMcpSource({
        sourceWorkspace: 'room',
        client: { close, callTool, listTools: async () => ({ tools: [], nextCursor: 'cycle' }) },
      }),
    ).rejects.toMatchObject({ kind: 'contract' });
    expect(callTool).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(2);
  });
  it('uses only MCP read tools and rejects truncation without a continuation', async () => {
    const callTool = vi.fn(async ({ name }: { name: string }) => ({
      structuredContent:
        name === 'commonroom_get_catalog'
          ? { roomId: 'room', objects: [{ name: 'Contact', fields: ['id', 'fullName'] }] }
          : { records: [], truncated: true },
    }));
    const client = {
      close: vi.fn(async () => {}),
      callTool,
      listTools: async () => ({
        tools: [
          { name: 'commonroom_get_catalog', inputSchema: { properties: { roomId: {} } } },
          {
            name: 'commonroom_list_objects',
            inputSchema: {
              properties: { roomId: {}, objectType: {}, limit: {}, fields: {} },
              required: ['roomId', 'objectType'],
            },
          },
          { name: 'commonroom_create_object', inputSchema: {} },
        ],
      }),
    };
    const source = await commonRoomMcpSource({ sourceWorkspace: 'room', client });
    await expect(source.page('contacts', null)).rejects.toMatchObject({ kind: 'contract' });
    expect(callTool.mock.calls.map((c) => c[0].name)).toEqual([
      'commonroom_get_catalog',
      'commonroom_list_objects',
    ]);
    await source.close?.();
  });
  it('requests identifiers and community fields, paginates deterministically and classifies expired MCP credentials', async () => {
    let expired = false;
    const callTool = vi.fn(
      async ({ name, arguments: args }: { name: string; arguments: Record<string, unknown> }) => {
        if (name === 'commonroom_get_catalog')
          return {
            structuredContent: {
              roomId: 'room',
              objects: [
                {
                  name: 'Activity',
                  fields: [
                    'id',
                    'type',
                    'activityTime',
                    'contactId',
                    'content',
                    'providerName',
                    'cf_123',
                  ],
                },
              ],
            },
          };
        if (expired) throw new UnauthorizedError();
        expect(args.fields).toEqual(['id', 'type', 'activityTime', 'contactId', 'providerName']);
        return {
          structuredContent: {
            records: [
              {
                id: args.cursor ? 'a_2' : 'a_1',
                type: 'SlackPost',
                activityTime: extractedAt,
                contactId: 'c_1',
              },
            ],
            nextCursor: args.cursor ? null : 'next',
            total: 2,
          },
        };
      },
    );
    const source = await commonRoomMcpSource({
      sourceWorkspace: 'room',
      client: {
        callTool,
        close: async () => {},
        listTools: async () => ({
          tools: [
            { name: 'commonroom_get_catalog', inputSchema: { properties: { roomId: {} } } },
            {
              name: 'commonroom_list_objects',
              inputSchema: { properties: { objectType: {}, limit: {}, fields: {}, cursor: {} } },
            },
          ],
        }),
      },
    });
    const first = await source.page('activities', null);
    expect(first.records[0]?.id).toBe('a_1');
    expect((await source.page('activities', first.nextCursor)).records[0]?.id).toBe('a_2');
    expired = true;
    await expect(source.page('activities', 'next')).rejects.toMatchObject({ kind: 'auth' });
  });
  it('refuses an MCP catalog that cannot prove the selected workspace', async () => {
    const close = vi.fn(async () => {});
    await expect(
      commonRoomMcpSource({
        sourceWorkspace: 'room',
        client: {
          close,
          listTools: async () => ({ tools: [{ name: 'commonroom_get_catalog', inputSchema: {} }] }),
          callTool: async () => ({ structuredContent: { objects: [{ name: 'Contact' }] } }),
        },
      }),
    ).rejects.toMatchObject({ kind: 'workspace' });
    expect(close).toHaveBeenCalled();
  });
});

describe('immutable streaming migration bundles', () => {
  async function bundle(
    body: string,
    format: 'csv' | 'jsonl' | 'cli-json',
    dialect: 's3' | 'api' | 'cli',
    records: number,
  ) {
    const dir = await mkdtemp(join(tmpdir(), 'ocmgr-migration-'));
    const name = `contacts.${format}`,
      sha256 = createHash('sha256').update(body).digest('hex');
    await writeFile(join(dir, name), body);
    await writeFile(
      join(dir, 'manifest.json'),
      JSON.stringify({
        version: 1,
        sourceWorkspace: 'room',
        extractedAt,
        files: [{ name, sha256, format, dialect, dataset: 'contacts', complete: true, records }],
      }),
    );
    return dir;
  }
  it('resumes JSONL at byte boundaries and does not collapse identical rows', async () => {
    const dir = await bundle(
      Array.from({ length: 1001 }, () => JSON.stringify({ fullName: 'Zoë' })).join('\n'),
      'jsonl',
      'api',
      1001,
    );
    try {
      const source = await openMigrationBundle(dir);
      const first = await source.page('contacts', null);
      const second = await source.page('contacts', first.nextCursor);
      const last = await source.page('contacts', second.nextCursor);
      expect([first.records.length, second.records.length, last.records.length]).toEqual([
        500, 500, 1,
      ]);
      expect(last.nextCursor).toBeNull();
      expect(
        new Set([...first.records, ...second.records, ...last.records].map((r) => r.id)).size,
      ).toBe(1001);
      expect((await source.page('contacts', first.nextCursor)).records).toEqual(second.records);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it('rejects a malformed JSONL line as one record rather than aborting the page', async () => {
    // A truncated line in the middle and another at the end, with no newline.
    const body = [
      JSON.stringify({ fullName: 'Ada' }),
      '{"fullName": "Trunc',
      JSON.stringify({ fullName: 'Bea' }),
      '{not json',
    ].join('\n');
    const dir = await bundle(body, 'jsonl', 'api', 4);
    try {
      const source = await openMigrationBundle(dir);
      const page = await source.page('contacts', null);
      expect(page.records).toHaveLength(2);
      expect(page.rejected).toBe(2);
      expect(page.nextCursor).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it('reads a JSONL or CLI JSON file that starts with a UTF-8 byte-order mark', async () => {
    // As the CSV path does: the mark is not part of the first record.
    const jsonl = await bundle(
      `﻿${JSON.stringify({ fullName: 'Ada' })}\n${JSON.stringify({ fullName: 'Bea' })}\n`,
      'jsonl',
      'api',
      2,
    );
    const single = await bundle(`﻿${JSON.stringify({ fullName: 'Ada' })}`, 'jsonl', 'api', 1);
    const cli = await bundle(
      `﻿${JSON.stringify({ records: [{ fullName: 'Ada' }] })}`,
      'cli-json',
      'cli',
      1,
    );
    try {
      for (const [dir, count] of [
        [jsonl, 2],
        [single, 1],
        [cli, 1],
      ] as const) {
        const page = await (await openMigrationBundle(dir)).page('contacts', null);
        expect(page.records).toHaveLength(count);
        expect(page.rejected).toBe(0);
        expect(page.records[0]).toMatchObject({ dataset: 'contacts' });
      }
    } finally {
      for (const dir of [jsonl, single, cli]) await rm(dir, { recursive: true, force: true });
    }
  });
  it('reads a BOM-prefixed manifest and refuses a manifest or CLI JSON file that is not JSON as the contract', async () => {
    const bom = await bundle(JSON.stringify({ fullName: 'Ada' }), 'jsonl', 'api', 1);
    const brokenManifest = await bundle(JSON.stringify({ fullName: 'Ada' }), 'jsonl', 'api', 1);
    const brokenCli = await bundle('{"records": [{"fullName": "Ada"}', 'cli-json', 'cli', 1);
    try {
      const manifest = await readFile(join(bom, 'manifest.json'), 'utf8');
      await writeFile(join(bom, 'manifest.json'), `﻿${manifest}`);
      expect((await (await openMigrationBundle(bom)).page('contacts', null)).records).toHaveLength(
        1,
      );
      // A truncated manifest must produce an actionable error, not INTERNAL.
      await writeFile(join(brokenManifest, 'manifest.json'), manifest.slice(0, 40));
      const refused = await openMigrationBundle(brokenManifest).catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(MigrationSourceError);
      expect(refused).toMatchObject({ kind: 'contract' });
      const source = await openMigrationBundle(brokenCli);
      const page = await source.page('contacts', null).catch((e: unknown) => e);
      expect(page).toBeInstanceOf(MigrationSourceError);
      expect(page).toMatchObject({ kind: 'contract' });
    } finally {
      for (const dir of [bom, brokenManifest, brokenCli])
        await rm(dir, { recursive: true, force: true });
    }
  });
  it('does not count blank trailing whitespace after the last JSONL line as a record', async () => {
    // Blank lines inside the file are skipped; the unterminated tail must be
    // too, or the manifest's record count no longer matches and the file fails.
    const body = `${JSON.stringify({ fullName: 'Ada' })}\n\n${JSON.stringify({ fullName: 'Bea' })}\n  \t`;
    const dir = await bundle(body, 'jsonl', 'api', 2);
    try {
      const page = await (await openMigrationBundle(dir)).page('contacts', null);
      expect(page.records).toHaveLength(2);
      expect(page.rejected).toBe(0);
      expect(page.nextCursor).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it('keeps identical rows in two identical files distinct without vendor identifiers', async () => {
    const body = JSON.stringify({ fullName: 'Same visible facts' });
    const dir = await bundle(body, 'jsonl', 'api', 1);
    try {
      const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'));
      await writeFile(join(dir, 'second.jsonl'), body);
      manifest.files.push({ ...manifest.files[0], name: 'second.jsonl' });
      await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest));
      const source = await openMigrationBundle(dir);
      const result = await source.page('contacts', null);
      expect(result.records).toHaveLength(2);
      expect(new Set(result.records.map((r) => r.id)).size).toBe(2);
      expect((await (await openMigrationBundle(dir)).page('contacts', null)).records).toEqual(
        result.records,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it('requires the S3 completion marker and parses quoted comma lists', async () => {
    const dir = await bundle(
      'full_name,contact_tokens,emails\nAda,"one,two","ada@example.test,other@example.test"\n',
      'csv',
      's3',
      1,
    );
    try {
      await expect(openMigrationBundle(dir)).rejects.toMatchObject({
        kind: 'contract',
        message: expect.stringContaining('_completion_marker_'),
      });
      await writeFile(join(dir, '_completion_marker_'), '');
      const source = await openMigrationBundle(dir);
      const page = await source.page('contacts', null);
      expect(page.records[0]?.aliases).toEqual(['token:one', 'token:two']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it('resumes CSV without skipping a buffered parser row', async () => {
    const dir = await bundle(
      `id,fullName\n${Array.from({ length: 1200 }, (_, i) => `c_${i},Name ${i}`).join('\n')}`,
      'csv',
      'api',
      1200,
    );
    try {
      const source = await openMigrationBundle(dir);
      const ids: string[] = [];
      let cursor: string | null = null;
      do {
        const p = await source.page('contacts', cursor);
        ids.push(...p.records.map((r) => r.id));
        cursor = p.nextCursor;
      } while (cursor);
      expect(ids).toHaveLength(1200);
      expect(new Set(ids).size).toBe(1200);
      expect(ids[500]).toBe('c_500');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it.skipIf(process.getuid?.() === 0)(
    'rejects a CSV that became unreadable after verification instead of crashing the process',
    async () => {
      // A CSV read pipes a file stream into the parser, but pipe does not forward
      // source errors. An unreadable file must not become an unhandled error
      // event that takes down serve or the worker. chmod preserves size, mtime
      // and inode, so the bundle’s change check passes and the open itself fails.
      const dir = await bundle(
        `id,fullName\n${Array.from({ length: 600 }, (_, i) => `c_${i},Name ${i}`).join('\n')}`,
        'csv',
        'api',
        600,
      );
      const file = join(dir, 'contacts.csv');
      try {
        const source = await openMigrationBundle(dir);
        const first = await source.page('contacts', null);
        expect(first.nextCursor).not.toBeNull();
        await chmod(file, 0o000);
        await expect(source.page('contacts', null)).rejects.toMatchObject({ code: 'EACCES' });
        // A resumed page reads the header first, through a second stream.
        await expect(source.page('contacts', first.nextCursor)).rejects.toMatchObject({
          code: 'EACCES',
        });
      } finally {
        await chmod(file, 0o600).catch(() => undefined);
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
  it('refuses files that changed after manifest verification and incomplete CLI exports', async () => {
    const dir = await bundle(
      JSON.stringify({ records: [], nextCursor: 'more', truncated: true }),
      'cli-json',
      'cli',
      0,
    );
    try {
      const source = await openMigrationBundle(dir);
      await expect(source.page('contacts', null)).rejects.toMatchObject({
        kind: 'contract',
        message: 'contacts.cli-json is only one page of a longer result. Export every page.',
      });
      await writeFile(join(dir, 'contacts.cli-json'), 'changed');
      await expect(source.page('contacts', null)).rejects.toMatchObject({
        kind: 'contract',
        message: 'contacts.cli-json changed while it was being read.',
      });
      await expect(openMigrationBundle(dir)).rejects.toMatchObject({
        kind: 'contract',
        message: 'contacts.cli-json does not match its sha256 in manifest.json.',
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
