import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AnalyticsSinkConfig,
  COMPANY_PROPERTIES,
  CONTACT_PROPERTIES,
} from '@ocmgr/connector-catalogue/browser';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { useLayoutEffect } from 'react';
import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { Connection } from '../src/api/client.js';
import { SourcePresence } from '../src/screens/Presence.js';
import { deferredResponse, mountAt } from './render.js';
import {
  DEFAULT_AUTH,
  MEMBER,
  ORGANISATIONS,
  ROUTING_RULES,
  reset,
  SEGMENTS,
  SETTINGS,
  SINKS,
  STATS,
  server,
  setAuth,
  TAGS,
} from './server.js';
import { SOURCE_FIXTURES } from './source-fixtures.js';

// Some screens always offer Save. Observe the real hook's committed state as well as the DOM.
const dirty = new Set<object>();
vi.mock('../src/lib/use-edit-form.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/lib/use-edit-form.js')>();
  return {
    ...real,
    useEditForm(...args: Parameters<typeof real.useEditForm>) {
      const form = real.useEditForm(...args);
      useLayoutEffect(() => {
        if (!form.dirty && !form.conflicts.length) return;
        dirty.add(form);
        return () => {
          dirty.delete(form);
        };
      });
      return form;
    },
  };
});

// For runtime keys (connector settings, report parameters, etc.) TypeScript
// cannot check that a label was supplied for each conflicting field.
vi.mock('../src/ui/EditConflicts.js', async (importOriginal) => {
  const { EditConflicts } = await importOriginal<typeof import('../src/ui/EditConflicts.js')>();
  return {
    EditConflicts(props: Parameters<typeof EditConflicts>[0]) {
      for (const key of props.conflicts) expect(props.labels[key], key).toBeTruthy();
      return <EditConflicts {...props} />;
    },
  };
});

type Tools = Map<string, { input: { shape: { expected: { parse(value: unknown): unknown } } } }>;
let tools: Tools;
beforeAll(async () => {
  // Import the server's actual schemas only in this suite, never in the SPA.
  // Load in Node so server modules resolve file URLs outside jsdom.
  tools = createRequire(import.meta.url)('../../../packages/mcp/dist/tools/index.js').TOOLS_BY_NAME;
  // Pay the lazy route imports once, outside the first case's timeout.
  await Promise.all([
    import('../src/screens/Account.js'),
    import('../src/screens/Attention.js'),
    import('../src/screens/Destinations.js'),
    import('../src/screens/LinkDetail.js'),
    import('../src/screens/Member.js'),
    import('../src/screens/Organisation.js'),
    import('../src/screens/Organisations.js'),
    import('../src/screens/Outcomes.js'),
    import('../src/screens/Reports.js'),
    import('../src/screens/Segments.js'),
    import('../src/screens/Settings.js'),
    import('../src/screens/Source.js'),
    import('../src/screens/Tags.js'),
  ]);
}, 30_000);

beforeEach(reset);
type View = ReturnType<typeof mountAt>;
type Data = (value: string, other: boolean) => object;
type Row = {
  form: string;
  entry?: string;
  route: string;
  read: string;
  write?: string;
  method?: 'put' | 'post';
  setup?: () => void;
  data: Data;
  reply?: Data;
  // List reads return a collection, but the write answers with the edited record.
  item?: string;
  open?: (view: View, value: string) => Promise<void>;
  field: string;
  values?: [string, string, string];
  other: [string, string] | string;
  conflict?: string;
  save: string;
  body: object;
  beforeSave?: (view: View) => Promise<void>;
  binary?: string;
  // Inline settings without a cancel button are closed and reopened at their route.
  cancel?: string;
  reopen?: Row['open'];
  confirm?: string;
  proposal?: string;
  closes?: string;
  scope?: string;
  choices?: Choices;
};
type Choices = {
  url: string;
  data: (ids: string[]) => object;
  label: string;
  ids: [string, string];
};
const one = 'Only one editable field';
const two = 'With two possible values a server change matches the draft';
const click =
  (text: string) =>
  async ({ user }: View) => {
    await user.click(await screen.findByText(text));
  };
const button =
  (name: string) =>
  async ({ user }: View) => {
    await user.click(await screen.findByRole('button', { name }));
  };
