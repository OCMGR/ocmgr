import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import * as catalogue from '@ocmgr/connector-catalogue';
import { describe, expect, it, vi } from 'vitest';
import { openMigrationBundle } from '../src/migration/bundle.js';
import {
  activityHeaders,
  columns,
  type Field,
  reportColumn,
  streamWarnings,
} from '../src/migration/headers.js';
import { inspectMigration } from '../src/migration/inspect.js';
import { commonRoomMcpSource } from '../src/migration/mcp.js';
import { normalizeMigrationRecord } from '../src/migration/normalize.js';
import { commonRoomRestSource } from '../src/migration/rest.js';
import {
  MigrationPage,
  MigrationRecord,
  type MigrationSource,
  MigrationSourceError,
} from '../src/migration/types.js';

const extractedAt = '2026-09-11T10:00:00.000Z';
const contact = (r: unknown, dialect: 's3' | 'product' | 'api' | 'cli' = 'api') =>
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
  const file = { dataset: 'contacts', dialect: 'product', extractedAt, fallbackId: 'row' } as const;
  it('maps canonical headers and every declared export alias to their destination', () => {
    const { streams } = catalogue.mappingById('commonroom-export');
    expect(activityHeaders).toEqual(streams.contacts?.detect?.excludes);
    const url = 'https://github.com/ada';
    const email = 'ada@example.test';
    const cases: Record<string, [string, string, unknown]> = {
      activity_id: ['a', 'id', 'a'],
      api_contact_id: ['c', 'id', 'c'],
      contact_token: ['t', 'aliases', ['token:t']],
      full_name: ['Ada', 'name', 'Ada'],
      first_name: ['Ada', 'name', 'Ada'],
      last_name: ['Lovelace', 'name', 'Lovelace'],
      emails: [email, 'emails', [email]],
      primary_email: [email, 'emails', [email]],
      profiles: [url, 'accounts', [{ provider: 'github.com', url }]],
      github: ['ada', 'accounts', [{ provider: 'github', handle: 'ada' }]],
      twitter: ['ada', 'accounts', [{ provider: 'twitter', handle: 'ada' }]],
      linkedin: ['ada', 'accounts', [{ provider: 'linkedin', handle: 'ada' }]],
      discord: ['ada', 'accounts', [{ provider: 'discord', handle: 'ada' }]],
      website: ['ada.example', 'attributes.website', 'https://ada.example/'],
      avatar_url: [url, 'attributes.avatar_url', url],
      bio: ['Math', 'attributes.bio', 'Math'],
      job_title: ['Engineer', 'attributes.title', 'Engineer'],
      organization_name: ['Orbit', 'attributes.company', 'Orbit'],
      organization_domain: ['orbit.test', 'attributes.company_domain', 'orbit.test'],
      location: ['London, UK', 'attributes.location', 'London, UK'],
      city: ['London', 'attributes.location_city', 'London'],
      country: ['UK', 'attributes.location_country', 'UK'],
      region: ['England', 'customFields.region', 'England'],
      first_activity_date: [extractedAt, 'attributes.joined_at', extractedAt],
      last_activity_date: [extractedAt, 'attributes.reported_last_activity', extractedAt],
      tags: ['VIP', 'tags', ['VIP']],
      segment_names: ['VIP', 'segments', ['VIP']],
      activity_timestamp: [extractedAt, 'occurredAt', extractedAt],
      activity_type: ['post', 'activityType', 'post'],
      service_name: ['Slack', 'provider', 'Slack'],
      url: [url, 'url', url],
    };
    const skipped: Record<string, string[]> = {
      username: ['username', 'Username', 'handle', 'Handle', 'identifier', 'Identifier'],
      first_activity_source: [
        'first_activity_source',
        'First Activity Source',
        'firstActivitySource',
      ],
      last_activity_source: ['last_activity_source', 'Last Activity Source', 'lastActivitySource'],
      phone_numbers: ['phone_numbers', 'Phone Numbers', 'phoneNumbers', 'phone', 'Phone'],
      common_room_url: [
        'common_room_url',
        'Common Room URL',
        'commonRoomUrl',
        'common_room_member_url',
      ],
      activity_count: [
        'activity_count',
        'Activity Count',
        'activityCountAll',
        'activity_count_all',
        'Activity Level',
      ],
      spark_summary: ['spark_summary', 'Spark Summary', 'sparkSummary'],
      lead_score: ['lead_score', 'Lead Score', 'leadScore', 'Lead Scores'],
    };
    // These spellings work in migration in addition to each stream's aliases.
    const extra: Record<string, string[]> = {
      contact: ['api_contact_id'],
      contact_token: ['contactTokens'],
      github: ['Github'],
      linkedin: ['Linkedin'],
      discord: ['discord_url'],
      organization_name: ['company'],
      api_contact_id: ['api_contact_id'],
      primary_email: ['Email Address'],
      emails: ['Other Emails', 'additional_emails', 'Additional Emails'],
      profiles: ['externalProfiles', 'External Profiles'],
      activity_timestamp: ['occurredAt'],
      service_name: ['provider'],
    };
    const actorFields: Record<string, Field> = {
      contact_token: 'actorToken',
      full_name: 'name',
      first_activity_date: 'actorJoined',
    };
    for (const dataset of ['contacts', 'activities'] as const) {
      const event = dataset === 'activities';
      for (const [column, { aliases }] of Object.entries(streams[dataset]?.columns ?? {})) {
        const field = event
          ? (actorFields[column] ?? column)
          : column === 'api_contact_id'
            ? 'contact'
            : column;
        if (skipped[column]) expect(aliases).toEqual(skipped[column]);
        else {
          const declared = columns[field as Field].file;
          const migrationOnly =
            !event && ['primary_email', 'emails', 'profiles'].includes(column)
              ? []
              : (extra[field] ?? []);
          expect(
            declared.filter((key) => !aliases.includes(key)),
            field,
          ).toEqual(migrationOnly);
          expect(declared, field).toContain(column);
        }
        for (const key of new Set([column, ...aliases])) {
          const columnWarnings = new Set<string>();
          const context = { ...file, dataset, columnWarnings };
          const label = `${dataset} / ${key}`;
          const unknown = column === 'username' || ['user_id', 'User ID'].includes(key);
          if (unknown || skipped[column]) {
            const record = normalizeMigrationRecord({ [key]: 'UNMAPPED' }, context);
            expect(JSON.stringify(record), label).not.toContain('UNMAPPED');
            expect(columnWarnings.size, label).toBe(unknown ? 1 : 0);
            continue;
          }
          expect(columns[field as Field]?.file, label).toContain(key);
          const [value, path, expected] = cases[column] ?? [];
          if (!value || !path) throw new Error(label);
          const row: Record<string, string> = { [key]: value };
          if (event) {
            if (!['contact_token', 'api_contact_id'].includes(column)) row.contactId = 'actor';
            if (column !== 'activity_timestamp') row.activityTime = extractedAt;
            if (column !== 'activity_type') row.type = 'message';
          }
          const record = normalizeMigrationRecord(row, context);
          if (event && column === 'contact_token') expect(record.contactId, label).toBe('token:t');
          else if (event && column === 'api_contact_id') expect(record.contactId, label).toBe('c');
          else expect(record, label).toHaveProperty(path, expected);
          expect(columnWarnings.size, label).toBe(0);
        }
      }
    }
  });
  it.each(['api', 'cli'] as const)('keeps the exact %s object contract', (dialect) => {
    const extra = {
      createdAt: extractedAt,
      joinedAt: extractedAt,
      signedUpAt: extractedAt,
      firstSeen: extractedAt,
      firstActive: extractedAt,
      lastActive: extractedAt,
      lastSeen: extractedAt,
      role: 'admin',
      roleAtCompany: 'other',
      jobTitle: 'other',
      bio: 'text',
      description: 'text',
      about: 'text',
      contact: 'c',
      member: 'm',
      contactName: 'Ada',
      firstName: 'Ada',
      lastName: 'B',
      website: 'ada.example',
      websiteUrl: 'ada.example',
      personalWebsite: 'ada.example',
      link: 'https://a.test',
      permalink: 'https://b.test',
      activityUrl: 'https://c.test',
      externalProfiles: ['github.com/x'],
      socialProfiles: ['github.com/y'],
      githubUrl: 'github.com/ada',
      otherEmails: ['a@a.test'],
      additionalEmails: ['b@a.test'],
      allEmails: ['c@a.test'],
      emailAddress: 'd@a.test',
      organizationName: 'Orbit',
      organizationDomain: 'orbit.test',
      companyDomain: 'orbit.test',
      avatar: 'images.test/a',
      rawLocation: 'London',
      segmentNames: ['VIP'],
    };
    for (const dataset of ['contacts', 'organizations', 'memberships', 'activities'] as const) {
      const event = dataset === 'activities';
      const actor = event || dataset === 'memberships';
      const record = normalizeMigrationRecord(
        {
          id: 'r',
          ...extra,
          contactId: 'first',
          contact_id: 'second',
          ...(event ? { activityTime: extractedAt, type: 'message', title: 'PRIVATE' } : {}),
        },
        { ...file, dialect, dataset },
      );
      expect(record).toEqual(
        MigrationRecord.parse({
          version: 1,
          id: 'r',
          dataset,
          extractedAt,
          ...(actor ? { contactId: 'first' } : {}),
          ...(event ? { occurredAt: extractedAt, activityType: 'message' } : {}),
        }),
      );
    }
    const fallback = normalizeMigrationRecord(
      {
        id: ' ',
        contactId: 'c',
        fullName: ' ',
        organization_name: 'Orbit',
        profiles: ['bad', 'bad'],
      },
      { ...file, dialect },
    );
    expect(fallback.id).toBe('c');
    expect(fallback.name).toBeUndefined();
    expect(fallback.warnings).toHaveLength(2);
    expect(
      normalizeMigrationRecord(
        {
          id: 'c',
          fullName: 'Ada',
          full_name: 'Bee',
          titleAtCompany: 'CEO',
          companyName: 'Orbit',
          avatarUrl: 'img.test/a',
          firstActivityDate: extractedAt,
          lastActivityDate: extractedAt,
          contactTokens: ['one', 'two'],
          contact_token: 'three',
          github: 'github.com/ada',
          primaryEmail: 'a@a.test',
          primary_email: 'b@a.test',
          tags: ['l_1', 'VIP'],
        },
        { ...file, dialect },
      ),
    ).toMatchObject({
      name: 'Ada',
      aliases: ['token:one', 'token:two'],
      emails: ['a@a.test'],
      tags: ['VIP'],
      tagIds: ['l_1'],
      accounts: [{ provider: 'github', handle: 'github.com/ada' }],
      attributes: {
        title: 'CEO',
        company: 'Orbit',
        avatar_url: 'img.test/a',
        joined_at: extractedAt,
        reported_last_activity: extractedAt,
      },
    });
  });
  it('refuses folded matches that discard letters or digits', () => {
    const columnWarnings = new Set<string>();
    const record = normalizeMigrationRecord(
      {
        contact_token: 'Ada',
        会社ID: 'o1',
        '部署名 (X)': 'wrong',
        'Email ١': 'other@example.test',
        '会社 URL': 'other',
        'Námé!': 'Ada',
        '会社 Phone': 'PRIVATE',
      },
      { ...file, columnWarnings, customColumns: ['会社 Phone'] },
    );
    expect(record).toMatchObject({
      id: 'token:Ada',
      name: 'Ada',
      accounts: [],
      emails: [],
      customFields: {},
    });
    expect([...columnWarnings].map((w) => w.split('. Add')[0])).toEqual(
      ['Email ١', '会社 URL', '会社ID', '部署名 (X)'].map((key) => `Column not imported: ${key}`),
    );
  });
  it('reuses file header classifications across repeated rows and evicts old headers', () => {
    const fold = vi.spyOn(catalogue, 'foldHeader');
    try {
      const context = { ...file, columnWarnings: new Set<string>() };
      const row = { 'Repeated Extra': 1, 'Repeated Phone': 'private', 'Activity--Count': 1 };
      normalizeMigrationRecord(row, context);
      fold.mockClear();
      normalizeMigrationRecord(row, context);
      for (const key of Object.keys(row)) expect(fold).not.toHaveBeenCalledWith(key);
      normalizeMigrationRecord(
        Object.fromEntries(Array.from({ length: 2048 }, (_, i) => [`Extra ${i}`, i])),
        context,
      );
      normalizeMigrationRecord(row, context);
      expect(fold).toHaveBeenCalledWith('Repeated Extra');
    } finally {
      fold.mockRestore();
    }
  });
  it.each(['api', 'cli', 'product', 's3'] as const)(
    'retains actor employment titles in %s activities',
    (dialect) => {
      const ctx = { ...file, dataset: 'activities' as const, dialect };
      const activity = {
        id: 'a',
        contactId: 'c',
        activityTime: extractedAt,
        type: 'post',
        title: 'PRIVATE',
      };
      expect(normalizeMigrationRecord(activity, ctx).attributes.title).toBeUndefined();
      for (const key of ['job_title', 'Job Title', 'titleAtCompany']) {
        expect(
          normalizeMigrationRecord({ ...activity, [key]: 'Engineer' }, ctx).attributes.title,
        ).toBe('Engineer');
      }
    },
  );
  it('resolves exact and folded collisions independently of key order', () => {
    const activity = {
      id: 'a',
      type: 'message',
      activityTime: extractedAt,
      'Activity URL': 'https://a.test',
      link: 'https://b.test',
    };
    for (const row of [
      { 'Contact-ID': 'stranger', 'Contact ID': 'c' },
      { 'Contact-ID': 'stranger', 'Contact.ID': 'other' },
      { contact_id: 'stranger', contactId: 'c' },
    ]) {
      const read = (keys: object) =>
        normalizeMigrationRecord({ ...activity, ...keys }, { ...file, dataset: 'activities' });
      const record = read(row);
      expect(read(Object.fromEntries(Object.entries(row).reverse()))).toEqual(record);
      if (!('Contact.ID' in row)) expect(record.contactId).toBe('c');
      expect(record.url).toBe('https://a.test');
    }
    const row = {
      'Full Name': 'Ada',
      name: 'B',
      'Job Title': 'CEO',
      role: 'User',
      'First Active': '2019-01-01',
      created_at: '2024-01-01',
      github_url: 'https://github.com/ada',
      'GitHub Handle': 'bob',
      'Contact Tokens': 'one,two',
      contact_token: 'two,three',
      primary_email: 'ada@example.test',
      Email: 'bob@example.test',
      'Other Emails': 'a@example.test,ADA@example.test',
    };
    const record = contact(row, 's3');
    expect(contact(Object.fromEntries(Object.entries(row).reverse()), 's3')).toEqual(record);
    expect(record).toMatchObject({
      id: 'token:one',
      aliases: ['token:one', 'token:two', 'token:three'],
      name: 'Ada',
      emails: ['a@example.test', 'ada@example.test', 'bob@example.test'],
      attributes: { title: 'CEO', joined_at: '2019-01-01T00:00:00.000Z' },
      accounts: [{ provider: 'github', url: 'https://github.com/ada' }],
    });
  });
  it.each([
    'organizations',
    'segments',
    'tags',
    'providers',
    'customFields',
    'memberships',
  ] as const)('prefers the name of %s to a company alias', (dataset) => {
    const name = (row: object) =>
      normalizeMigrationRecord({ id: 's', ...row }, { ...file, dataset }).name;
    for (const key of ['companyName', 'Company Name', 'organizationName', 'Organization Name'])
      expect(name({ [key]: 'Orbit' })).toBe(dataset === 'organizations' ? 'Orbit' : undefined);
    expect(name({ organization_name: 'Orbit' })).toBe('Orbit');
    for (const key of ['Name', 'NAME']) {
      expect(
        normalizeMigrationRecord(
          { id: 's', [key]: 'VIP', company_name: 'Orbit' },
          { ...file, dataset },
        ).name,
      ).toBe('VIP');
    }
  });
  it('exhausts explicit organization domains before trying a valid website', () => {
    const org = (row: object) =>
      normalizeMigrationRecord({ id: 'o', ...row }, { ...file, dataset: 'organizations' });
    for (const key of ['Company Domain', 'COMPANY-DOMAIN', 'Organization.Domain']) {
      expect(org({ [key]: 'orbit.test', website: 'other.test' }).domain).toBe('orbit.test');
    }
    expect(org({ website: 'n/a' }).domain).toBeUndefined();
    expect(org({ website: 'www.orbit.test/jobs' }).domain).toBe('orbit.test');
  });
  it('keeps actor identity but drops profile and custom text on activity-shaped contact rows', () => {
    for (const key of ['Activity-Timestamp', 'activityTime', 'Occurred At']) {
      const columnWarnings = new Set<string>();
      const record = normalizeMigrationRecord(
        {
          contact_token: 't',
          full_name: 'Ada',
          [key]: '',
          activity_type: 'message',
          title: 'PRIVATE',
          bio: 'PRIVATE',
          description: 'PRIVATE',
          Free: 'PRIVATE',
          customFields: { note: 'PRIVATE' },
          jobHistory: [{ title: 'PRIVATE' }],
        },
        { ...file, columnWarnings, customColumns: ['Free', 'title'] },
      );
      expect(record).toMatchObject({ id: 'token:t', name: 'Ada', customFields: {} });
      expect(JSON.stringify(record)).not.toContain('PRIVATE');
      expect(record.warnings).toEqual([expect.stringMatching(/activity timestamp/i)]);
      expect(columnWarnings.size).toBe(0);
    }
  });
  it('excludes message descriptions with a date and activity URL from contact bios', () => {
    const row = {
      'Contact ID': 'c_1',
      Type: 'message',
      Source: 'Slack',
      Description: 'Can we move the meeting?',
    };
    const url = 'https://example.slack.com/archives/C123/p123';
    for (const date of ['Date', 'Timestamp']) {
      const dated = { ...row, [date]: '2026-01-01T00:00:00Z' };
      for (const key of ['Activity URL', 'activity_url']) {
        const record = normalizeMigrationRecord({ ...dated, [key]: url }, file);
        expect(record.attributes.bio).toBeUndefined();
        expect(record.warnings).toContainEqual(expect.stringMatching(/activity timestamp/i));
      }
      expect(normalizeMigrationRecord({ ...dated, url }, file).attributes.bio).toBe(
        row.Description,
      );
    }
  });
  it('requires activity-specific headers alongside generic dates', () => {
    for (const date of ['Date', 'Timestamp']) {
      const row = {
        id: 'c',
        type: 'person',
        [date]: extractedAt,
        Description: 'text',
        customFields: { note: 'text' },
      };
      expect(contact(row, 's3').attributes.bio).toBe('text');
      for (const key of ['Activity Type', 'activityType', 'activity-id', 'Activity ID']) {
        const record = contact({ ...row, [key]: 'message' }, 's3');
        expect(record.attributes.bio).toBeUndefined();
        expect(record.customFields).toEqual({});
      }
    }
  });
  it('limits new normalized profile attributes without rejecting old records', () => {
    const base = { version: 1, id: 'a', extractedAt };
    for (const dataset of ['activities', 'organizations', 'tags']) {
      for (const attributes of [{ bio: 'text' }, { website: 'https://a.test' }])
        expect(MigrationRecord.safeParse({ ...base, dataset, attributes }).success).toBe(false);
      expect(
        MigrationRecord.safeParse({
          ...base,
          dataset,
          attributes: { title: 'old', avatar_url: 'bare' },
        }).success,
      ).toBe(true);
    }
    for (const website of ['not a URL', 'ftp://example.test', 'example.test'])
      expect(
        MigrationRecord.safeParse({ ...base, dataset: 'contacts', attributes: { website } })
          .success,
      ).toBe(false);
    expect(
      MigrationRecord.safeParse({
        ...base,
        dataset: 'contacts',
        attributes: { bio: 'Ada', website: 'http://ada.test' },
        customFields: { message_text: 'old', 'Lead  Score': 1 },
      }).success,
    ).toBe(true);
  });
  it('excludes folded private headers from raw custom fields, selected columns and warnings', () => {
    const keys = [
      'Lead  Score',
      'Lead...Score',
      'P.h.o.n.e',
      'Message',
      'message_text',
      'Last message',
      'lastMessageText',
      'First Message',
      'Message Preview',
      'Last Message Preview',
      'latestMessagesSnippet',
      'Recent-Messages-Text',
      'Messages',
      '会社 Message Preview',
      'Text',
    ];
    for (const dialect of ['api', 'cli'] as const) {
      const customFields = { 'Message Preview': 'note' };
      expect(
        normalizeMigrationRecord({ id: 'c', customFields }, { ...file, dialect }).customFields,
      ).toEqual(customFields);
    }
    const privateValues = Object.fromEntries(keys.map((key) => [key, 'PRIVATE']));
    const columnWarnings = new Set<string>();
    const record = normalizeMigrationRecord(
      {
        id: 'c',
        ...privateValues,
        'Custom Fields': { ...privateValues, 'Message count': 3 },
        'Preferred messenger': 'Slack',
        'Lead---Score': 'PRIVATE',
        NPS: 9,
      },
      { ...file, columnWarnings, customColumns: [...keys, 'Preferred messenger', 'Custom Fields'] },
    );
    expect(record.customFields).toEqual({ 'Message count': 3, 'Preferred messenger': 'Slack' });
    expect([...columnWarnings]).toEqual([expect.stringContaining('NPS')]);
    expect(JSON.stringify(record)).not.toContain('PRIVATE');
  });
  it('rejects placeholder handles, emails and conflicting account hosts and supplies avatar schemes', () => {
    const record = normalizeMigrationRecord(
      {
        id: 'c',
        'Twitter URL': 'https://github.com/ada',
        'Discord Username': 'n/a',
        'LinkedIn Handle': 'someone@gmail.com',
        github: 'none',
        slack: '-',
        Avatar: 'images.example/ava.jpg',
        'X URL': 'stray',
        profiles: [
          { type: 'github', url: 'www.linkedin.com/in/ada' },
          { type: 'discord', value: 'none' },
        ],
      },
      file,
    );
    expect(record.accounts).toEqual([]);
    expect(contact({ 'X URL': 'unrelated', 'LinkedIn Username': 'other' }, 's3').accounts).toEqual(
      [],
    );
    expect(record.warnings).toContainEqual(expect.stringMatching(/platform/));
    expect(record.attributes.avatar_url).toBe('https://images.example/ava.jpg');
    expect(contact({ github: '@Ada', discord: 'Ada#1234' }, 's3').accounts).toEqual([
      { provider: 'github', handle: '@Ada' },
      { provider: 'discord', handle: 'Ada#1234' },
    ]);
  });
  it('checks file platform hosts and handle whitespace separately from profiles', () => {
    const row = {
      id: 'c',
      'GitHub URL/Handle': 'https://gitlab.com/ada',
      'Twitter Handle': 'this is actual text',
      linkedin: 'linkedin.com.example/ada',
      slack: 'https://example.org/team',
      discord: 'https://example.org/user',
      profiles: [{ type: 'github', url: 'https://gitlab.com/ada' }],
    };
    const record = normalizeMigrationRecord(row, file);
    expect(record.accounts).toEqual([{ provider: 'github', url: 'https://gitlab.com/ada' }]);
    expect(record.warnings).toHaveLength(5);
    const other = contact(
      { id: 'c', github: 'two words', twitter: 'https://example.org/ada' },
      's3',
    );
    expect(other.accounts).toEqual([]);
    expect(other.warnings).toHaveLength(2);
    expect(
      contact(
        { slack: 'team.slack.com/user', twitter: 'x.com/ada', discord: 'discord.gg/team' },
        's3',
      ).accounts,
    ).toHaveLength(3);
  });
  it('keeps an explicit custom region beside the geographic region', () => {
    for (const region of ['EMEA', null]) {
      const record = contact({ id: 'c', customFields: { region }, State: 'CA' }, 's3');
      expect(record.customFields.region).toBe(region);
      expect(record.attributes.location_region).toBe('CA');
      expect(record.warnings).toEqual([expect.stringMatching(/region/i)]);
    }
    const row = { id: 'c', customFields: { region: 'EMEA' } };
    expect(contact({ ...row, location: { region: 'CA' } }, 's3').customFields.region).toBe('EMEA');
    expect(contact({ ...row, State: 'EMEA' }, 's3').warnings).toEqual([]);
  });
  it.each([
    [
      { id: 'c_1', City: 'Portland', State: 'OR', Location: 'Portland, OR' },
      { location_city: 'Portland', location_region: 'OR' },
    ],
    [
      { id: 'c_2', City: 'Portland', Location: 'Portland, Maine, United States' },
      { location_city: 'Portland', location_region: 'Maine', location_country: 'United States' },
    ],
    [
      { id: 'c_4', City: 'Paris', Location: 'Paris, France' },
      { location_city: 'Paris', location_country: 'France' },
    ],
  ])('fills missing contact location parts for %j', (row, expected) => {
    const columnWarnings = new Set<string>();
    expect(normalizeMigrationRecord(row, { ...file, columnWarnings }).attributes).toEqual(expected);
    expect(columnWarnings.size).toBe(0);
  });
  it('reports a conflicting country without borrowing the region', () => {
    const columnWarnings = new Set<string>();
    const record = normalizeMigrationRecord(
      {
        id: 'c_3',
        City: 'London',
        Country: 'United Kingdom',
        location: { city: 'London', region: 'Ontario', country: 'Canada' },
      },
      { ...file, dialect: 's3', columnWarnings },
    );
    expect(record.attributes).toEqual({
      location_city: 'London',
      location_country: 'United Kingdom',
    });
    expect(record.customFields.region).toBeUndefined();
    expect([...columnWarnings]).toEqual([expect.stringContaining('Column not imported: location')]);
  });
  it('only borrows a country from a location with the same city', () => {
    for (const location of ['Montréal, Canada', { city: 'Montréal', country: 'Canada' }]) {
      const columnWarnings = new Set<string>();
      const read = (City: string) =>
        normalizeMigrationRecord(
          { id: 'c', City, 'Raw Location': location },
          { ...file, columnWarnings },
        );
      expect(read('MONTREAL').attributes.location_country).toBe('Canada');
      expect(columnWarnings.size).toBe(0);
      expect(read('London').attributes).toEqual({ location_city: 'London' });
      expect([...columnWarnings]).toEqual([expect.stringContaining('Raw Location')]);
    }
    expect(
      contact({ City: 'London', location: { country: 'Canada' } }, 's3').attributes
        .location_country,
    ).toBeUndefined();
  });
  it('keeps the combined country beside an explicit city, and reports region as a custom value', () => {
    const row = { id: 'c', Location: 'Paris, France', Region: 'Île-de-France' };
    expect(contact({ ...row, City: 'Paris' }, 's3')).toMatchObject({
      attributes: {
        location_city: 'Paris',
        location_country: 'France',
        location_region: row.Region,
      },
      customFields: { region: row.Region },
    });
    expect(contact(row, 's3').attributes).toEqual({
      location: row.Location,
      location_region: row.Region,
    });
  });
  it('reports conflicting spellings but skips redundant names and joins segment lists', () => {
    const columnWarnings = new Set<string>();
    const record = normalizeMigrationRecord(
      {
        id: 'c',
        full_name: 'Ada',
        first_name: 'Ada',
        last_name: 'Byron',
        Name: 'Bee',
        'Full Name': 'Ada',
        segments: 'B',
        segment_names: 'A;B',
        profiles: 'https://github.com/ada',
        Profiles: 'https://github.com/bee',
        'Custom Fields': 'bad',
        jobHistory: 'bad',
      },
      { ...file, columnWarnings },
    );
    expect(record.segments).toEqual(['B', 'A']);
    expect([...columnWarnings].map((w) => w.split('. Add')[0])).toEqual(
      ['Custom Fields', 'Name', 'Profiles', 'jobHistory'].map(
        (key) => `Column not imported: ${key}`,
      ),
    );
  });
  it('keeps the details of a contact exported with column labels', () => {
    const columnWarnings = new Set<string>();
    const context = {
      columnWarnings,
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
    expect(record.warnings).toEqual([]);
    expect([...columnWarnings]).toEqual([
      'Column not imported: Location. Add it to customColumns in manifest.json to keep it.',
      'Column not imported: Renewal Quarter. Add it to customColumns in manifest.json to keep it.',
    ]);
    expect(JSON.stringify(record)).not.toContain('PRIVATE');
  });
  it('keeps repeated warnings up to the limit and rejects overflow for API and CLI', () => {
    for (const dialect of ['product', 's3', 'api', 'cli'] as const) {
      const read = (n: number) =>
        normalizeMigrationRecord({ id: 'c', profiles: Array(n).fill('bad') }, { ...file, dialect });
      expect(read(100).warnings).toEqual(
        Array(100).fill('Unrecognized account reference excluded.'),
      );
      if (dialect === 'api' || dialect === 'cli') expect(() => read(101)).toThrow();
      else expect(read(101).warnings).toHaveLength(1);
    }
  });
  it('never names a contact after their company, and bounds repeated file warnings', () => {
    const wide = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`Column ${i}`, 'x']));
    const record = contact(
      {
        contact_tokens: 't1',
        organization_name: 'Orbit',
        profiles: Array(150).fill('bad'),
        ...wide,
      },
      's3',
    );
    expect(record.name).toBeUndefined();
    for (const dialect of ['s3', 'product', 'api', 'cli'] as const)
      for (const key of ['organization_name', 'Organization Name', 'companyName'])
        expect(contact({ id: 'c_1', [key]: 'Orbit' }, dialect).name).toBeUndefined();
    expect(record.attributes.company).toBe('Orbit');
    expect(record.warnings).toEqual(['Unrecognized account reference excluded.']);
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
    dialect: 's3' | 'product' | 'api' | 'cli',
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
  it('keeps ordinary discrepancies first and discloses missing columns across pages', () => {
    const page = (start: number, count: number) => {
      const warnings = new Set<string>();
      for (let i = 0; i < count; i++) reportColumn(warnings, `Field ${start + i}`);
      return [...warnings];
    };
    const full = [...page(0, 50), ...page(50, 50)];
    expect(streamWarnings(new Set(full))).toEqual(full);
    const overflow = streamWarnings(new Set([...page(0, 50), ...page(50, 51)]));
    expect(overflow).toHaveLength(100);
    expect(overflow.at(-1)).toMatch(/^More columns were not imported/);
    for (const previous of [full, overflow]) {
      const next = streamWarnings(new Set([...previous, 'Incomplete export.']));
      expect(next).toEqual(['Incomplete export.', ...full.slice(0, 98), overflow.at(-1)]);
    }
    const ordinary = Array.from({ length: 101 }, (_, i) => `Note ${i}`);
    expect(streamWarnings(new Set(ordinary))).toEqual(ordinary.slice(0, 100));
  });
  it('reports at most 50 distinct column names per page and keeps wide pages small', async () => {
    const headers = Array.from({ length: 51 }, (_, i) => `${'東'.repeat(198) + (10 + i)}extra`);
    const body = [
      ['id', ...headers].join(','),
      ...Array.from({ length: 501 }, (_, i) => [i, ...headers.map(() => 'x')].join(',')),
    ].join('\n');
    const dir = await bundle(body, 'csv', 'product', 501);
    try {
      const source = await openMigrationBundle(dir);
      const first = MigrationPage.parse(await source.page('contacts', null));
      expect(first.records).toHaveLength(500);
      expect(first.rejected).toBe(0);
      expect(first.records.every((row) => !row.warnings.length)).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThan(8 * 1024 * 1024);
      expect(new Set(first.warnings).size).toBe(51);
      expect(first.warnings[0]).toContain(`${'東'.repeat(198)}10.`);
      expect(first.warnings[0]).not.toContain('extra');
      expect(first.warnings.at(-1)).toMatch(/More columns/);
      expect((await source.page('contacts', first.nextCursor)).warnings).toEqual(first.warnings);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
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