const source = '/sources/c1?tab=settings';
const endpoint = '/v1/connections/c1';
function connection(kind: string) {
  const piece = kind.startsWith('piece:') && kind !== 'piece:hubspot';
  server.use(
    http.get('/v1/connections', () =>
      HttpResponse.json({
        connections: [
          {
            ...SOURCE_FIXTURES[0],
            name: kind,
            kind: piece ? 'generic' : kind,
            connector: kind,
            authKind: 'secret',
          },
        ],
      }),
    ),
    http.post(`${endpoint}/backfill`, () => HttpResponse.json({ status: 'enqueued' })),
    http.post(`${endpoint}/verify`, () => HttpResponse.json({ ok: true, details: {} })),
  );
}
function connector(kind: string, config: Data, row: Omit<Row, 'route' | 'read' | 'data'>): Row {
  return {
    ...row,
    route: source,
    read: endpoint,
    setup: () => {
      connection(kind);
      row.setup?.();
      server.use(http.get('/v1/tracked-links/:id/qr', () => HttpResponse.text('<svg/>')));
    },
    data: (v, o) => ({ id: 'c1', config: config(v, o), credentials: [], auth: { kind: 'secret' } }),
  };
}
const bool: [string, string, string] = ['false', 'true', 'false'];
const numbers: [string, string, string] = ['12', '24', '36'];
const room = 'a1000000-0000-4000-8000-000000000001';
const discover = `${endpoint}/discover`;
const typeform: Choices = {
  url: discover,
  label: 'Email question',
  ids: ['home', 'work'],
  data: (ids) => ({
    targets: [],
    details: {
      forms: [{ id: 'survey', name: 'Survey' }],
      page: 1,
      hasMore: false,
      form: {
        id: 'survey',
        name: 'Survey',
        emailQuestions: ids.map((ref) => ({ ref, name: ref })),
      },
    },
  }),
};
const connectors: Row[] = [
  connector('dev', (v) => ({ enabled: v === 'true' }), {
    form: 'DevCollection',
    field: 'Sync daily',
    values: bool,
    binary: two,
    other: one,
    save: 'Save',
    body: { config: { enabled: true } },
  }),
  connector('discord', (v, o) => ({ messages: v === 'true', enabled: o }), {
    form: 'CollectionSettings',
    field: 'Read message activity',
    values: bool,
    binary: two,
    other: ['Sync automatically every 15 minutes', 'true'],
    save: 'Save and verify',
    body: { config: { messages: true } },
  }),
  connector('piece:zoom', (v) => ({ webinar_attendance: v, product: 'webinars' }), {
    form: 'ZoomAttendanceSettings',
    open: click('Webinar attendance'),
    field: 'Webinar attendance history',
    values: ['latest', 'all-occurrences', 'latest'],
    binary: two,
    other: one,
    save: 'Save attendance settings',
    body: { config: { webinar_attendance: 'all-occurrences' } },
  }),
  connector('piece:hubspot', (v) => ({ crmClears: v === 'true' ? 'retract' : 'retain' }), {
    form: 'CrmClearsSetting',
    field: 'Stop showing values cleared in HubSpot',
    values: bool,
    binary: two,
    other: one,
    save: 'Save clear handling',
    body: { config: { crmClears: 'retract' } },
  }),
  connector(
    'piece:hubspot',
    (v, o) => ({
      hubspotProperties: {
        company: { employees: v },
        contact: { title: o ? 'job' : 'title_field' },
      },
    }),
    {
      form: 'HubspotSettings',
      open: async (v) => {
        await click('Company properties')(v);
        await click('Contact properties')(v);
      },
      field: 'Company employees',
      other: ['Contact title', 'job'],
      save: 'Save and verify',
      body: {
        config: {
          hubspotProperties: {
            company: { ...COMPANY_PROPERTIES, employees: 'mine' },
            contact: { ...CONTACT_PROPERTIES, title: 'job' },
          },
        },
      },
    },
  ),
  connector('piece:snowflake', (v, o) => ({ schema: v, table: o ? 'NEW' : 'OLD' }), {
    form: 'SnowflakeSettings',
    field: 'Schema',
    other: ['Members table', 'NEW'],
    save: 'Save table settings',
    body: { config: { schema: 'mine' } },
  }),
  connector('bettermode', (v) => ({ spaceIds: [v] }), {
    form: 'BettermodeSettings',
    field: 'Space IDs',
    other: one,
    save: 'Save scope',
    body: { config: { spaceIds: ['mine'] } },
  }),
  connector('csv', (v) => ({ path: v }), {
    form: 'AccessSettings',
    field: 'Import path',
    other: one,
    save: 'Import newer export',
    body: { config: { path: 'mine' } },
  }),
  connector('generic', (v, o) => ({ dedupeKey: v, trusted: o }), {
    form: 'GenericSourceSettings',
    values: ['/old', '/mine', '/new'],
    field: 'Delivery ID JSON pointer',
    other: ['Trust pushed email verification', 'true'],
    save: 'Save mapping settings',
    body: { config: { dedupeKey: '/mine' } },
  }),
  connector('circle', (v, o) => ({ courseIds: [v], headlessMemberId: o ? '3' : '2' }), {
    form: 'CircleCourses',
    field: 'Course IDs',
    values: numbers,
    open: click('Course quiz results'),
    other: ['Admin community member ID', '3'],
    save: 'Save course settings',
    body: { config: { headlessMemberId: '3', courseIds: ['24'] } },
  }),
  connector(
    'circle',
    (v, o) => ({
      headlessMemberId: '2',
      chatAccessCheck: { spaceId: v, roomUuid: room, threadId: o ? '3' : '2' },
    }),
    {
      form: 'CircleChatCheck',
      field: 'Chat space ID',
      values: numbers,
      open: click('Selected chat space'),
      other: ['Chat thread ID (optional)', '3'],
      save: 'Save and check chat access',
      body: {
        config: {
          headlessMemberId: '2',
          chatEnabled: false,
          chatAccessCheck: { spaceId: '24', roomUuid: room, threadId: '3' },
        },
      },
    },
  ),
  connector(
    'circle',
    (v, o) => ({
      headlessMemberId: v,
      attendanceEvents: [{ eventId: o ? '2' : '1', spaceId: '30' }],
    }),
    {
      form: 'CircleAttendance',
      field: 'Admin community member ID',
      values: numbers,
      open: click('Live-event attendance'),
      other: 'Events are displayed as a list and checked in the request',
      conflict: 'Admin member ID',
      save: 'Save attendance events',
      body: {
        config: { headlessMemberId: '24', attendanceEvents: [{ eventId: '2', spaceId: '30' }] },
      },
    },
  ),
  connector('circle', (v, o) => ({ pageSize: Number(v), posts: o }), {
    form: 'SettingsForm',
    setup: () =>
      server.use(
        http.get('/v1/connectors/circle', () =>
          HttpResponse.json({
            kind: 'circle',
            inputs: [
              { kind: 'boolean', name: 'posts', label: 'Posts' },
              { kind: 'json', name: 'pageSize', label: 'Page size' },
            ],
          }),
        ),
      ),
    open: click('Advanced limits'),
    field: 'Page size',
    values: numbers,
    other: ['Posts', 'true'],
    save: 'Save collection settings',
    body: { config: { pageSize: 24 } },
  }),
  ...[false, true].map((all) =>
    connector(
      'piece:typeform',
      (v, o) => {
        const fields = { identity_field: v, email_field_ref: o ? 'home' : 'work' };
        return all
          ? { form_mode: 'all', form_overrides: { survey: fields } }
          : { form_id: 'survey', ...fields };
      },
      {
        form: all ? 'AllFormSettings' : 'SingleFormSettings',
        choices: typeform,
        open: async ({ user }) => {
          if (all)
            await user.selectOptions(
              await screen.findByLabelText('Form'),
              await screen.findByRole('option', { name: 'Survey' }),
            );
          else await user.click(await screen.findByText('Advanced identity settings'));
        },
        field: 'Hidden member ID field',
        other: ['Email question', 'home'],
        save: 'Save and verify',
        body: {
          config: all
            ? { form_overrides: { survey: { identity_field: 'mine' } } }
            : { form_id: 'survey', email_field_ref: 'home', identity_field: 'mine' },
        },
      },
    ),
  ),
];

const person = '/v1/members/mem-1';
const member = '/members/mem-1';
const org = '/organisations/domain%3Alattice.com?tab=about';
const settings = '/v1/settings';
const get = (path: string, data: object) =>
  server.use(http.get(path, () => HttpResponse.json(data)));
const report = (name: string, other: boolean) => ({
  id: room,
  name,
  description: other ? 'after' : 'before',
  params: {},
  sql: 'select 1',
  chart: null,
  tags: [],
  created_by: 'user:ada',
  created_by_label: 'Ada',
  chart_type: 'Table',
  updated_at: '2026-09-15T00:00:00Z',
});
function connections(label: string, first: string, kind = 'slack'): Choices {
  return {
    label,
    url: '/v1/connections',
    ids: [first, 'second'],
    data: (ids) => ({
      connections: ids.map((id) => ({
        ...SOURCE_FIXTURES[0],
        kind,
        connector: kind,
        name: id,
        id,
      })),
    }),
  };
}
const preferences = (time: string, enabled: boolean) => ({
  target: 'personal',
  connection: room,
  destination: 'U1',
  enabled,
  events: ['opened'],
  daily: ['assign'],
  first_failure: false,
  summary: true,
  time,
  timezone: 'Europe/London',
});

const stamp = '2026-11-20T00:00:00Z';
const link = {
  id: room,
  host: 'go.example.org',
  hostKind: 'pool',
  slug: 'news',
  url: 'https://go.example.org/news',
  targetUrl: 'https://example.org',
  finalUrl: 'https://example.org',
  source: 'newsletter',
  utm: {},
  slugs: [],
  counts: { clicks: 1, scans: 0, conversions: 0, uniqueClicks: 1 },
  archivedAt: null,
  createdAt: stamp,
  updatedAt: stamp,
};
function destination() {
  get('/v1/events', { eventsDeliverySince: null, events: [] });
  get('/v1/destinations', { configured: true, hosted: false, destinations: [] });
  get('/v1/destinations/types', {
    types: [
      {
        type: 'n8n',
        label: 'n8n',
        credentialFields: [],
        configFields: [
          { key: 'workflow', label: 'Workflow', type: 'text', required: true, sensitive: false },
        ],
      },
    ],
  });
  get('/v1/events/topics', {
    topics: [{ topic: 'member.created', description: 'Member', sample: {} }],
  });
  get('/v1/events/subscriptions/triggers', {
    events: [
      { name: 'member.created', inputSchema: { properties: { tag_id: { type: 'string' } } } },
    ],
  });
  get('/v1/events/attempts', { attempts: [] });
  server.use(
    http.post('/v1/destinations/volume', () =>
      HttpResponse.json({ eventsLast7Days: 0, highVolume: false }),
    ),
  );
}
const security = '/settings?section=security';
const issuer = 'https://acme.okta.com';
const domain = 'acme.test';
const provider = {
  domain,
  issuer,
  providerId: 'sso-1',
  enabled: true,
  clientId: 'client',
  status: 'verified',
  clientSecretSet: true,
  redirectUri: `${issuer}/redirect`,
  startUrl: `${issuer}/start`,
};
const metadata = {
  acsUrl: issuer,
  entityId: issuer,
  entryPoint: issuer,
  idpMetadataUrl: issuer,
  metadataUrl: issuer,
  attributes: ['email'],
  certificates: [],
};
const registration = { id: 'one', workspaceId: 'ws-1', createdAt: stamp, updatedAt: stamp };
function identity() {
  get('/v1/sso/domains', {
    domains: [
      { domain, status: 'verified', usedForSso: true, txt: { name: 'record', value: 'value' } },
    ],
  });
  get('/v1/sso/provider', { provider: null });
  get('/v1/agent-connections', { connections: [] });
  get('/v1/idp/trust', { issuers: [] });
  get('/v1/idp/clients', { clients: [] });
}
const menu = (name: string) => async (v: View) => {
  await button(`Actions for ${name}`)(v);
  await v.user.click(await screen.findByRole('menuitem', { name: 'Edit' }));
};
const servers = '/v1/gateway-servers';
const policy = (limit: string, o: boolean) => ({
  tools: [],
  fields: ['email'],
  act_only: false,
  embed: false,
  max_members_per_call: Number(limit),
  require_plan_over: o ? 7 : 5,
});
const shop = {
  id: room,
  display_name: 'old',
  slug: 'old-slug',
  policy_revision: 1,
  policy: policy('12', false),
  status: 'connected',
  connected: true,
  kind: 'mcp',
  auth_mode: 'oauth2',
  url: issuer,
  gateway_url: `${issuer}/gateway`,
  created_at: stamp,
  updated_at: stamp,
  deleted_at: null,
};
const gateway = {
  route: '/settings?section=agents',
  read: servers,
  write: `${servers}/${room}`,
  scope: 'dialog',
  open: button('Open old'),
  confirm: 'Discard changes',
  setup: () => {
    get(settings, { ...SETTINGS, agent_privacy: 'pseudonymous' });
    get('/v1/resolutions', { resolutions: [] });
  },
};
const lookup = { tool: 'lookup', fingerprint: 'a'.repeat(64) };
const rules = (value: string, o: boolean) => [
  { ...lookup, inputs: { '/to': [value], '/recipient': [o ? 'name' : 'email'] } },
];
const review = {
  id: 'request',
  server: room,
  state: 'pending',
  rules: rules('title', true),
  revision: 1,
};
function actions() {
  gateway.setup();
  setAuth({ workflows: true });
  get(`${servers}/${room}/actions`, {
    id: room,
    revision: 1,
    actions: [
      {
        ...lookup,
        supported: true,
        inputs: ['/to', '/recipient'].map((path) => ({ path, type: 'string', required: false })),
      },
    ],
  });
  get('/v1/gateway-requests/request', review);
}
const definition = (other: boolean) => ({
  start: 'first',
  goal: 'segment',
  goalSegment: room,
  hours: other ? 168 : 720,
  match: 'all',
  manual: false,
  audience: [],
  action: 'welcome',
  once: true,
});
const counts = { met: 3, missed: 7, pending: 20, incomplete: 4, excluded: 2, acted: 0, before: 0 };
function outcome() {
  get(`/v1/outcomes/${room}`, {
    revision: 1,
    counts,
    definition: definition(false),
    entries: [],
    next: null,
  });
  server.use(
    http.post('/v1/outcomes/preview', () =>
      HttpResponse.json({ candidates: 0, eligible: 0, note: '' }),
    ),
  );
}

const project = { id: 'conn-hubspot', kind: 'posthog-analytics', connector: 'posthog-analytics' };
const analyticsSink = (config: object) => ({
  ...SINKS[0],
  kind: 'analytics',
  mapping: 'posthog',
  subject: 'activity',
  topics: ['activity.created'],
  config,
});

const rows: Row[] = [
  ...connectors,
  {
    form: 'ReportTagEditor',
    item: 'reports',
    route: `/reports?open=${room}`,
    read: '/v1/reports',
    write: `/v1/reports/${room}`,
    setup: () =>
      server.use(
        http.post('/v1/reports/:id/run', () =>
          HttpResponse.json({ rows: [], columns: [], duration_ms: 1 }),
        ),
      ),
    data: (v, o) => ({
      reports: [
        {
          ...report('Weekly', false),
          tags: [...(v === 'true' ? ['Growth'] : []), ...(o ? ['Board'] : [])],
        },
        { ...report('Monthly', false), id: 'other', tags: ['Growth', 'Board'] },
      ],
    }),
    field: 'Growth',
    values: bool,
    binary: 'Tag membership is binary. Independent additions and removals merge.',
    open: button('Edit tags'),
    cancel: 'Cancel',
    save: 'Save tags',
    body: { add_tags: ['Growth'] },
    other: ['Board', 'true'],
    closes: 'Returns to report',
  },

  {
    form: 'LinkDialog',
    entry: 'list',
    route: '/links',
    read: '/v1/tracked-links',
    write: `/v1/tracked-links/${room}`,
    setup: () =>
      get('/v1/stats', {
        ...STATS,
        trackedLinks: { enabled: true, hosts: [{ host: 'go.example.org', kind: 'pool' }] },
      }),
    data: (v, o) => ({
      links: [{ ...link, channel: o ? 'docs' : 'newsletter', note: 'abc', campaign: v }],
    }),
    item: 'links',
    scope: 'Edit link',
    open: async ({ user }) => {
      await user.click(
        await screen.findByRole('button', { name: 'Actions for go.example.org/news' }),
      );
      await user.click(await screen.findByRole('menuitem', { name: 'Edit' }));
    },
    cancel: 'Cancel',
    closes: 'Returns to list',
    field: 'Campaign',
    other: ['Channel', 'docs'],
    save: 'Save',
    body: { id: room, campaign: 'mine' },
  },
  ...[true, false].map(
    (dialog): Row => ({
      form: dialog ? 'LinkDialog' : 'Note',
      entry: 'detail',
      route: `/links/${room}`,
      read: `/v1/tracked-links/${room}`,
      setup: () =>
        get('/v1/stats', {
          ...STATS,
          trackedLinks: { enabled: true, hosts: [{ host: 'go.example.org', kind: 'pool' }] },
        }),
      data: (v, o) => ({
        ...link,
        note: dialog ? 'abc' : v,
        campaign: dialog ? v : null,
        channel: o ? 'docs' : 'newsletter',
      }),
      ...(dialog
        ? { scope: 'Edit link', open: button('Edit'), cancel: 'Cancel', closes: 'Returns to link' }
        : { cancel: 'Cancel' }),
      field: dialog ? 'Campaign' : 'Note',
      other: dialog ? ['Channel', 'docs'] : one,
      save: dialog ? 'Save' : 'Save note',
      body: dialog ? { id: room, campaign: 'mine' } : { id: room, note: 'mine' },
    }),
  ),
  {
    form: 'DestinationForm',
    confirm: 'Discard changes',
    cancel: 'Cancel',
    route: '/settings?section=destinations&destination=cr_edit',
    read: '/v1/destinations/cr_edit',
    setup: destination,
    data: (v, o) => ({
      id: 'cr_edit',
      recentFailures: 0,
      type: 'n8n',
      topics: ['member.created'],
      disabledAt: null,
      config: { workflow: v },
      filters: { 'member.created': { tag_id: o ? 'a' : 'b' } },
    }),
    choices: {
      label: 'member.created tag_id',
      url: '/v1/tags',
      ids: ['a', 'b'],
      data: (ids) => ({
        tags: ids.map((id) => ({ ...TAGS[0], id, name: id })),
        total: ids.length,
        limit: 200,
      }),
    },
    open: button('Edit'),
    field: 'Workflow',
    other: ['member.created tag_id', 'a'],
    save: 'Save changes',
    body: { config: { workflow: 'mine' } },
    closes: 'Returns to destination',
  },
  ...[false, true].map(
    (saml): Row => ({
      form: saml ? 'SamlProviderSheet' : 'SsoProviderSheet',
      cancel: 'Close dialog',
      route: security,
      read: '/v1/sso/provider',
      method: 'put',
      setup: identity,
      data: (v, o) => ({
        provider: {
          ...provider,
          protocol: saml ? 'saml' : 'oidc',
          preset: saml ? 'saml' : 'oidc',
          displayName: v,
          tokenAuthOverride: o ? 'post' : null,
          saml: saml ? { ...metadata, emailAttribute: o ? 'mail' : 'email' } : null,
        },
      }),
      field: 'Display name',
      open: button('Edit'),
      other: saml ? ['Email attribute', 'mail'] : ['Token authentication', 'post'],
      save: 'Save changes',
      body: saml
        ? { domain, protocol: 'saml', displayName: 'mine', emailAttribute: 'mail', enabled: true }
        : {
            domain,
            issuer,
            clientId: 'client',
            preset: 'oidc',
            displayName: 'mine',
            tokenAuth: 'post',
            enabled: true,
          },
      closes: 'Returns to security',
    }),
  ),
  {
    form: 'GatewayClientSheet',
    item: 'clients',
    cancel: 'Cancel',
    route: security,
    setup: identity,
    read: '/v1/idp/clients',
    write: '/v1/idp/clients/one',
    data: (name, o) => ({
      clients: [
        {
          ...registration,
          name,
          clientId: 'kong',
          authMethod: 'client_secret_basic',
          allowedGrants: ['token_exchange'],
          enabled: !o,
        },
      ],
    }),
    open: (v, name) => menu(name)(v),
    scope: 'dialog',
    field: 'Name',
    other: ['Enable now', 'false'],
    save: 'Save changes',
    body: { name: 'mine' },
    closes: 'Closes client',
  },
  {
    form: 'TrustedProviderSheet',
    item: 'issuers',
    cancel: 'Cancel',
    route: security,
    setup: identity,
    read: '/v1/idp/trust',
    write: '/v1/idp/trust/one',
    data: (v, o) => ({
      issuers: [
        {
          ...registration,
          issuer,
          jwksUri: `${issuer}/keys`,
          acceptedAudiences: [v],
          allowedGrants: ['jwt_bearer'],
          enabled: !o,
        },
      ],
    }),
    values: ['https://old.test', 'https://mine.test', 'https://other.test'],
    scope: 'dialog',
    open: menu('Okta'),
    field: 'Tokens must be addressed to',
    conflict: 'Accepted audiences',
    other: ['Enable now', 'false'],
    save: 'Save changes',
    body: { acceptedAudiences: ['https://mine.test'] },
    closes: 'Closes provider',
  },
  {
    form: 'DataAccess',
    item: 'servers',
    cancel: 'Cancel',
    ...gateway,
    method: 'put',
    write: `${servers}/${room}/policy`,
    data: (v, o) => ({ servers: [{ ...shop, policy: policy(v, o) }] }),
    field: 'Members per call',
    values: numbers,
    other: ['Ask for a reviewed plan over', '7'],
    save: 'Save',
    body: { policy: policy('24', true) },
  },
  {
    form: 'Settings',
    item: 'servers',
    cancel: 'Cancel',
    ...gateway,
    open: async (v) => {
      await gateway.open(v);
      await button('Settings')(v);
    },
    data: (v, o) => ({
      servers: [{ ...shop, display_name: v, slug: o ? 'new-slug' : 'old-slug' }],
    }),
    field: 'Display name',
    other: ['Slug', 'new-slug'],
    save: 'Save',
    body: { display_name: 'mine' },
  },
  {
    form: 'Existing',
    proposal: 'Review sends a proposal, leaving subsequent edits open until approval.',
    ...gateway,
    setup: actions,
    method: 'post',
    write: `${servers}/${room}/requests`,
    data: (v, o) => ({
      servers: [
        {
          ...shop,
          policy: {
            ...policy('35', false),
            version: 2,
            generation: 1,
            tools: ['lookup'],
            rules: rules(v, o),
          },
        },
      ],
    }),
    reply: () => review,
    field: 'to',
    values: ['email', 'title', 'phone'],
    conflict: 'Protected action inputs',
    other: ['recipient', 'name'],
    save: 'Review replacement',
    body: { revision: 1, reason: 'setup', rules: rules('title', true) },
  },
  {
    form: 'Builder',
    choices: {
      url: '/v1/outcomes',
      label: 'Target segment',
      ids: [room, 'second'],
      data: (ids) => ({ segments: ids.map((id) => ({ id, name: id })) }),
    },
    route: `/outcomes?plan=${room}`,
    read: '/v1/outcomes',
    method: 'post',
    setup: outcome,
    data: (v, o) => ({
      plans: [
        {
          id: room,
          state: 'active',
          revision: 1,
          name: v,
          definition: definition(o),
          since: stamp,
        },
      ],
      segments: [{ id: room, name: 'Regulars' }],
      summary: [{ ...counts, plan: room, current: true }],
      tags: [],
      rules: [],
      workflows: [],
      starts: [],
      tests: [],
      activities: [],
      sources: [],
      journeys: [],
      milestones: [],
    }),
    reply: (name, o) => ({
      id: room,
      name,
      revision: 2,
      state: 'active',
      definition: definition(o),
    }),
    open: async (v) => {
      await button('Edit tracking')(v);
      await button('Rename outcome')(v);
    },
    field: 'Name',
    other: 'The updated time window is checked in the submitted definition',
    save: 'Save and track',
    body: {
      id: room,
      name: 'mine',
      state: 'active',
      revision: 1,
      definition: definition(true),
      request_key: expect.any(String),
    },
    closes: 'Returns to results',
  },
  ...['PresenceSettings', 'SourcePresence'].map(
    (form): Row => ({
      form,
      route: form === 'PresenceSettings' ? source : '/account',
      setup: () => connection('piece:posthog'),
      read: '/v1/presence',
      item: 'sources',
      method: 'post',
      write: '/v1/presence/sources',
      data: (host, enabled) => ({ sources: [{ connectionId: 'c1', enabled, host }] }),
      field: 'Community hostname',
      values: ['first.org', 'mine.org', 'new.org'],
      other: ['Collect presence', 'true'],
      save: 'Save presence settings',
      body: { connectionId: 'c1', host: 'mine.org', enabled: true },
    }),
  ),

  {
    form: 'JudgmentControl',
    route: '/settings?section=matching',
    read: settings,
    data: (v) => ({ ...SETTINGS, judgmentEnabled: v === 'true' }),
    field: 'Allow judgment and thread tone',
    values: bool,
    binary: two,
    other: one,
    save: 'Save',
    body: { judgment: { enabled: true } },
  },
  {
    form: 'useTeamSettings',
    route: '/settings',
    read: settings,
    data: (v, o) => ({ ...SETTINGS, teamDomains: [v], replySlaHours: o ? 12 : 4 }),
    field: 'Team email domains',
    values: ['first.io', 'mine.io', 'remote.io'],
    other: ['Flag unanswered questions after', '12'],
    save: 'Save changes',
    cancel: 'Cancel',
    body: { team_domains: ['mine.io'] },
  },
  {
    form: 'Enrichment',
    route: '/settings?section=enrichment',
    read: settings,
    setup: () =>
      get('/v1/enrichment/usage', {
        providers: ['pdl', 'apollo'].map((provider) => ({
          provider,
          hasKey: true,
          calls: 1,
          remaining: 1,
        })),
      }),
    data: (v, o) => ({
      ...SETTINGS,
      enrichmentCaps: { pdl: Number(v), apollo: o ? 30 : 15, mcp: 0 },
    }),
    field: 'pdl monthly cap',
    conflict: 'People Data Labs',
    values: numbers,
    other: ['apollo monthly cap', '30'],
    save: 'Save caps',
    body: { enrichment_caps: { pdl: 24, apollo: 30, mcp: 0 } },
  },
  {
    form: 'Row',
    item: 'tags',
    route: '/tags',
    read: '/v1/tags',
    write: '/v1/tags/tag-1',
    data: (v, o) => ({
      tags: [{ ...TAGS[0], name: v, description: o ? 'after' : 'before' }],
      total: 1,
      limit: 200,
    }),
    open: (v, name) => button(`Edit tag ${name}`)(v),
    field: 'Tag name',
    other: ['What it is for', 'after'],
    cancel: 'Cancel',
    save: 'Save',
    body: { name: 'mine' },
    closes: 'Returns to tag list',
  },
  ...['profile', 'merged', 'revealed'].map(
    (entry): Row => ({
      entry,
      form: 'CustomFieldRow',
      item: 'customFields',
      route: entry === 'merged' ? '/members/old-id' : member,
      read: entry === 'merged' ? '/v1/members/old-id' : person,
      write: `${person}/custom-fields`,
      method: 'post',
      data: (v) => ({
        ...MEMBER,
        ...(entry === 'merged' ? { requestedMemberId: 'old-id' } : {}),
        emailsMasked: ['a***@example.com'],
        customFields: [{ key: 'plan', name: 'Plan', valueType: 'string', value: v }],
      }),
      open: async (v) => {
        if (entry === 'revealed') await button('Show addresses')(v);
        await button('Edit Plan')(v);
      },
      reopen: button('Edit Plan'),
      field: 'Edit Plan',
      conflict: 'Plan',
      other: one,
      cancel: 'Cancel',
      save: 'Save',
      body: { field: 'plan', value: 'mine' },
      closes: 'Returns to profile',
    }),
  ),
  {
    form: 'CorrectValue',
    cancel: 'Cancel',
    route: member,
    read: person,
    write: `${person}/fragments`,
    method: 'post',
    data: (v, o) => ({
      ...MEMBER,
      profile: { location_city: v, location_country: o ? 'GB' : 'US' },
      provenance: [{ field: 'location', value: [v, o ? 'GB' : 'US'], sentence: 'GitHub' }],
    }),
    open: async (v) => {
      if (!screen.queryByRole('button', { name: 'Correct location' }))
        await button('Edit profile')(v);
      await button('Correct location')(v);
    },
    field: 'New location',
    conflict: 'City',
    other: 'One observation at a time, other location components have their own correction',
    save: 'Save correction',
    body: { source: 'manual', field: 'location_city', value: 'mine' },
    closes: 'Returns to profile',
  },
  {
    form: 'OrganisationCustomFields',
    item: 'customFields',
    reopen: button('Edit Tier'),
    route: org,
    read: '/v1/organisations/:id',
    write: '/v1/organisations/:id/custom-fields',
    method: 'post',
    data: (v) => ({
      ...ORGANISATIONS[0],
      people: [],
      limit: 25,
      customFields: [{ key: 'tier', name: 'Tier', value: v }],
    }),
    open: async (v) => {
      await button('More details')(v);
      await button('Edit Tier')(v);
    },
    field: 'Organization field value',
    other: 'Sharing is a one-way promotion, not a saved boolean',
    conflict: 'Tier',
    save: 'Save field',
    body: { field: 'tier', value: 'mine' },
    closes: 'Clears the input after save',
  },
  {
    form: 'SetEditor',
    item: 'sets',
    reopen: (v, name) => button(`Edit ${name}`)(v),
    cancel: 'New set',
    route: '/organisations',
    read: '/v1/organisation-sets',
    write: `/v1/organisation-sets/${room}`,
    setup: () =>
      server.use(http.post('/v1/organisation-sets/preview', () => HttpResponse.json({ count: 3 }))),
    data: (v, o) => ({
      sets: [
        {
          id: room,
          name: v,
          organisationCount: 5,
          filter: { field: 'organisation.members', op: 'gte', value: o ? 4 : 3 },
        },
      ],
    }),
    open: async (v, name) => {
      await button('Community')(v);
      await click('Saved sets')(v);
      await button(`Edit ${name}`)(v);
    },
    field: 'Set name',
    other: 'Filter refresh invalidates the preview. Verify the new count before saving.',
    beforeSave: async (v) => {
      expect(screen.getByRole('spinbutton')).toHaveValue(4);
      await button('Preview set')(v);
      await screen.findByText('3 organizations match.');
    },
    save: 'Save set',
    body: { name: 'mine' },
    closes: 'Clears the input after save',
  },
  {
    form: 'ReportDetail',
    item: 'reports',
    route: `/reports?open=${room}`,
    read: '/v1/reports',
    write: `/v1/reports/${room}`,
    data: (v, o) => ({ reports: [report(v, o)] }),
    setup: () =>
      server.use(
        http.post('/v1/reports/:id/run', () =>
          HttpResponse.json({
            report: report('old', false),
            format: 'json',
            rows: [],
            columns: [],
            duration_ms: 10,
          }),
        ),
      ),
    open: async (v) => {
      await button('Report actions')(v);
      await click('Edit report')(v);
    },
    cancel: 'Cancel',
    field: 'Name',
    other: ['Definition', 'after'],
    save: 'Save changes',
    body: { name: 'mine' },
    closes: 'Returns to report',
  },
  ...[org, member, '/segments?open=seg-1&tab=notes', 'All notes'].map(
    (route): Row => ({
      form: route === member ? 'member/notes.NoteCard' : 'Notes.NoteCard',
      route: route === 'All notes' ? org : route,
      entry: route,
      read: '/v1/notes',
      item: 'notes',
      write: '/v1/notes/n1',
      data: (v) => ({
        nextCursor: route === 'All notes' ? 'next' : null,
        notes: [
          {
            id: 'n1',
            body: v,
            createdBy: { type: 'user', id: 'user-1' },
            createdAt: new Date().toISOString(),
          },
        ],
      }),
      ...(route === 'All notes'
        ? {
            scope: 'All notes',
            open: async ({ user }) => {
              if (!screen.queryByRole('dialog', { name: 'All notes' }))
                await user.click(await screen.findByRole('button', { name: 'All notes' }));
              await user.click(
                await within(await screen.findByRole('dialog', { name: 'All notes' })).findByRole(
                  'button',
                  { name: 'Edit' },
                ),
              );
            },
          }
        : { open: button('Edit') }),
      field: 'Edit note',
      conflict: 'Note',
      other: one,
      save: 'Save note',
      cancel: 'Cancel',
      body: { body: 'mine' },
      closes: 'Returns to note',
    }),
  ),
  {
    form: 'Profile',
    reply: () => ({}),
    route: '/account',
    read: '/auth/context',
    write: '/auth/update-user',
    method: 'post',
    data: (v) => ({ ...DEFAULT_AUTH, user: { id: 'user-1', email: 'ada@lattice.com', name: v } }),
    open: button('Edit'),
    field: 'Name',
    other: one,
    save: 'Save',
    cancel: 'Cancel',
    body: { name: 'mine' },
    closes: 'Returns to account',
  },
  {
    form: 'RenamePasskey',
    reply: () => ({}),
    cancel: 'Close dialog',
    route: '/account',
    read: '/auth/passkey/list-user-passkeys',
    write: '/auth/passkey/update-passkey',
    method: 'post',
    setup: () =>
      get('/auth/two-factor/status', {
        enabled: true,
        passkeys: 1,
        passkeysAllowed: true,
        backupCodesRemaining: 10,
      }),
    data: (v) => [
      {
        id: 'device',
        name: v,
        createdAt: '2026-11-01T00:00:00Z',
        deviceType: 'multiDevice',
        backedUp: true,
      },
    ],
    open: button('Rename'),
    field: 'Name',
    other: one,
    save: 'Save',
    body: { id: 'device', name: 'mine' },
    closes: 'Returns to passkey list',
  },
  {
    form: 'Preferences.events',
    route: '/attention?preferences=true',
    read: '/v1/attention-notifications',
    method: 'put',
    setup: () => {
      setAuth({ attentionAlerts: true, workflows: true });
      get('/v1/attention', { items: [] });
      get('/v1/connections', { connections: [{ id: room, kind: 'slack', name: 'Slack' }] });
    },
    data: (v, o) => ({
      settings: {
        ...preferences('08:00', true),
        events: [...(v === 'now' ? ['opened'] : []), ...(o ? ['claim'] : [])],
        daily: v === 'daily' ? ['opened'] : [],
      },
    }),
    choices: {
      label: 'My account',
      ids: ['U1', 'U2'],
      url: `/v1/connections/${room}/discover`,
      data: (ids) => ({
        targets: ids.map((id) => ({ id, kind: 'user', name: id, selectable: true })),
      }),
    },
    field: 'A request needs my input',
    values: ['now', 'daily', 'off'],
    other: ['A teammate takes ownership', 'true'],
    save: 'Save preferences',
    body: { ...preferences('08:00', true), events: ['claim'], daily: ['opened'] },
    closes: 'Closes preferences',
  },
  {
    form: 'Preferences',
    choices: connections('Send to', room),
    route: '/attention?preferences=true',
    read: '/v1/attention-notifications',
    method: 'put',
    setup: () => {
      setAuth({ attentionAlerts: true, workflows: true });
      get('/v1/attention', { items: [] });
    },
    data: (v, o) => ({ settings: preferences(v, o) }),
    field: 'Summary time',
    values: ['08:00', '09:00', '10:00'],
    other: ['Send notifications', 'true'],
    save: 'Save preferences',
    body: preferences('09:00', true),
    closes: 'Closes preferences',
  },
  {
    form: 'useRoutingSettings',
    item: 'rules',
    cancel: 'Close dialog',
    choices: connections('Slack connection', 'c1'),
    route: '/settings?section=routing',
    read: '/v1/routing-rules',
    write: '/v1/routing-rules/rule-1',
    data: (v, o) => ({
      rules: [
        {
          ...ROUTING_RULES[0],
          name: v,
          destination: { ...ROUTING_RULES[0]?.destination, kind: 'channel' },
          filter: { needs_reply: { after_hours: o ? 24 : 4 } },
        },
      ],
      total: 1,
      limit: 100,
    }),
    open: (v, name) => button(`Edit ${name}`)(v),
    field: 'Name',
    conflict: 'Rule name',
    other: ['No reply after hours', '24'],
    save: 'Save changes',
    body: { name: 'mine' },
    closes: 'Closes rule',
  },
  {
    form: 'Detail',
    route: '/segments?open=seg-1&tab=filter',
    read: '/v1/segments/seg-1',
    data: (v, o) => ({ ...SEGMENTS[0], name: v, description: o ? 'after' : 'before' }),
    field: 'Name',
    other: ['What it is for', 'after'],
    save: 'Save',
    body: { name: 'mine' },
    closes: 'Closes segment editor',
  },
  {
    form: 'SinkForm.project',
    route: '/settings?section=destinations&destination=sink:sink-1',
    read: '/v1/connections/conn-hubspot',
    setup: () => {
      get('/v1/sinks', { sinks: [analyticsSink({ user_key: 'member_id' })] });
      server.use(http.patch('/v1/sinks/sink-1', () => HttpResponse.json({ id: 'sink-1' })));
    },
    data: (projectId, o) => ({
      ...project,
      config: {
        region: 'custom',
        host: o ? 'https://new.example' : 'https://old.example',
        projectId,
      },
    }),
    values: numbers,
    field: 'PostHog project ID',
    other: ['PostHog host', 'https://new.example'],
    choices: connections('Through', project.id, project.kind),
    conflict: 'Project ID',
    save: 'Save',
    body: { config: { projectId: '24' } },
    closes: 'Closes sink editor',
  },
  {
    form: 'SinkForm.activity',
    item: 'sinks',
    route: '/settings?section=destinations&destination=sink:sink-1',
    read: '/v1/sinks',
    write: '/v1/sinks/sink-1',
    setup: () => get('/v1/connections/conn-hubspot', { ...project, config: { region: 'us' } }),
    data: (v, o) => ({
      sinks: [
        analyticsSink({
          user_key: `custom_field:${v}`,
          event_format: o ? 'descriptive' : 'classic',
        }),
      ],
    }),
    field: 'Custom field key',
    other: ['Event format', 'descriptive'],
    conflict: 'User ID',
    save: 'Save',
    body: {
      config: AnalyticsSinkConfig.parse({
        user_key: 'custom_field:mine',
        event_format: 'descriptive',
      }),
    },
    closes: 'Closes sink editor',
  },
  {
    form: 'SinkForm',
    item: 'sinks',
    route: '/settings?section=destinations&destination=sink:sink-1',
    read: '/v1/sinks',
    write: '/v1/sinks/sink-1',
    data: (v, o) => ({
      sinks: [
        {
          ...SINKS[0],
          name: v,
          filter: { segmentId: 'seg-1' },
          topics: o ? ['member.updated'] : ['member.merged', 'member.updated'],
        },
      ],
    }),
    field: 'Call it',
    conflict: 'Name',
    other: ['a merge', 'false'],
    choices: {
      label: 'About',
      ids: ['seg-1', 'seg-2'],
      url: '/v1/segments',
      data: (ids) => ({ segments: ids.map((id) => ({ ...SEGMENTS[0], id, name: id })) }),
    },
    save: 'Save',
    body: { name: 'mine' },
    closes: 'Closes sink editor',
  },
];

// Every screen must specify an exact precondition or explain why its write
// uses a different contract. Values here come from the fixture's read.
const excluded: Record<string, string> = {
  ReportTagEditor:
    'add_tags and remove_tags merge under the report lock, preserving concurrent tags across the batch.',
  SamlProviderSheet: 'SSO provider replacement includes write-only credentials.',
  SsoProviderSheet: 'SSO provider replacement includes write-only credentials.',
  Builder: 'Outcome plans already require their revision.',
  Existing: 'Protected gateway actions submit a proposal against its revision.',
  PresenceSettings: 'Presence uses a separate source upsert without expected.',
  SourcePresence: 'Presence uses a separate source upsert without expected.',
  Profile: 'The authentication service owns account profiles.',
  RenamePasskey: 'The authentication service owns passkeys.',
  CorrectValue: 'Manual observations append a fragment.',
};
const guards: Record<string, [string, (base: string) => object]> = {
  DevCollection: ['update_connection', () => ({ config: { enabled: false } })],
  CollectionSettings: ['update_connection', () => ({ config: { messages: false } })],
  ZoomAttendanceSettings: [
    'update_connection',
    () => ({ config: { webinar_attendance: 'latest' } }),
  ],
  CrmClearsSetting: ['update_connection', () => ({ config: { crmClears: 'retain' } })],
  HubspotSettings: [
    'update_connection',
    (v) => ({
      config: {
        hubspotProperties: {
          contact: {
            ...Object.fromEntries(Object.keys(CONTACT_PROPERTIES).map((k) => [k, null])),
            title: 'job',
          },
          company: {
            ...Object.fromEntries(Object.keys(COMPANY_PROPERTIES).map((k) => [k, null])),
            employees: v,
          },
        },
      },
    }),
  ],
  SnowflakeSettings: ['update_connection', (v) => ({ config: { schema: v } })],
  BettermodeSettings: ['update_connection', (v) => ({ config: { spaceIds: [v] } })],
  AccessSettings: ['update_connection', (v) => ({ config: { path: v } })],
  GenericSourceSettings: ['update_connection', (v) => ({ config: { dedupeKey: v } })],
  CircleCourses: [
    'update_connection',
    (v) => ({ config: { headlessMemberId: '3', courseIds: [v] } }),
  ],
  CircleChatCheck: [
    'update_connection',
    (v) => ({
      config: {
        headlessMemberId: '2',
        chatEnabled: null,
        chatAccessCheck: { spaceId: v, roomUuid: room, threadId: '3' },
      },
    }),
  ],
  CircleAttendance: [
    'update_connection',
    (v) => ({
      config: { headlessMemberId: v, attendanceEvents: [{ eventId: '2', spaceId: '30' }] },
    }),
  ],
  SettingsForm: ['update_connection', (v) => ({ config: { pageSize: Number(v) } })],
  SingleFormSettings: [
    'update_connection',
    (v) => ({
      config: { form_mode: null, form_id: 'survey', identity_field: v, email_field_ref: 'home' },
    }),
  ],
  AllFormSettings: [
    'update_connection',
    (v) => ({ config: { form_mode: 'all', form_overrides: { survey: { identity_field: v } } } }),
  ],
  LinkDialog: ['update_tracked_link', (v) => ({ campaign: v })],
  Note: ['update_tracked_link', (v) => ({ note: v })],
  DestinationForm: ['update_destination', (v) => ({ config: { workflow: v } })],
  GatewayClientSheet: ['update_enterprise_client', (v) => ({ name: v })],
  TrustedProviderSheet: ['update_trusted_issuer', (v) => ({ acceptedAudiences: [v] })],
  DataAccess: ['set_gateway_policy', (v) => ({ policy: policy(v, true) })],
  Settings: ['update_gateway_server', (v) => ({ display_name: v })],
  JudgmentControl: ['set_workspace_settings', () => ({ judgment: { enabled: false } })],
  useTeamSettings: ['set_workspace_settings', (v) => ({ team_domains: [v] })],
  Enrichment: [
    'set_workspace_settings',
    (v) => ({ enrichment_caps: { pdl: Number(v), apollo: 30, mcp: 0 } }),
  ],
  Row: ['update_tag', (v) => ({ name: v })],
  CustomFieldRow: ['set_custom_field', (v) => ({ value: v })],
  OrganisationCustomFields: ['set_organisation_custom_field', (v) => ({ value: v })],
  SetEditor: ['update_organisation_set', (v) => ({ name: v })],
  ReportDetail: ['update_report', (v) => ({ name: v })],
  'Notes.NoteCard': ['update_note', (v) => ({ body: v })],
  'member/notes.NoteCard': ['update_note', (v) => ({ body: v })],
  'Preferences.events': [
    'set_attention_preferences',
    (v) => {
      const { target, ...base } = preferences('08:00', true);
      return { ...base, events: v === 'now' ? ['opened', 'claim'] : ['claim'], daily: [] };
    },
  ],
  Preferences: [
    'set_attention_preferences',
    (v) => {
      const { target, ...base } = preferences(v, true);
      return base;
    },
  ],
  useRoutingSettings: ['update_routing_rule', (v) => ({ name: v })],
  Detail: ['update_segment', (v) => ({ name: v })],
  'SinkForm.project': ['update_connection', (v) => ({ config: { projectId: v } })],
  'SinkForm.activity': [
    'update_sink',
    (v) => ({ config: { user_key: `custom_field:${v}`, event_format: 'descriptive' } }),
  ],
  SinkForm: ['update_sink', (v) => ({ name: v })],
};

function value(el: HTMLElement) {
  if (el.getAttribute('role') === 'switch') return el.getAttribute('aria-checked');
  return el instanceof HTMLInputElement && el.type === 'checkbox'
    ? String(el.checked)
    : (el as HTMLInputElement).value;
}

it.each(rows)('$form $entry preserves edits through refresh and save', async (row) => {
  const [original, mine, remote] = row.values ?? ['old', 'mine', 'new'];
  let current = original;
  let other = false;
  const hold = deferredResponse();
  const read = deferredResponse();
  let reading = false;
  let answered = false;
  const writes: { expected?: unknown }[] = [];
  const guard = guards[row.form];
  let refusal = '';
  let reads = 0;
  function checkBody(base: string) {
    const request = writes.at(-1);
    expect(writes).toHaveLength(1);
    expect(request).toEqual(guard ? { ...row.body, expected: guard[1](base) } : row.body);
    if (guard) {
      const tool = tools.get(guard[0]);
      if (!tool) throw new Error(guard[0]);
      tool.input.shape.expected.parse(request?.expected);
    }
  }
  let ids: string[] = row.choices?.ids ?? [];
  row.setup?.();
  get('/v1/activity/tone-summary', { threads: 0, by_label: {}, unclear: 0, negative_threads: [] });
  server.use(http.get('/v1/tracked-links/:id/qr', () => HttpResponse.text('<svg/>')));
  if (row.choices) {
    const choices = row.choices;
    server.use(http.get(choices.url, () => HttpResponse.json(choices.data(ids))));
  }
  server.use(
    http.get(row.read, async () => {
      reads++;
      if (answered) {
        reading = true;
        await read.promise;
      }
      return HttpResponse.json(
        row.choices?.url !== row.read
          ? row.data(current, other)
          : {
              ...row.data(current, other),
              ...row.choices.data(ids),
            },
      );
    }),
    http[row.method ?? 'patch'](row.write ?? row.read, async ({ request }) => {
      writes.push((await request.json()) as { expected?: unknown });
      if (refusal)
        return HttpResponse.json(
          { error: { code: 'CONFLICT', message: refusal } },
          { status: 409 },
        );
      await hold.promise;
      current = mine;
      answered = true;
      const response = (row.reply ?? row.data)(current, other);
      if (!row.item) return HttpResponse.json(response);
      const item = (response as Record<string, object[]>)[row.item]?.[0];
      if (row.item === 'clients') return HttpResponse.json({ client: item });
      if (row.item === 'issuers') return HttpResponse.json({ issuer: item });
      return HttpResponse.json(item);
    }),
  );
  const mount = () => {
    const view = mountAt(row.route);
    // Keep a dismissed sheet's query long enough to inspect the write, as in the app.
    view.queryClient.setQueryDefaults([], { gcTime: Infinity });
    // SourcePresence is exported for the dashboard but has no route of its own.
    if (row.form === 'SourcePresence') {
      const extra = render(
        <QueryClientProvider client={view.queryClient}>
          <SourcePresence connection={{ id: 'c1', connector: 'piece:posthog' } as Connection} />
        </QueryClientProvider>,
      );
      return {
        ...view,
        unmount: () => {
          extra.unmount();
          view.unmount();
        },
      };
    }
    return view;
  };
  let view = mount();
  const refresh = async () => {
    await act(async () => {
      await view.queryClient.refetchQueries({ type: 'active' });
    });
  };
  const scope = () =>
    row.scope === 'dialog'
      ? within(screen.getByRole('dialog'))
      : row.scope
        ? within(screen.getByRole('dialog', { name: row.scope }))
        : screen;
  const field = () =>
    scope().queryByLabelText(row.field) ?? scope().getByLabelText(row.field, { exact: false });
  const check = async (v: string) => waitFor(() => expect(value(field())).toBe(v));
  const change = () => {
    const input = field();
    if (input instanceof HTMLInputElement && input.type === 'checkbox') fireEvent.click(input);
    else fireEvent.change(input, { target: { value: mine } });
    expect(value(field())).toBe(mine);
  };
  await row.open?.(view, original);
  await check(original);
  change();
  if (row.cancel) {
    await view.user.click(scope().getByRole('button', { name: row.cancel }));
    if (row.confirm) await button(row.confirm)(view);
  } else {
    view.unmount();
    view = mount();
  }
  await (row.cancel && row.reopen ? row.reopen : row.open)?.(view, original);
  await check(original);
  change();
  other = true;
  await refresh();
  if (typeof row.other !== 'string') {
    const [label, v] = row.other;
    await waitFor(() =>
      expect(
        value(scope().queryByLabelText(label) ?? scope().getByLabelText(label, { exact: false })),
      ).toBe(v),
    );
  }
  await check(mine);
  const rejectSave = async (base: string, message: string) => {
    refusal = message;
    const count = reads;
    await view.user.click(scope().getByRole('button', { name: row.save }));
    await waitFor(() => expect(writes).toHaveLength(1));
    checkBody(base);
    await waitFor(() => expect(reads, 'automatic conflict refetch').toBeGreaterThan(count));
    await waitFor(() => expect(view.queryClient.isMutating()).toBe(0));
    await waitFor(() => expect(view.queryClient.isFetching()).toBe(0));
    await check(mine);
    expect(writes).toHaveLength(1);
    writes.length = 0;
    refusal = '';
  };
  if (guard) {
    await row.beforeSave?.(view);
    await rejectSave(original, 'That choice is taken');
    await waitFor(() => expect(document.body.textContent).toContain('That choice is taken'));
    await waitFor(() => expect(scope().getByRole('button', { name: row.save })).toBeEnabled());
  }
  if (!row.binary) {
    current = remote;
    if (guard) await rejectSave(original, 'That choice is taken');
    else await refresh();
    await check(mine);
    const reset = await scope().findByRole('button', {
      name: /Reset conflicting edits|Reset protected actions/,
    });
    expect(
      scope()
        .getAllByRole('alert')
        .map((el) => el.textContent)
        .join(' ')
        .toLowerCase(),
    ).toContain((row.conflict ?? row.field).toLowerCase());
    if (['Detail', 'DestinationForm', 'useRoutingSettings'].includes(row.form)) {
      expect(scope().getByRole('button', { name: row.save })).toBeDisabled();
      if (row.form === 'Detail') {
        expect(reset.closest('header')).toContainElement(
          scope().getByRole('button', { name: row.save }),
        );
      }
      await view.user.click(field());
      await view.user.keyboard('{Enter}');
      expect(view.queryClient.isMutating()).toBe(0);
      expect(writes).toEqual([]);
    }
    await view.user.click(reset);
    await check(remote);
    change();
  }
  if (row.choices) {
    const { label, ids: initial } = row.choices;
    const select = () => scope().getByLabelText(label) as HTMLSelectElement;
    await waitFor(() => expect(select().value).toBe(initial[0]));
    ids = [...initial].reverse();
    await refresh();
    await waitFor(() =>
      expect(
        Array.from(select().options)
          .filter((o) => initial.includes(o.value))
          .map((o) => o.value),
      ).toEqual(ids),
    );
    expect(select().value).toBe(initial[0]);
    ids = [initial[1]];
    await refresh();
    await waitFor(() =>
      expect(select().selectedOptions[0]?.textContent).toMatch(/unavailable|not listed/i),
    );
    expect(select().value).toBe(initial[0]);
    ids = initial;
    await refresh();
  }
  await row.beforeSave?.(view);
  expect(dirty.size).toBeGreaterThan(0);
  try {
    await view.user.click(scope().getByRole('button', { name: row.save }));
    await waitFor(() => expect(writes).toHaveLength(1));
    checkBody(current);
    if (row.proposal) expect(scope().getByRole('button', { name: row.save })).toBeDisabled();
    else expect(field()).toBeDisabled();
    await refresh();
    await check(mine);
  } finally {
    hold.resolve();
  }
  const checkSaved = async () => {
    await waitFor(() => {
      expect(value(field())).toBe(mine);
      expect(dirty.size, 'dirty after save').toBe(0);
      expect(
        scope().queryByRole('button', {
          name: /Reset conflicting edits|Reset protected actions/,
        }),
      ).toBeNull();
    });
  };
  try {
    await waitFor(() => expect(answered).toBe(true));
    if (row.proposal) {
      await screen.findByText('Proposed replacement');
      return;
    }
    if (row.closes) {
      if (row.form === 'ReportTagEditor') await screen.findByText('Report tags saved.');
      else if (row.closes === 'Clears the input after save') await check('');
      else
        await waitFor(() =>
          expect(
            screen.queryByLabelText(row.field, { selector: 'input,textarea,select' }),
          ).toBeNull(),
        );
      if (!row.open) await act(() => view.router.navigate({ href: row.route }));
      await (row.reopen ?? row.open)?.(view, mine);
    }
    await checkSaved();
    await waitFor(() => expect(reading, 'expected an automatic read').toBe(true));
  } finally {
    read.resolve();
  }
  await waitFor(() => expect(view.queryClient.isFetching()).toBe(0));
  await waitFor(() => expect(view.queryClient.isMutating()).toBe(0));
  await checkSaved();
  await waitFor(() => expect(field()).toBeEnabled());
});

it('covers every screen component using useEditForm', () => {
  const root = join(fileURLToPath(import.meta.url), '../../src');
  const found: string[] = [];
  for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((f) =>
    /\.tsx?$/.test(f),
  )) {
    if (file === 'lib/use-edit-form.ts') continue;
    const source = readFileSync(join(root, file), 'utf8');
    const components = new Set<string>();
    for (const call of source.matchAll(/\buseEditForm\s*[(<]/g)) {
      const preceding = source.slice(0, call.index);
      const name = Array.from(preceding.matchAll(/^(?:export )?(?:function|const) (\w+)/gm)).at(
        -1,
      )?.[1];
      if (!name) throw new Error(file);
      components.add(
        name === 'NoteCard' ? `${file.replace('screens/', '').replace('.tsx', '')}.${name}` : name,
      );
    }
    found.push(...components);
  }
  expect([...Object.keys(guards), ...Object.keys(excluded)].sort()).toEqual(
    [...new Set(rows.map((r) => r.form))].sort(),
  );
  for (const reason of Object.values(excluded)) expect(reason.trim()).not.toBe('');
  expect(found.sort()).toEqual(
    [...new Set(rows.map((row) => row.form))]
      .filter((name) => !name.startsWith('SinkForm.') && name !== 'Preferences.events')
      .sort(),
  );
});

it.each([true, false])(
  'keeps a summary edit when another notification changes (failed refetch: %s)',
  async (failRead) => {
    const row = rows.find((r) => r.form === 'Preferences');
    if (!row?.choices) throw new Error('Missing preferences fixture');
    row.setup?.();
    const { url, ids, data } = row.choices;
    get(url, data(ids));
    const initial = preferences('08:00', true);
    let saved = initial;
    const requests: unknown[] = [];
    let reads = 0;
    server.use(
      http.get(row.read, () => {
        reads++;
        if (failRead && requests.length)
          return HttpResponse.json(
            { error: { code: 'DATABASE', message: 'Unavailable' } },
            { status: 500 },
          );
        return HttpResponse.json({ settings: saved });
      }),
      http.put(row.read, async ({ request }) => {
        const body = (await request.json()) as typeof initial & {
          expected: Partial<typeof initial>;
        };
        requests.push(body);
        const { expected, ...next } = body;
        if (expected?.events?.join() !== saved.events.join())
          return HttpResponse.json(
            { error: { code: 'CONFLICT', message: 'Changed fields: events.' } },
            { status: 409 },
          );
        saved = next;
        return HttpResponse.json({ settings: saved });
      }),
    );
    const { user } = mountAt(row.route);
    const time = await screen.findByLabelText('Summary time');
    fireEvent.change(time, { target: { value: '09:00' } });
    saved = { ...initial, events: ['opened', 'claim'] };
    const button = screen.getByRole('button', { name: row.save });
    const before = reads;
    await user.click(button);
    await waitFor(() => expect(document.body.textContent).toContain('Changed fields: events.'));
    expect(reads).toBeGreaterThan(before);
    expect(screen.getByLabelText('Summary time')).toHaveValue('09:00');
    expect(button).toBeEnabled();
    expect(screen.queryByText('Reset conflicting edits')).toBeNull();
    expect(saved.time).toBe('08:00');
    expect(saved.events).toEqual(['opened', 'claim']);
    const expectedRequest = ({ target, ...fields }: typeof initial) => ({
      target,
      ...fields,
      time: '09:00',
      expected: fields,
    });
    expect(requests).toEqual([expectedRequest(initial)]);
    if (!failRead) {
      const refreshed = saved;
      await user.click(button);
      await waitFor(() =>
        expect(requests).toEqual([expectedRequest(initial), expectedRequest(refreshed)]),
      );
      expect(saved).toEqual({ ...refreshed, time: '09:00' });
    }
    const tool = tools.get('set_attention_preferences');
    if (!tool) throw new Error('Missing preferences schema');
    for (const body of requests)
      tool.input.shape.expected.parse((body as { expected: unknown }).expected);
  },
);

it.each(['Row', 'ReportDetail'])(
  '%s keeps the draft when a rename no longer matches the search',
  async (form) => {
    const row = rows.find((r) => r.form === form);
    if (!row?.write) throw new Error(form);
    row.setup?.();
    const tag = form === 'Row';
    let name = 'October';
    const sent: unknown[] = [];
    server.use(
      http.get(row.read, ({ request }) => {
        const query = new URL(request.url).searchParams.get('query') ?? '';
        return HttpResponse.json(
          tag && !name.includes(query) ? { tags: [], total: 0, limit: 200 } : row.data(name, false),
        );
      }),
      http.patch(row.write, async ({ request }) => {
        sent.push(await request.json());
        if (sent.length === 1) {
          name = 'November';
          return HttpResponse.json(
            { error: { code: 'CONFLICT', message: 'Review name' } },
            { status: 409 },
          );
        }
        name = 'December';
        return HttpResponse.json(
          (row.data(name, false) as Record<string, object[]>)[tag ? 'tags' : 'reports']?.[0],
        );
      }),
    );
    const view = mountAt(row.route);
    const search = await screen.findByLabelText(tag ? 'Search tags' : 'Search reports');
    fireEvent.change(search, { target: { value: 'October' } });
    await row.open?.(view, name);
    const field = await screen.findByLabelText(row.field);
    const save = screen.getByRole('button', { name: row.save });
    fireEvent.change(field, { target: { value: 'December' } });
    await view.user.click(save);
    const reset = await screen.findByRole('button', { name: /Reset conflicting edits/ });
    expect(field).toHaveValue('December');
    await view.user.click(reset);
    expect(field).toHaveValue('November');
    fireEvent.change(field, { target: { value: 'December' } });
    await view.user.click(save);
    await waitFor(() => expect(field).not.toBeInTheDocument());
    expect(sent).toEqual(
      ['October', 'November'].map((base) => ({ name: 'December', expected: { name: base } })),
    );
  },
);
