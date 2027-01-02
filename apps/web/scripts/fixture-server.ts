/**
 * The built SPA over a canned `/v1`. **Fidelity only — it proves nothing.**
 *
 * The fixtures are the Paper artboards' own content — Priya Raghunathan at
 * 87%, Tomasz at 94%, the 143-item queue, "18,402 people · 41,118 linked
 * accounts" — so a screenshot taken here and the artboard exported from Paper
 * can be laid on top of each other and any drift is drift rather than a
 * difference in the data. That is the *whole* job.
 *
 * What it cannot tell you, because none of it is here:
 *
 * - Whether the API returns those fields, or returns them under those names.
 * - Whether a query is fast, or is three statements or three hundred.
 * - Whether anything is authorised, tenant-scoped, or reachable at all: there
 *   is no database, no session, and every write is answered and forgotten.
 *
 * So a screen is **not** verified until it has been photographed against a
 * seeded instance. Those shots are the `live-` prefixed ones in
 * `apps/web/screenshots/`, and the exact sequence that produces them is in
 * `scripts/shoot.ts`. A fixture server cannot verify counts, filters or reply
 * markers, because it is the thing being asked and the thing answering.
 *
 * `ocmgr serve` is the real thing.
 *
 *   pnpm --filter @ocmgr/web build
 *   npx tsx apps/web/scripts/fixture-server.ts 4173
 */

import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  describeConnector,
  listConnectors,
} from '../../../packages/connectors/registry/src/index.js';
import type { Json200 } from '../src/api/client.js';
import type { GatewayClient } from '../src/api/gateway-clients.js';
import type { ScimConnection } from '../src/api/scim.js';
import type { TrustedIssuer } from '../src/api/trusted-issuers.js';
import { INBOUND_FIXTURES, SOURCE_FIXTURES } from '../test/source-fixtures.js';
import { EXTRA_WORKSPACES, familyUsage } from '../test/workspace-fixtures.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../dist');
const port = Number(process.argv[2] ?? 4173);

// Documentation captures use a fixed clock. Ordinary fixture runs keep today's date.
const fixtureNow = process.env.FIXTURE_NOW ? Date.parse(process.env.FIXTURE_NOW) : Date.now();
if (!Number.isFinite(fixtureNow)) throw new Error('FIXTURE_NOW must be an ISO date.');
const iso = (daysAgo: number) => new Date(fixtureNow - daysAgo * 86_400_000).toISOString();

const gatewayPolicy = (fields: string[], extra: Record<string, unknown> = {}) => ({
  fields,
  embed: false,
  max_members_per_call: 50,
  act_only: false,
  require_plan_over: 10,
  ...extra,
});
const gatewayFixture = (over: { id: string; slug: string } & Record<string, unknown>) => ({
  url: null as string | null,
  kind: 'mcp',
  connection_id: null as string | null,
  mapping: null as string | null,
  auth_mode: 'oauth2',
  status: 'connected',
  connected: true,
  gateway_url: `https://app.ocmgr.com/mcp/ws-1/gateway/${String(over.slug)}`,
  created_at: iso(30),
  updated_at: iso(2),
  deleted_at: null,
  ...over,
});
const GATEWAYS = [
  gatewayFixture({
    id: '0b7e0000-0000-4000-8000-000000000001',
    slug: 'hubspot',
    display_name: 'HubSpot',
    kind: 'piece',
    auth_mode: 'none',
    connection_id: 'c-hubspot',
    mapping: 'hubspot-contacts',
    policy: gatewayPolicy(['email', 'first_name', 'last_name', 'company'], {
      tools: ['create_contact'],
    }),
  }),
  gatewayFixture({
    id: '0b7e0000-0000-4000-8000-000000000002',
    slug: 'swag',
    display_name: 'Swag store',
    url: 'https://swag.example.com/mcp',
    policy: gatewayPolicy(['name', 'custom.plan'], { tools: ['create_order'], act_only: true }),
  }),
  gatewayFixture({
    id: '0b7e0000-0000-4000-8000-000000000003',
    slug: 'linear',
    display_name: 'Linear',
    url: 'https://mcp.linear.app/mcp',
    status: 'needs_auth',
    connected: false,
    policy: gatewayPolicy(['handle.github']),
  }),
];
const resolutionFixture = (
  n: number,
  hoursAgo: number,
  server: number,
  tool: string,
  fields: string[],
  members: number,
  actor: { type: string; id: string | null },
  surface = 'gateway',
) => ({
  id: `0b7e1000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  ephemeral: [],
  members: Array.from({ length: members }, (_, i) => ({
    memberId: `0b7e2000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    fields,
  })),
  server: GATEWAYS[server]?.id as string,
  tool,
  actor,
  surface,
  time: new Date(fixtureNow - hoursAgo * 3_600_000).toISOString(),
});
const RESOLUTIONS = [
  resolutionFixture(
    1,
    0.4,
    1,
    'create_order',
    ['name', 'custom.plan'],
    12,
    { type: 'api', id: 'key-3' },
    'act',
  ),
  resolutionFixture(2, 2.1, 0, 'create_contact', ['email', 'first_name', 'last_name'], 1, {
    type: 'user',
    id: 'user-1',
  }),
  resolutionFixture(3, 5.5, 0, 'create_contact', ['email', 'company'], 3, {
    type: 'user',
    id: 'user-2',
  }),
  resolutionFixture(4, 27, 1, 'create_order', ['name'], 40, { type: 'api', id: 'key-3' }, 'act'),
  resolutionFixture(5, 30, 0, 'create_contact', ['email'], 1, { type: 'user', id: 'user-1' }),
  resolutionFixture(
    6,
    76,
    1,
    'create_order',
    ['name', 'custom.plan'],
    8,
    { type: 'api', id: 'key-3' },
    'act',
  ),
];

const card = (over: Record<string, unknown>) => ({
  identityId: `id-${String(over.label)}`,
  memberId: `mem-${String(over.label)}`,
  memberSize: 1,
  emails: [],
  activity90d: 0,
  ...over,
});

const item = (
  id: string,
  rank: number,
  score: number,
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  over: Record<string, unknown> = {},
) => ({
  id,
  rank,
  status: 'open',
  score,
  priority: score,
  tier: 'probabilistic',
  anchors: [],
  forcedReview: [],
  guards: [],
  gate: [],
  evidence: [],
  signals: [],
  a: card(a),
  b: card(b),
  actions: {
    merge:
      'Writes one link between these two accounts, and folds the smaller member into the larger.',
    notSame: 'Records that these are different people, so no future run proposes them again.',
    skip: 'Leaves it open; it comes back if the score climbs by 0.10.',
  },
  ...over,
});

const sig = (
  signal: string,
  weight: number,
  evidence: string[],
  over: Record<string, unknown> = {},
) => ({ signal, outcome: 'agree', weight, anchor: false, evidence, ...over });

/** The queue exactly as the artboard draws it. */
const ITEMS = [
  item(
    'rev-1',
    1,
    0.87,
    {
      label: 'slack:priya.r',
      source: 'slack',
      name: 'Priya Raghunathan',
      handle: 'priya.r',
      company: 'Lattice',
      location: 'Bengaluru, IN',
      emails: ['priya@lattice.dev'],
      memberSize: 6,
      firstSeen: '2024-03-04T09:00:00.000Z',
      activity90d: 212,
    },
    {
      label: 'github:priyar',
      source: 'github',
      memberId: 'mem-github:priyar',
      name: 'Priya Raghunathan',
      handle: 'priyar',
      company: 'Lattice',
      location: 'Bangalore',
      firstSeen: '2019-11-12T09:00:00.000Z',
      activity90d: 44,
    },
    {
      forcedReview: ['cluster_size 7 > 5'],
      gate: [
        'cluster_size: linking these would make a member of 7 identities, over the cap of 5; a big merge is the expensive mistake, so it waits',
      ],
      evidence: [
        'handle equal after normalisation, rarity 0.94',
        'display name equal, rarity 0.88',
        'company equal: lattice',
      ],
      signals: [
        {
          signal: 'handle',
          variant: 'equal',
          outcome: 'agree',
          weight: 2.4,
          anchor: true,
          evidence: ['priya.r = priyar after normalisation', 'rarity 0.94 — nobody else uses it'],
        },
        {
          signal: 'name',
          variant: 'equal',
          outcome: 'agree',
          weight: 1.6,
          anchor: false,
          evidence: ['Priya Raghunathan = Priya Raghunathan'],
        },
        {
          signal: 'company',
          variant: 'equal',
          outcome: 'agree',
          weight: 0.8,
          anchor: false,
          evidence: ['Lattice = Lattice'],
        },
        {
          signal: 'location',
          variant: 'city',
          outcome: 'agree',
          weight: 0.3,
          anchor: false,
          evidence: ['Bengaluru ≈ Bangalore — the same city, two spellings'],
        },
        {
          signal: 'activity',
          outcome: 'agree',
          weight: 0.5,
          anchor: false,
          evidence: ['3 shared weeks of activity', 'same utc offset'],
        },
      ],
    },
  ),
  item(
    'rev-2',
    2,
    0.94,
    { label: 'discourse:tomwis', source: 'discourse', name: 'Tomasz Wiśniewski', handle: 'tomwis' },
    { label: 'github:tomwis', source: 'github', name: 'Tomasz Wiśniewski', handle: 'tomwis' },
    {
      evidence: ['avatar hash equal', 'handle equal after normalisation'],
      signals: [
        sig('avatar', 2.2, ['avatar hash equal, hamming 0'], {
          variant: 'hamming<=4',
          anchor: true,
        }),
        sig('handle', 1.9, ['tomwis = tomwis'], { variant: 'equal' }),
      ],
    },
  ),
  item(
    'rev-3',
    3,
    0.81,
    { label: 'slack:mei', source: 'slack', name: 'Mei Tanaka', handle: 'mei' },
    { label: 'csv:mei.tanaka@stripe.com', source: 'csv', name: 'Mei Tanaka' },
    {
      evidence: ['display name equal', 'email local part matches the name'],
      signals: [
        sig('name', 1.7, ['Mei Tanaka = Mei Tanaka'], { variant: 'equal' }),
        sig('email', 1.1, ['local part mei.tanaka matches the display name'], {
          variant: 'similar',
        }),
      ],
    },
  ),
  item(
    'rev-4',
    4,
    0.72,
    {
      label: 'discourse:abello_dev',
      source: 'discourse',
      name: 'Aisha Bello',
      handle: 'abello_dev',
    },
    { label: 'slack:abello_dev', source: 'slack', name: 'Aisha Bello', handle: 'abello_dev' },
    {
      // The scorer's own evidence strings, verbatim in shape: the UI parses
      // its numbers back out of these, so a fixture that phrases them its own
      // way tests a code path that does not exist.
      evidence: ['handle stem abellodev on both', 'started within 4.0d'],
      signals: [
        sig('handle', 1.8, ['handle stem abellodev on both'], { variant: 'equal' }),
        sig('joined', 0.6, ['started within 4.0d'], { variant: 'joined<=30d' }),
      ],
    },
  ),
  item(
    'rev-5',
    5,
    0.67,
    { label: 'slack:jsmith', source: 'slack', name: 'John Smith', handle: 'jsmith' },
    { label: 'github:jsmith', source: 'github', name: 'John Smith', handle: 'jsmith' },
    {
      evidence: ['name "John Smith" = "John Smith"', 'rarity n=40 → ×0.11'],
      signals: [
        sig('name', 0.4, ['name "John Smith" = "John Smith"', 'rarity n=40 → ×0.11'], {
          variant: 'equal',
        }),
      ],
    },
  ),
  item(
    'rev-6',
    6,
    0.63,
    { label: 'slack:larsn', source: 'slack', name: 'Lars Nygaard', handle: 'larsn' },
    { label: 'slack:lars.nygaard', source: 'slack', name: 'Lars Nygaard', handle: 'lars.nygaard' },
    {
      evidence: ['same source, possible duplicate account'],
      signals: [sig('name', 0.9, ['Lars Nygaard = Lars Nygaard'], { variant: 'equal' })],
    },
  ),
];

/**
 * Twelve weekly counts, oldest first — the shape the Members table's histogram
 * takes. Written out rather than generated so the drawn artboard and the drawn
 * screen can be put side by side.
 */
const WEEKS = (...counts: number[]): number[] => {
  const out = new Array<number>(12).fill(0);
  counts.forEach((n, i) => {
    out[12 - counts.length + i] = n;
  });
  return out;
};

/** The tags the artboards put on people and companies. */
const TAGS = ['Contributor', 'Meetup host', 'Speaker', 'Customer', 'ICP', 'Influencer'];

/** What the feed's threads are called. Titles are metadata; bodies are not kept. */
const FEED_TITLES = [
  'feat: retry backoff for webhook deliveries (#412)',
  'We moved our whole MQTT test rig onto the new client',
  'Is there a way to backfill webhook events from before we connected?',
  'Docs: the quickstart skips the auth step',
];

/**
 * Organisations, as the artboard draws them — with one deliberate difference.
 *
 * The artboard shows "~420 employees" under every name. Nothing supplies a
 * headcount, so none of these carries `employees` and the screen prints the
 * domain alone. A fixture that invented the number would let the screen start
 * printing it, which is the one thing the product decision rules out. The third
 * row carries no `growthPercent` for the same reason: there was no prior window
 * to divide by, and "+100%" over a denominator of zero is a claim rather than a
 * measurement.
 */
const ORGANISATIONS = [
  {
    id: 'org-1',
    key: 'domain:lattice.dev',
    kind: 'email_domain' as const,
    name: 'Lattice',
    domain: 'lattice.dev',
    members: 14,
    growth12w: 5,
    growthPercent: 56,
    sources: { slack: 11, github: 6, discourse: 3 },
    activity90d: 1_204,
    firstSeen: iso(1_400),
    lastSeen: iso(0),
    tags: ['Customer', 'ICP'],
  },
  {
    id: 'org-2',
    key: 'domain:hivemq.com',
    kind: 'email_domain' as const,
    name: 'HiveMQ',
    domain: 'hivemq.com',
    members: 9,
    growth12w: 3,
    growthPercent: 50,
    sources: { slack: 7, discourse: 9, github: 2 },
    activity90d: 880,
    firstSeen: iso(900),
    lastSeen: iso(0),
    tags: ['Customer', 'ICP'],
  },
  {
    id: 'org-3',
    key: 'github:stripe',
    kind: 'github_org' as const,
    name: 'stripe',
    githubLogin: 'stripe',
    members: 6,
    growth12w: 2,
    sources: { slack: 5, csv: 6, github: 1 },
    activity90d: 210,
    firstSeen: iso(300),
    lastSeen: iso(0),
    tags: ['ICP'],
  },
];

const MEMBERS = [
  {
    memberId: 'mem-slack:priya.r',
    name: 'Priya Raghunathan',
    handle: 'priya.r',
    title: 'Staff Engineer',
    sources: ['slack', 'github', 'discourse'],
    identityCount: 6,
    linkCount: 5,
    company: 'Lattice',
    organisation: { id: 'org-1', key: 'domain:lattice.dev', name: 'Lattice' },
    accounts: [
      { identityId: 'id-a', source: 'slack', externalId: 'priya.r' },
      { identityId: 'id-b', source: 'github', externalId: 'priyar' },
    ],
    tags: ['Contributor', 'Meetup host'],
    segments: ['Champions', 'Meetup speakers'],
    activity12w: WEEKS(12, 18, 9, 22, 31, 14, 26, 19, 33, 28, 24, 30),
    activityCount: 256,
    pendingReview: 1,
    team: false,
    firstSeen: '2019-11-12T09:00:00.000Z',
    lastSeen: iso(1),
  },
  {
    memberId: 'mem-2',
    name: 'Tomasz Wiśniewski',
    company: 'Lattice',
    segments: ['Champions'],
    handle: 'tomwis',
    sources: ['discourse', 'github'],
    identityCount: 2,
    linkCount: 1,
    lastSeen: iso(4),
  },
  {
    memberId: 'mem-3',
    name: 'Mei Tanaka',
    company: 'Stripe',
    handle: 'mei',
    sources: ['slack', 'csv'],
    identityCount: 2,
    linkCount: 1,
    lastSeen: iso(11),
  },
  {
    memberId: 'mem-4',
    name: 'Aisha Bello',
    company: 'Paystack',
    handle: 'abello_dev',
    sources: ['discourse', 'slack'],
    identityCount: 3,
    linkCount: 2,
    lastSeen: iso(2),
  },
  {
    memberId: 'mem-5',
    name: 'Lars Nygaard',
    company: 'Stripe',
    handle: 'larsn',
    sources: ['slack'],
    identityCount: 2,
    linkCount: 1,
    lastSeen: iso(140),
  },
];

const LINKS = [
  {
    linkId: 'link-1',
    memberId: 'mem-slack:priya.r',
    aIdentityId: 'id-a',
    bIdentityId: 'id-b',
    aLabel: 'slack:priya.r',
    bLabel: 'github:priyar',
    confidence: 0.71,
    method: 'probabilistic',
    pinned: false,
    createdBy: { type: 'system' },
    createdAt: iso(3),
    evidence: ['handle equal after normalisation, rarity 0.94', 'display name equal'],
  },
  {
    linkId: 'link-2',
    memberId: 'mem-4',
    aIdentityId: 'id-c',
    bIdentityId: 'id-d',
    aLabel: 'discourse:abello_dev',
    bLabel: 'slack:abello_dev',
    confidence: 0.78,
    method: 'deterministic:verified_email',
    pinned: false,
    createdBy: { type: 'system' },
    createdAt: iso(6),
    evidence: ['verified email hash equal'],
  },
  {
    linkId: 'link-3',
    memberId: 'mem-3',
    aIdentityId: 'id-e',
    bIdentityId: 'id-f',
    aLabel: 'slack:mei',
    bLabel: 'csv:mei.tanaka@stripe.com',
    confidence: 0.83,
    method: 'probabilistic',
    pinned: false,
    createdBy: { type: 'system' },
    createdAt: iso(9),
    evidence: ['display name equal', 'email local part matches the name'],
  },
];

/**
 * Signed in or not.
 *
 * `SIGNED_OUT=1` renders the sign-in page instead of the app, which is how the
 * sign-in screenshot is taken — there is no other way to photograph a screen
 * whose whole point is that you have not got past it yet.
 */
const signedIn = process.env.SIGNED_OUT !== '1';
// Screenshot modes: FIXTURE_WORKSPACES=0|1|3 starts with no active workspace;
// FIXTURE_SSO=none|auth0|oidc (default okta) selects the Security card;
// FIXTURE_LOGO=none|found|upload starts Settings > General in that logo state (default found);
// FIXTURE_SECURITY=empty shows Security with no domains, SCIM, providers or clients.
// Extra-workspace shots: FIXTURE_ACTIVE_WORKSPACE=ws-1|ws-2 chooses a page directly;
// FIXTURE_HOSTING=active|past_due|canceled, FIXTURE_WORKSPACE_LIMIT=3 (unset = unlimited),
// FIXTURE_WORKSPACES=1|2|3, FIXTURE_ROLE=owner|member|viewer and
// FIXTURE_PARENT_MEMBER=0 select W1–W5 and the inaccessible-parent explanation.
const instanceWorkspaces = EXTRA_WORKSPACES.slice(0, Number(process.env.FIXTURE_WORKSPACES ?? 2));
const workspaceFixtures = instanceWorkspaces
  .filter((workspace) => process.env.FIXTURE_PARENT_MEMBER !== '0' || workspace.id !== 'ws-1')
  .map((workspace) => ({ ...workspace, role: process.env.FIXTURE_ROLE ?? workspace.role }));
let logoSource: 'upload' | 'connection' | null =
  process.env.FIXTURE_LOGO === 'none'
    ? null
    : process.env.FIXTURE_LOGO === 'upload'
      ? 'upload'
      : 'connection';
const logoFoundFrom = process.env.FIXTURE_LOGO === 'none' ? null : 'slack';
const LOGOS = {
  connection:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256"><rect width="256" height="256" fill="#1f4d3a"/><circle cx="100" cy="128" r="52" fill="#f4d35e"/><circle cx="156" cy="128" r="52" fill="#ee964b" fill-opacity=".85"/></svg>',
  upload:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256"><rect width="256" height="256" fill="#2b2d6e"/><path d="M128 52 204 184H52Z" fill="#fff"/></svg>',
};
let activeWorkspaceId: string | null =
  process.env.FIXTURE_ACTIVE_WORKSPACE ?? (process.env.FIXTURE_WORKSPACES ? null : 'ws-1');
const fixtureHosting = process.env.FIXTURE_HOSTING;
const workspaceLimit = () =>
  process.env.FIXTURE_WORKSPACE_LIMIT
    ? { used: instanceWorkspaces.length, max: Number(process.env.FIXTURE_WORKSPACE_LIMIT) }
    : null;
const securityEmpty = process.env.FIXTURE_SECURITY === 'empty';
const fixtureSso = securityEmpty ? 'none' : (process.env.FIXTURE_SSO ?? 'okta');
const SOCIAL = process.env.SOCIAL === '1';

/**
 * The segment vocabulary and three saved segments, for photographing the
 * builder (ADR 0025). The third uses the legacy flat-key format, which the
 * screen must open without changing what it selects.
 */
const OPS = {
  text: ['is', 'is_not', 'contains', 'not_contains', 'starts_with', 'is_empty', 'is_not_empty'],
  number: ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'between'],
  date: ['before', 'after', 'within_last', 'not_within_last', 'is_empty', 'is_not_empty'],
};

const field = (
  id: string,
  group: string,
  label: string,
  type: string,
  operators: string[],
  description: string,
  example: Record<string, unknown>,
  values?: string[],
) => ({ id, group, label, type, operators, description, example, ...(values ? { values } : {}) });

const SEGMENT_FIELDS = [
  field(
    'contact.search',
    'contact',
    'Search',
    'text',
    ['contains'],
    'Free text across name, handle, company and email.',
    { field: 'contact.search', op: 'contains', value: 'ada' },
  ),
  field('contact.name', 'contact', 'Name', 'text', OPS.text, 'The golden record’s name.', {
    field: 'contact.name',
    op: 'starts_with',
    value: 'Ada',
  }),
  field('contact.handle', 'contact', 'Handle', 'text', OPS.text, 'The golden record’s handle.', {
    field: 'contact.handle',
    op: 'is',
    value: 'ada',
  }),
  field(
    'contact.title',
    'contact',
    'Title',
    'text',
    OPS.text,
    'Job title, as a source reported it.',
    { field: 'contact.title', op: 'contains', value: 'engineer' },
  ),
  field(
    'contact.company',
    'contact',
    'Company',
    'text',
    OPS.text,
    'The company on the golden record.',
    { field: 'contact.company', op: 'contains', value: 'acme' },
  ),
  field(
    'contact.location_city',
    'contact',
    'City',
    'text',
    OPS.text,
    'City, as a source reported it.',
    { field: 'contact.location_city', op: 'is', value: 'Berlin' },
  ),
  field(
    'contact.email_domain',
    'contact',
    'Email domain',
    'text',
    OPS.text,
    'The domain of any verified address.',
    { field: 'contact.email_domain', op: 'is', value: 'acme.io' },
  ),
  field(
    'contact.has_email',
    'contact',
    'Has an email address',
    'boolean',
    ['is'],
    'Whether any account carries an address at all.',
    { field: 'contact.has_email', op: 'is', value: true },
  ),
  field('contact.is_team', 'contact', 'Is team', 'boolean', ['is'], 'The workspace’s own staff.', {
    field: 'contact.is_team',
    op: 'is',
    value: false,
  }),
  field(
    'contact.sources',
    'contact',
    'Sources',
    'enum',
    ['any_of', 'none_of'],
    'The sources the member has an account on.',
    { field: 'contact.sources', op: 'any_of', value: ['github'] },
    ['self', 'github', 'slack', 'discourse', 'generic', 'csv', 'enrichment'],
  ),
  field(
    'contact.identity_count',
    'contact',
    'Accounts',
    'number',
    OPS.number,
    'How many source accounts are joined into this person.',
    { field: 'contact.identity_count', op: 'gte', value: 2 },
  ),
  field(
    'contact.first_seen',
    'contact',
    'First seen',
    'date',
    OPS.date,
    'The earliest first_seen across the accounts.',
    { field: 'contact.first_seen', op: 'within_last', value: { days: 30 } },
  ),
  field(
    'contact.last_seen',
    'contact',
    'Last seen',
    'date',
    OPS.date,
    'The latest last_seen across the accounts.',
    { field: 'contact.last_seen', op: 'within_last', value: { days: 30 } },
  ),
  field(
    'contact.tags',
    'contact',
    'Tags',
    'list',
    ['any_of', 'none_of', 'is_empty'],
    'The community’s own labels.',
    { field: 'contact.tags', op: 'any_of', value: ['champion'] },
  ),
  field(
    'contact.segments',
    'contact',
    'Segments',
    'list',
    ['any_of', 'none_of'],
    'Membership of another segment.',
    { field: 'contact.segments', op: 'any_of', value: ['Champions'] },
  ),
  field(
    'contact.custom.Region',
    'contact',
    'Region',
    'text',
    OPS.text,
    'A custom field on this workspace.',
    { field: 'contact.custom.Region', op: 'is', value: 'EMEA' },
  ),
  field(
    'activity.count',
    'activity',
    'Activity count',
    'number',
    OPS.number,
    'How many events, narrowed by a required where.',
    {
      field: 'activity.count',
      op: 'gte',
      value: 1,
      where: { source: 'github', types: ['pull_request'], within_last_days: 30 },
    },
  ),
  field(
    'activity.first_at',
    'activity',
    'First activity',
    'date',
    OPS.date,
    'When the earliest matching event happened.',
    { field: 'activity.first_at', op: 'before', value: '2026-01-01T00:00:00.000Z' },
  ),
  field(
    'activity.last_at',
    'activity',
    'Last activity',
    'date',
    OPS.date,
    'When the latest matching event happened.',
    { field: 'activity.last_at', op: 'within_last', value: { days: 7 } },
  ),
  field(
    'activity.title',
    'activity',
    'Activity title',
    'text',
    ['contains', 'not_contains'],
    'A substring of the title a source published. Never message text.',
    { field: 'activity.title', op: 'contains', value: 'flaky' },
  ),
  field(
    'organisation.name',
    'organisation',
    'Organisation name',
    'text',
    OPS.text,
    'The member belongs to an organisation with this name.',
    { field: 'organisation.name', op: 'is', value: 'Acme' },
  ),
  field(
    'organisation.domain',
    'organisation',
    'Organisation domain',
    'text',
    OPS.text,
    'The corporate email domain it was derived from.',
    { field: 'organisation.domain', op: 'is', value: 'acme.io' },
  ),
  field(
    'organisation.member_count',
    'organisation',
    'Organisation size',
    'number',
    OPS.number,
    'How many of your community’s people are in it.',
    { field: 'organisation.member_count', op: 'gte', value: 5 },
  ),
  field(
    'organisation.tags',
    'organisation',
    'Organisation tags',
    'list',
    ['any_of', 'none_of'],
    'Tags on the organisation.',
    { field: 'organisation.tags', op: 'any_of', value: ['customer'] },
  ),
  field(
    'organisation.employees',
    'organisation',
    'Employees',
    'number',
    [...OPS.number, 'is_empty', 'is_not_empty'],
    'A headcount, which nothing in ocmgr fills in.',
    { field: 'organisation.employees', op: 'is_empty' },
  ),
];

const SEGMENTS = [
  {
    id: 'seg-1',
    name: 'Champions',
    description: 'People we would ask to speak at the meetup',
    entityType: 'contact',
    definition: {
      filter: {
        all: [
          { field: 'contact.company', op: 'contains', value: 'Acme' },
          { field: 'contact.last_seen', op: 'within_last', value: { days: 30 } },
          {
            field: 'activity.count',
            op: 'gte',
            value: 1,
            where: { source: 'github', types: ['pull_request'], within_last_days: 90 },
          },
        ],
      },
    },
    explicitCount: 6,
    memberCount: 412,
    filterCount: 406,
    evaluatedAt: iso(0),
    enteredLast7d: 23,
    leftLast7d: 7,
    createdAt: iso(120),
  },
  {
    id: 'seg-2',
    name: 'Meetup speakers',
    description: 'Added by hand, after each event',
    entityType: 'contact',
    definition: {},
    explicitCount: 18,
    memberCount: 18,
    filterCount: 0,
    evaluatedAt: null,
    enteredLast7d: 0,
    leftLast7d: 0,
    createdAt: iso(200),
  },
  {
    id: 'seg-3',
    name: 'Imported: active on GitHub',
    description: 'Came over from Common Room',
    entityType: 'contact',
    definition: {
      source: 'github',
      company: 'Lattice',
      seen_since: '2026-01-01T00:00:00.000Z',
      tags: ['champion'],
    },
    explicitCount: 0,
    memberCount: 1_204,
    filterCount: 1_204,
    evaluatedAt: iso(1),
    enteredLast7d: 4,
    leftLast7d: 1,
    createdAt: iso(300),
  },
];

const SEGMENT_TRANSITIONS = MEMBERS.slice(0, 8).map((m, index) => ({
  memberId: m.memberId,
  name: m.name,
  kind: index % 3 === 0 ? 'explicit' : 'filter',
  direction: index % 2 === 0 ? 'entered' : 'left',
  at: iso(index),
  reason: { by: 'profile.recomputed' },
}));

// Fixture-only factors. Never use these demonstrative codes for a real account.
const FACTOR_CODES = [
  '4f7k-2m9q',
  'x8c3-vn5t',
  'b2r6-pq4w',
  'm7j9-zt3e',
  'k5d8-hy2a',
  'w3n7-cf6u',
  'q9t2-ls8b',
  'e6p4-gx7m',
  'r8v5-ja3n',
  'h2y6-dk9c',
];
const FACTOR_REQUIRED = process.env.FIXTURE_TWO_FACTOR_REQUIRED === '1';
const FACTOR_ENABLED = process.env.FIXTURE_TWO_FACTOR !== '0';
const SIGN_IN_USERS = [
  {
    userId: 'user-1',
    name: 'Ada Lovelace',
    email: 'ada@lattice.com',
    role: 'owner',
    passkeys: 0,
    twoFactorEnabled: FACTOR_ENABLED,
    lastSignInMethod: 'two_factor',
  },
  {
    userId: 'user-2',
    name: 'Grace Hopper',
    email: 'grace@lattice.com',
    role: 'member',
    passkeys: 0,
    twoFactorEnabled: false,
    lastSignInMethod: 'sso',
  },
  {
    userId: 'user-3',
    name: 'Tom Ellis',
    email: 'tom@ellis.studio',
    role: 'member',
    passkeys: 1,
    twoFactorEnabled: true,
    lastSignInMethod: 'passkey',
  },
  {
    userId: 'user-4',
    name: 'Ana Ruiz',
    email: 'ana@lattice.com',
    role: 'member',
    passkeys: 0,
    twoFactorEnabled: false,
    lastSignInMethod: 'email_link',
  },
];

/** The Usage page's two months, with a quiet weekend so the chart has a shape. */
function usageFixture() {
  const scale = activeWorkspaceId === 'ws-1' ? 1 : 0.25;
  const today = new Date(fixtureNow);
  const iso = (date: Date) => date.toISOString().slice(0, 10);
  const first = Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 1, 1);
  const days: { day: string; metric: string; count: number }[] = [];
  for (let at = first; at <= fixtureNow; at += 86_400_000) {
    const date = new Date(at);
    const weekend = date.getUTCDay() === 0 || date.getUTCDay() === 6 ? 0.4 : 1;
    const wave = 1 + 0.25 * Math.sin(date.getUTCDate());
    const count = Math.round(2_600 * scale * weekend * wave);
    days.push({ day: iso(date), metric: 'events_in', count });
    days.push({ day: iso(date), metric: 'events_out', count: Math.round(count / 6) });
  }
  const month = (key: string) => {
    const total = (metric: string) =>
      days
        .filter((row) => row.metric === metric && row.day.startsWith(key))
        .reduce((sum, row) => sum + row.count, 0);
    const provider = (name: string, calls: number) => ({
      provider: name,
      month: key,
      calls,
      refunded: 0,
      cap: 1_000,
      remaining: 1_000 - calls,
      hasKey: true,
      lastCallAt: null,
    });
    return {
      month: key,
      totals: {
        events_in: total('events_in'),
        events_out: total('events_out'),
        events_in_backfill: 0,
        events_out_backfill: 0,
      },
      judgment: provider('jev', 212),
      tone: provider('jev', 96),
    };
  };
  const months = [month(iso(today).slice(0, 7)), month(iso(new Date(first)).slice(0, 7))];
  return {
    family:
      fixtureHosting !== undefined && instanceWorkspaces.length > 1
        ? familyUsage(activeWorkspaceId, instanceWorkspaces)
        : null,
    days,
    months,
    refreshed_at: new Date(fixtureNow - 3_600_000).toISOString(),
    judgment: months[0]?.judgment,
    tone: months[0]?.tone,
  };
}

const ROUTES: Record<string, (url: URL) => unknown> = {
  '/auth/context': () =>
    signedIn
      ? {
          signedIn: true,
          twoFactorEnabled: FACTOR_ENABLED && !FACTOR_REQUIRED,
          twoFactorRequired: FACTOR_REQUIRED,
          methods: { magicLink: true, github: SOCIAL, slack: SOCIAL },
          user: { id: 'user-1', email: 'ada@lattice.com', name: 'Ada Lovelace' },
          workspaces: workspaceFixtures.map((workspace) => ({
            ...workspace,
            logo:
              workspace.id === 'ws-1' && logoSource !== null
                ? `/auth/workspace-logo/ws-1?v=${logoSource === 'upload' ? 'b2' : 'a1'}`
                : null,
          })),
          activeWorkspaceId,
        }
      : { signedIn: false, methods: { magicLink: true, github: SOCIAL, slack: SOCIAL } },
  '/auth/oauth/connectors': () => ({
    mcpUrl: `http://localhost:${port}/mcp/ws-1`,
    oauth: true,
    connectors: [
      {
        clientId: 'https://claude.ai/metadata',
        name: 'Claude',
        kind: 'cimd',
        uri: 'https://claude.ai',
        userId: 'user-1',
        email: 'ada@lattice.com',
        scopes: ['read', 'write'],
        authorisedAt: iso(10),
        grantId: 'workspace-grant',
        lastRenewedAt: iso(1),
        workspace: true,
        gateways: [],
        mine: true,
      },
      {
        clientId: 'local-agent',
        name: 'Local automation',
        kind: 'registered',
        uri: null,
        userId: 'user-2',
        email: 'grace@lattice.com',
        scopes: ['read'],
        authorisedAt: iso(20),
        grantId: 'gateway-grant',
        lastRenewedAt: null,
        workspace: false,
        gateways: ['notion'],
        mine: false,
      },
    ],
  }),
  '/v1/workspace-users': () => ({
    callerId: 'user-1',
    users: SIGN_IN_USERS.map((user) => ({
      ...user,
      joinedAt: iso(64),
      isCaller: user.userId === 'user-1',
    })),
    invitations: [],
  }),
  '/auth/two-factor/status': () => ({
    enabled: FACTOR_ENABLED,
    totpEnabled: FACTOR_ENABLED,
    passkeys: 0,
    passkeysAllowed: true,
    backupCodesRemaining: 8,
  }),
  '/auth/passkey/list-user-passkeys': () => [],
  '/auth/two-factor/enable': () => ({
    totpURI: 'otpauth://totp/Datum:ada%40lattice.com?secret=JBSWY3DPEHPK3PXP&issuer=Datum',
    backupCodes: FACTOR_CODES,
  }),
  '/auth/two-factor/view-backup-codes': () => ({ backupCodes: FACTOR_CODES.slice(0, 8) }),
  '/auth/two-factor/generate-backup-codes': () => ({ backupCodes: FACTOR_CODES }),
  '/auth/organization/list-members': () => ({
    members: SIGN_IN_USERS.map((user, index) => ({
      id: `m-${index + 1}`,
      userId: user.userId,
      role: user.role,
      createdAt: iso(64),
      user: { id: user.userId, name: user.name, email: user.email },
    })),
  }),
  '/auth/organization/list-invitations': () => [
    {
      id: 'inv-1',
      email: 'tomasz@lattice.com',
      role: 'member',
      status: 'pending',
      expiresAt: iso(-5),
    },
  ],
  '/v1/segments/fields': () => ({ fields: SEGMENT_FIELDS }),
  // Everything but `filterCount`, as `/openapi.json` describes it: the
  // membership is materialised, so the list route carries it. `evaluatedAt` is
  // omitted rather than null for a segment nothing has walked.
  '/v1/segments': () => ({
    segments: SEGMENTS.map(({ filterCount, evaluatedAt, ...rest }) => ({
      ...rest,
      ...(evaluatedAt === null ? {} : { evaluatedAt }),
    })),
    total: SEGMENTS.length,
    limit: 100,
  }),
  '/v1/segments/preview': () => ({
    count: 412,
    sample: MEMBERS.slice(0, 8),
  }),
  '/v1/enrichment/usage': () => ({
    month: new Date(fixtureNow).toISOString().slice(0, 7),
    providers: ['pdl', 'apollo', 'mcp'].map((provider) => ({
      provider,
      connectionId: null,
      hasKey: false,
      calls: 0,
      cap: 0,
      remaining: 0,
    })),
  }),
  '/v1/routing-rules': () => ({
    rules: [
      {
        name: 'New GitHub issues',
        source: 'github',
        eventTypes: ['issue_opened'],
        channelName: 'support',
        sent: 41,
      },
      {
        name: 'Unanswered questions',
        source: 'discourse',
        eventTypes: ['topic'],
        channelName: 'community-team',
        sent: 12,
      },
      {
        name: 'Community activity',
        source: 'slack',
        eventTypes: [],
        channelName: 'community',
        sent: 86,
      },
    ].map((rule, i) => ({
      id: `rule-${i}`,
      name: rule.name,
      source: rule.source,
      eventTypes: rule.eventTypes,
      filter: { not_team: true, ...(i === 1 ? { needs_reply: { after_hours: 24 } } : {}) },
      destination: {
        kind: 'channel',
        connectionId: 'c1',
        channelId: `C${i}`,
        channelName: rule.channelName,
      },
      enabled: true,
      state: 'active',
      createdAt: iso(10),
      updatedAt: iso(1),
      deliveries: { sent: rule.sent, pending: 0, failed: 0, skipped: 0 },
      deliveryStats: {
        windowDays: 7,
        lastDeliveredAt: iso((i + 1) / 48),
        counts: { delivered: rule.sent, failed: 0, skipped: 0, held: 0 },
        byReason: [],
        days: [],
      },
    })),
    readiness: [
      {
        connectionId: 'c1',
        name: 'Slack',
        canPost: true,
        canDm: true,
        canReadMembers: true,
        checkedAt: iso(0),
        ruleCount: 3,
      },
    ],
    total: 3,
    limit: 100,
  }),
  '/v1/events': () => ({ events: [], total: 0, limit: 5 }),
  '/v1/events/attempts': () => ({
    attempts: [
      ['a-1', 'segment.member_entered', 'success', '200', 0.02],
      ['a-2', 'member.updated', 'failed', '503', 0.3],
      ['a-3', 'member.merged', 'failed', 'timeout', 0.9],
      ['a-4', 'member.created', 'success', '200', 1.1],
      ['a-5', 'member.tagged', 'success', '200', 1.5],
      ['a-6', 'segment.member_entered', 'success', '200', 3.2],
    ].map(([id, topic, status, code, hours]) => ({
      id,
      eventId: `evt_${id}`,
      destinationId: 'cr_welcome',
      topic,
      status,
      deliveryStatus: status,
      time: new Date(Date.now() - Number(hours) * 3600000).toISOString(),
      code,
      attemptNumber: status === 'failed' ? 3 : 1,
      manual: false,
      reason: status === 'failed' ? 'The routine did not answer within 30 seconds.' : null,
      nextAttemptAt: id === 'a-2' ? new Date(Date.now() + 600000).toISOString() : null,
    })),
  }),
  '/v1/destinations': () => ({
    configured: false,
    destinations: [
      {
        id: 'cr_welcome',
        type: 'claude_routine',
        topics: ['member.created'],
        filters: {},
        disabledAt: null,
        createdAt: iso(9),
        target: 'https://api.anthropic.com/v1/claude_code/routines/trig_welcome/fire',
        config: {
          instructions: 'Welcome new members',
          url: 'https://api.anthropic.com/v1/claude_code/routines/trig_welcome/fire',
        },
        recentFailures: 0,
        lastAttemptStatus: 'delivered',
        lastDeliveredAt: iso(1 / 24),
        deliveryStats: {
          windowDays: 7,
          days: [160, 172, 181, 149, 190, 168, 166].map((delivered, i) => ({
            date: iso(6 - i).slice(0, 10),
            delivered,
            failed: i === 5 ? 2 : i === 6 ? 1 : 0,
          })),
          counts: { delivered: 1186, failed: 3, skipped: 0, held: 0 },
        },
      },
    ],
  }),
  '/v1/events/subscriptions/triggers': () => ({
    events: [
      {
        name: 'member.created',
        label: 'A person appeared in the community for the first time.',
        inputSchema: { properties: {} },
      },
    ],
  }),
  '/v1/events/subscriptions': () => ({
    subscriptions: [
      {
        id: 'sub_member_changes',
        eventName: 'member.updated',
        purpose: 'Member changes',
        arguments: { skip_self: true },
      },
      {
        id: 'sub_champions',
        eventName: 'segment.entered',
        purpose: 'New champions',
        arguments: { segment_id: 'seg-1' },
      },
    ].map((subscription, i) => ({
      ...subscription,
      workspaceId: 'ws-1',
      principal: 'user:user-1',
      clientId: 'https://claude.ai/metadata',
      mine: true,
      active: true,
      triggerLabel: i === 0 ? 'A member’s profile changed.' : 'A member joined a segment.',
      createdAt: iso(7),
      expiresAt: iso(-20),
      lastDeliveryAt: iso((i + 1) / 12),
      eventsLast7Days: i === 0 ? 74 : 6,
      highVolume: false,
      recommended: true,
    })),
    failedDeliveries: [],
  }),
  '/v1/events/topics': () => ({ topics: [] }),
  '/v1/agent-connections': () => ({ connections: [] }),
  '/v1/sso/scim': (): ScimConnection =>
    fixtureSso === 'none'
      ? {
          state: 'disconnected',
          connectionId: null,
          groups: 0,
          credentials: [],
          events: [],
          activeUsers: 0,
          lastRequestAt: null,
          baseUrl: 'https://app.ocmgr.com/auth/scim/v2',
        }
      : {
          state: 'connected',
          connectionId: 'scim-1',
          groups: 2,
          baseUrl: 'https://app.ocmgr.com/auth/scim/v2',
          activeUsers: 42,
          lastRequestAt: iso(0.02),
          credentials: [
            {
              id: 'cred-1a2b',
              createdAt: iso(10),
              status: 'active',
              expiresAt: iso(-355),
              lastUsedAt: iso(0.02),
            },
          ],
          events: [],
        },
  '/v1/idp/trust': (): { issuers: TrustedIssuer[] } => ({
    issuers: securityEmpty
      ? []
      : [
          {
            id: 'iss-1',
            issuer: 'https://lattice.okta.com',
            allowedGrants: ['jwt_bearer', 'token_exchange'],
            enabled: true,
            workspaceId: 'ws-1',
            acceptedAudiences: ['https://app.ocmgr.com'],
            jwksUri: 'https://lattice.okta.com/oauth2/v1/keys',
            createdBy: 'user-1',
            updatedAt: iso(10),
            createdAt: iso(10),
          },
        ],
  }),
  '/v1/idp/clients': (): { clients: GatewayClient[] } => ({
    clients: securityEmpty
      ? []
      : [
          {
            id: 'cl-1',
            name: 'Kong gateway',
            clientId: 'kong-prod',
            authMethod: 'client_secret_basic',
            workspaceId: 'ws-1',
            jwksUri: null,
            disabledAt: null,
            createdBy: 'user-1',
            updatedAt: iso(5),
            secretRotatedAt: iso(5),
            allowedGrants: ['token_exchange'],
            enabled: true,
            createdAt: iso(20),
          },
        ],
  }),
  '/v1/sso/domains': () => ({
    domains: securityEmpty
      ? []
      : [
          {
            domain: 'lattice.dev',
            status: 'verified',
            txt: {
              name: '_datum-verify.lattice.dev',
              value: 'datum-verify=7f3c9a1e5b2d4c86a0e1f9b37d2c58e4',
            },
            usedForSso: fixtureSso !== 'none',
          },
          {
            domain: 'lattice.io',
            status: 'pending',
            txt: {
              name: '_datum-verify.lattice.io',
              value: 'datum-verify=0b9e44c1a7d35f2e8c6a1d90f3b7e215',
            },
            usedForSso: false,
          },
        ],
  }),
  '/v1/sso/provider': () => ({
    provider:
      fixtureSso === 'none'
        ? null
        : {
            providerId: '5b0c3d2e-6f1a-4c8b-9e7d-2a4f6b8c0d1e',
            protocol: 'oidc',
            saml: null,
            preset: fixtureSso,
            requireSso: false,
            displayName: fixtureSso === 'oidc' ? 'Lattice Login' : null,
            tokenAuth: fixtureSso === 'auth0' ? 'post' : 'basic',
            tokenAuthOverride: null,
            enabled: true,
            issuer:
              fixtureSso === 'auth0' ? 'https://lattice.eu.auth0.com/' : 'https://lattice.okta.com',
            clientId: '0oa9x2k7d1QbF3vT5d7',
            clientSecretSet: true,
            domain: 'lattice.dev',
            status: 'verified',
            redirectUri:
              'http://localhost:4173/auth/sso/callback/5b0c3d2e-6f1a-4c8b-9e7d-2a4f6b8c0d1e',
            startUrl:
              'http://localhost:4173/auth/sso/start?providerId=5b0c3d2e-6f1a-4c8b-9e7d-2a4f6b8c0d1e',
          },
  }),
  '/auth/sso/lookup': (url) =>
    fixtureSso !== 'none' && url.searchParams.get('domain') === 'lattice.dev'
      ? {
          sso: true,
          required: false,
          providerId: '5b0c3d2e-6f1a-4c8b-9e7d-2a4f6b8c0d1e',
          preset: fixtureSso,
          displayName: fixtureSso === 'oidc' ? 'Lattice Login' : null,
        }
      : { sso: false },
  '/v1/api-keys': () => ({
    keys: [
      {
        id: 'key-1',
        name: 'zapier push',
        prefix: 'ocmgr_live_9f3a7c2e',
        scopes: ['read', 'write'],
        createdAt: iso(41),
        createdBy: 'ada@lattice.com',
        lastUsedAt: iso(0),
        revokedAt: null,
        purpose: 'integration',
      },
      {
        id: 'key-3',
        name: 'Swag Fridays routine',
        prefix: 'ocmgr_live_7c2e5d10',
        scopes: ['read', 'write'],
        createdAt: iso(9),
        createdBy: 'ada@lattice.com',
        lastUsedAt: iso(0),
        revokedAt: null,
        purpose: 'agent',
      },
      {
        id: 'key-2',
        name: 'first',
        prefix: 'ocmgr_live_1b4d8e02',
        scopes: ['admin'],
        createdAt: iso(220),
        createdBy: null,
        lastUsedAt: iso(12),
        revokedAt: null,
        purpose: 'integration',
      },
    ],
  }),
  '/v1/stats': () => ({
    hosting: {
      hosted: fixtureHosting !== undefined,
      status: fixtureHosting ?? null,
      state:
        fixtureHosting === 'past_due'
          ? 'grace'
          : fixtureHosting === 'canceled'
            ? 'read_only'
            : 'open',
      writes: fixtureHosting !== 'canceled',
      readOnlyAt:
        fixtureHosting === 'past_due' ? iso(-14) : fixtureHosting === 'canceled' ? iso(1) : null,
      endsAt: null,
      message:
        fixtureHosting === 'past_due'
          ? 'The last payment failed. Update the payment method to keep using Datum.'
          : fixtureHosting === 'canceled'
            ? 'The subscription has ended. Imports and deliveries are paused, and new webhooks are kept for 14 days.'
            : null,
      manageUrl: fixtureHosting === undefined ? null : 'https://polar.sh/ocmgr/portal',
    },
    connections: 4,
    organisations: 2_114,
    identities: {
      total: 24_918,
      bySource: { slack: 12_402, github: 7_318, discourse: 3_902, csv: 1_296 },
      provenance: 0,
      accounts: 24_918,
    },
    observations: 91_204,
    activityEvents: 418_223,
    // `community` is what every screen means by "people"; `active` counts the
    // customer's own staff too.
    members: {
      active: 18_451,
      tombstone: 1_142,
      multiIdentity: 4_871,
      community: 18_402,
      bySource: { slack: 11_204, github: 6_118, discourse: 3_511, csv: 1_190 },
    },
    links: {
      open: 6_318,
      byMethod: { probabilistic: 4_102, 'deterministic:verified_email': 2_216 },
    },
    review: { open: 143, byStatus: { open: 143, accepted: 2_918, rejected: 411, skipped: 62 } },
  }),
  '/v1/reports': () => ({ reports: [] }),
  '/v1/connectors': () => listConnectors(),
  '/v1/connections': () => ({ connections: SOURCE_FIXTURES }),
  /*
   * Presence, which is Activity's other view. The window has holes in it on
   * purpose: an unobserved day is absent from `perDay` rather than zero, and
   * a chart drawn from this should show the gaps rather than a flat floor.
   */
  '/v1/presence': () => ({
    from: '2026-09-01',
    to: '2026-09-17',
    sources: [
      {
        connectionId: 'c3',
        enabled: true,
        mode: 'discourse',
        host: 'forum.lattice.dev',
        lastSuccessAt: iso(0),
        lastError: null,
        coverage: 'Observed days only; missing observations do not establish absence.',
      },
    ],
    perDay: [14, 19, 12, 0, 0, 22, 26, 17, 21, 0, 18, 24, 29, 23, 0, 16, 20].flatMap(
      (members, day) =>
        members === 0 ? [] : [{ day: `2026-09-${String(day + 1).padStart(2, '0')}`, members }],
    ),
    days: [
      {
        day: '2026-09-17',
        connectionId: 'c3',
        memberId: 'mem-slack:priya.r',
        name: 'Priya Raghunathan',
        bases: ['daily_active'],
        firstAt: iso(0),
        lastAt: iso(0),
        daysVisited: 11,
        contributions: 6,
      },
      {
        day: '2026-09-16',
        connectionId: 'c3',
        memberId: 'mem-2',
        name: 'Tomasz Wiśniewski',
        bases: ['last_seen'],
        firstAt: null,
        lastAt: null,
        daysVisited: 4,
        contributions: 0,
      },
    ],
  }),
  '/v1/inbound': (url) => ({
    events: INBOUND_FIXTURES.filter(
      (e) => !url.searchParams.has('status') || e.status === url.searchParams.get('status'),
    ),
  }),
  '/v1/review': (url) => {
    const min = Number(url.searchParams.get('min_score') ?? '0');
    const matching = ITEMS.filter((i) => i.score >= min);
    // 143 open, of which 31 are at or above 0.95 — the artboard's two numbers.
    const total = min === 0 ? 143 : min >= 0.95 ? 31 : matching.length;
    return { items: matching, total, statusCounts: {} };
  },
  '/v1/notes': (url) => ({
    notes: [
      {
        id: 'note-1',
        targetType: url.searchParams.get('targetType'),
        targetId: url.searchParams.get('targetId'),
        body: 'Met at the community meetup. Interested in sharing their onboarding experience at the next event.',
        createdAt: iso(2),
        redactedAt: null,
        createdBy: { type: 'api', id: 'Zapier' },
      },
    ],
  }),
  '/v1/members': (url) => {
    const q = (url.searchParams.get('query') ?? '').toLowerCase();
    const matching =
      q === '' ? MEMBERS : MEMBERS.filter((m) => `${m.name} ${m.handle}`.toLowerCase().includes(q));
    return {
      members: matching,
      total: q === '' ? 18_402 : matching.length,
      limit: 25,
      sort: url.searchParams.get('sort') ?? 'last_seen',
    };
  },
  '/v1/usage': () => usageFixture(),
  '/v1/settings': () => ({
    logo: { source: logoSource, foundFrom: logoFoundFrom },
    workspaceLimit: workspaceLimit(),
    requireTwoFactor: FACTOR_REQUIRED,
    ssoDefaultRole: 'member',
    teamDomains: ['lattice.dev'],
    replySlaHours: 4,
    teamTag: 'team',
    agent_privacy: process.env.FIXTURE_PRIVACY ?? 'pseudonymous',
  }),
  '/v1/custom-fields': () => ({
    fields: [
      {
        id: 'cf-1',
        key: 'plan',
        name: 'Plan tier',
        valueType: 'string',
        entityType: 'contact',
        subject: 'member',
        agentVisible: true,
      },
      {
        id: 'cf-2',
        key: 'nps',
        name: 'NPS score',
        valueType: 'number',
        entityType: 'contact',
        subject: 'member',
        agentVisible: false,
      },
    ],
  }),
  '/v1/gateway-servers': () => ({
    servers: process.env.FIXTURE_NO_GATEWAYS ? [] : GATEWAYS,
    nextCursor: null,
  }),
  '/v1/resolutions': (url) => {
    const server = url.searchParams.get('server');
    const rows = server ? RESOLUTIONS.filter((r) => r.server === server) : RESOLUTIONS;
    return {
      resolutions: rows.slice(0, Number(url.searchParams.get('limit') ?? 50)),
      nextCursor: null,
    };
  },
  '/v1/tags': (url) => {
    const tags = ['team', ...TAGS].map((name, i) => ({
      id: `tag-${i}`,
      name,
      entityTypes: ['contact'],
      memberCount: 40 - i * 5,
      organisationCount: Math.max(0, 12 - i * 3),
      createdAt: iso(200),
    }));
    const archived = {
      id: 'archived',
      name: 'Early adopter',
      entityTypes: ['contact'],
      memberCount: 0,
      organisationCount: 0,
      createdAt: iso(300),
      deletedAt: iso(5),
    };
    return {
      tags: url.searchParams.has('include_archived') ? [...tags, archived] : tags,
      total: tags.length,
      limit: 200,
    };
  },
  '/v1/organisations': (url) => ({
    organisations: ORGANISATIONS,
    total: 2_114,
    limit: 25,
    sort: url.searchParams.get('sort') ?? 'members',
    newThisMonth: 38,
  }),
  '/v1/activity/summary': (url) => {
    const days = Number(url.searchParams.get('days') ?? 90);
    const daily = url.searchParams.get('granularity') === 'day';
    const until = new Date(url.searchParams.get('until') ?? fixtureNow);
    const since = new Date(until.getTime() - (daily ? days - 1 : days) * 86_400_000);
    if (daily) since.setUTCHours(0, 0, 0, 0);
    const count = daily ? days : Math.ceil(days / 7);
    const page = ROUTES['/v1/activity']?.(url) as {
      events: { source: string; occurredAt: string }[];
    };
    const sources = new Map<string, { source: string; total: number; buckets: number[] }>();
    for (const event of page.events) {
      const age = until.getTime() - Date.parse(event.occurredAt);
      if (age < 0 || Date.parse(event.occurredAt) < since.getTime()) continue;
      const row = sources.get(event.source) ?? {
        source: event.source,
        total: 0,
        buckets: Array<number>(count).fill(0),
      };
      const bucket = daily
        ? Math.floor((Date.parse(event.occurredAt) - since.getTime()) / 86_400_000)
        : count - 1 - Math.min(count - 1, Math.floor(age / 604_800_000));
      row.buckets[bucket] = (row.buckets[bucket] ?? 0) + 1;
      row.total++;
      sources.set(event.source, row);
    }
    return {
      memberId: url.searchParams.get('member_id'),
      since: since.toISOString(),
      until: until.toISOString(),
      sources: [...sources.values()].sort((a, b) => b.total - a.total),
    };
  },
  '/v1/activity': (url) => {
    const member = url.searchParams.get('member_id');
    // Priya's two accounts, drawn as the artboard draws them: Slack busy right
    // through, GitHub busy early and quiet for the last month.
    if (member === 'mem-slack:priya.r' || member === 'mem-github:priyar') {
      const events: unknown[] = [];
      for (let day = 0; day < 90; day += 1) {
        const slack = day % 3 === 0 ? 8 : 6;
        for (let n = 0; n < slack; n += 1) {
          events.push({
            memberId: member,
            identityId: 'id-a',
            source: 'slack',
            type: 'message',
            occurredAt: iso(day),
          });
        }
        if (day > 30 && day % 4 === 0) {
          events.push({
            memberId: member,
            identityId: 'id-b',
            source: 'github',
            type: 'pull_request',
            occurredAt: iso(day),
          });
        }
      }
      return { events, total: events.length };
    }
    return {
      events: Array.from({ length: 25 }, (_, i) => {
        const who = MEMBERS[i % MEMBERS.length];
        const source = ['github', 'discourse', 'slack'][i % 3] as string;
        const type = ['pull_request', 'topic', 'message'][i % 3] as string;
        return {
          id: `act-${i}`,
          memberId: who?.memberId ?? 'mem-2',
          identityId: `id-${i}`,
          actor: `${source}:${who?.handle ?? 'someone'}`,
          source,
          type,
          occurredAt: iso(Math.floor(i / 7)),
          ref: ['lattice/sync-engine', 'Show and tell', '#help'][i % 3],
          threadRef: `${source}:thread:${i}`,
          // A title, never a summary: the feed shows what a thread is called
          // and there is no message text to paraphrase (ADR 0007).
          title: FEED_TITLES[i % FEED_TITLES.length],
          actorName: who?.name ?? 'Someone',
          actorTitle: who?.title,
          actorOrganisation: who?.company,
          actorTags: who?.tags ?? [],
          team: false,
          pendingReview: i % 8 === 3 ? 1 : 0,
          needsReply: type !== 'pull_request' && i % 5 === 2,
        };
      }),
      limit: 25,
      total: 58_504,
      last28Days: 1_841,
    };
  },
  '/v1/links': (url) => {
    const max = Number(url.searchParams.get('max_confidence') ?? '1');
    const matching = LINKS.filter((l) => l.confidence <= max);
    return { links: matching, total: matching.length };
  },
  '/v1/audit': () => ({
    events: [
      {
        id: 'a1',
        action: 'link.added',
        actor: { type: 'user' },
        subjects: { linkId: 'link-1', survivor: 'mem-slack:priya.r' },
        reason: 'Reviewed side by side in the queue.',
        createdAt: iso(0),
      },
      {
        id: 'a2',
        action: 'link.removed',
        actor: { type: 'user' },
        subjects: { linkId: 'link-9' },
        reason: 'Not the same person — two Lars.',
        createdAt: iso(1),
      },
      {
        id: 'a3',
        action: 'link.added',
        actor: { type: 'system' },
        subjects: { linkId: 'link-2', survivor: 'mem-4' },
        createdAt: iso(2),
      },
      {
        id: 'a4',
        action: 'identity.split',
        actor: { type: 'user' },
        subjects: { memberId: 'mem-3' },
        reason: 'This account belongs to somebody else.',
        createdAt: iso(5),
      },
    ],
    total: 4,
  }),
};

const explainFor = (id: string) => ({
  memberId: id,
  identities: [
    {
      identityId: 'id-a',
      source: 'slack',
      externalId: 'priya.r',
      connectionId: 'c1',
      label: 'slack:priya.r',
      firstSeen: '2024-03-04T09:00:00.000Z',
      lastSeen: iso(1),
    },
    {
      identityId: 'id-b',
      source: 'github',
      externalId: 'priyar',
      connectionId: 'c2',
      label: 'github:priyar',
      firstSeen: '2019-11-12T09:00:00.000Z',
      lastSeen: iso(3),
    },
    {
      identityId: 'id-g',
      source: 'discourse',
      externalId: 'praghu',
      connectionId: 'c3',
      label: 'discourse:praghu',
      firstSeen: '2023-06-01T09:00:00.000Z',
      lastSeen: iso(20),
    },
  ],
  links: [
    {
      linkId: 'link-1',
      a: 'id-a',
      b: 'id-b',
      aLabel: 'slack:priya.r',
      bLabel: 'github:priyar',
      confidence: 0.71,
      method: 'probabilistic',
      pinned: false,
      createdBy: { type: 'system' },
      createdAt: iso(3),
      evidence: ['handle equal after normalisation, rarity 0.94', 'display name equal'],
      signals: [],
      gate: [],
      guards: [],
    },
    {
      linkId: 'link-4',
      a: 'id-a',
      b: 'id-g',
      aLabel: 'slack:priya.r',
      bLabel: 'discourse:praghu',
      confidence: 0.97,
      method: 'deterministic:verified_email',
      pinned: false,
      createdBy: { type: 'user', id: 'gareth' },
      createdAt: iso(30),
      reason: 'Confirmed in a call.',
      evidence: ['verified email hash equal'],
      signals: [],
      gate: [],
      guards: [],
    },
  ],
  openReviewItems: [],
});

const memberFor = (id: string) => ({
  memberId: id,
  name: 'Priya Raghunathan',
  handle: 'priya.r',
  sources: ['slack', 'github', 'discourse'],
  identityCount: 3,
  linkCount: 2,
  activityCount: 1_284,
  contributionCount: 1_284,
  firstSeen: '2019-11-12T09:00:00.000Z',
  lastSeen: iso(1),
  identities: explainFor(id).identities,
  tags: ['champion', 'meetup host'],
  segments: [
    { id: 'seg-1', name: 'Champions', kind: 'filter', enteredAt: iso(9) },
    { id: 'seg-2', name: 'Meetup speakers', kind: 'explicit', enteredAt: iso(40) },
  ],
  emails: ['priya@lattice.dev'],
  urls: ['https://github.com/priyar'],
  profile: {
    name: 'Priya Raghunathan',
    handle: 'priya.r',
    company: 'Lattice',
    title: 'Staff Engineer',
    location_city: 'Bengaluru',
    location_country: 'IN',
  },
  team: false,
  organisations: [
    {
      id: 'org-1',
      key: 'domain:lattice.dev',
      name: 'Lattice',
      kind: 'email_domain',
      members: 14,
    },
  ],
  /*
   * The sentences the Profile card draws, exactly as the engine generates them
   * from the golden record's `why`. "Email domain" is the odd one and the
   * important one: it is not an observation at all, it is the company we
   * derived from a corporate address, and the row says so.
   */
  provenance: [
    { field: 'name', value: ['Priya Raghunathan'], sentence: 'Slack, agrees with GitHub' },
    { field: 'title', value: ['Staff Engineer'], sentence: 'GitHub bio, newer than Slack' },
    { field: 'company', value: ['Lattice'], sentence: 'Email domain', derived: true },
    { field: 'email', value: ['priya@lattice.dev'], sentence: 'Slack, verified' },
    {
      field: 'location',
      value: ['Bengaluru', 'IN'],
      sentence: 'Slack · GitHub says “Bangalore”',
    },
    {
      field: 'links',
      value: ['https://github.com/priyar'],
      sentence: 'GitHub profile',
    },
  ],
});

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://localhost:${port}`);

  if (url.pathname === '/v1/workspaces' && req.method === 'POST') {
    let data = '';
    for await (const chunk of req) data += chunk;
    const limit = workspaceLimit();
    if (limit && limit.used >= limit.max) {
      res.writeHead(409, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            code: 'CONFLICT',
            message: 'Workspace limit reached.',
            hint: `OCMGR_MAX_WORKSPACES is ${limit.max}.`,
          },
        }),
      );
      return;
    }
    const workspace = {
      id: `ws-${instanceWorkspaces.length + 1}`,
      name: JSON.parse(data).name,
      slug: 'new-workspace',
      role: 'owner' as const,
    };
    instanceWorkspaces.push(workspace);
    workspaceFixtures.push(workspace);
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ...workspace, billingWorkspaceId: 'ws-1' }));
    return;
  }
  if (url.pathname === '/auth/workspace-logo/ws-1' && logoSource !== null) {
    res.writeHead(200, { 'content-type': 'image/svg+xml' });
    res.end(LOGOS[logoSource]);
    return;
  }
  if (url.pathname === '/v1/settings' && req.method === 'PATCH') {
    let data = '';
    for await (const chunk of req) data += chunk;
    const { logo } = JSON.parse(data) as { logo?: string | null };
    if (logo !== undefined)
      logoSource = logo !== null ? 'upload' : logoFoundFrom === null ? null : 'connection';
  }
  if (url.pathname === '/auth/organization/set-active' && req.method === 'POST') {
    let data = '';
    for await (const chunk of req) data += chunk;
    const chosen = JSON.parse(data).organizationId;
    if (workspaceFixtures.some((workspace) => workspace.id === chosen)) activeWorkspaceId = chosen;
  }
  if (url.pathname.startsWith('/auth/')) {
    const handler = ROUTES[url.pathname];
    // Except for the in-memory workspace picker, writes are answered `ok` and
    // change nothing: this is a fixture for photographing screens, not a
    // second implementation of Better Auth.
    const body = handler === undefined ? { status: true, success: true } : handler(url);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
    return;
  }

  if (url.pathname.startsWith('/v1/')) {
    const handler = ROUTES[url.pathname];
    let body: unknown;
    if (handler !== undefined) body = handler(url);
    else if (url.pathname.startsWith('/v1/connectors/'))
      body = describeConnector(
        decodeURIComponent(url.pathname.split('/')[3] ?? ''),
        `http://localhost:${port}`,
      );
    else if (url.pathname.startsWith('/v1/destinations/'))
      body = (ROUTES['/v1/destinations'] as (url: URL) => { destinations: unknown[] })(url)
        .destinations[0];
    else if (url.pathname.startsWith('/v1/connections/') && url.pathname.endsWith('/stats')) {
      // The overview reads a rollup, not the connection settings returned below.
      const connectionId = url.pathname.split('/')[3] ?? '';
      const accounts = SOURCE_FIXTURES.find((c) => c.id === connectionId)?.identityCount ?? 0;
      body = {
        connectionId,
        since: iso(30),
        computedAt: iso(0),
        accounts,
        linked: { accounts: 0, share: accounts ? 0 : null },
        review: { open: 0, created: 0, workspaceOpen: 143 },
        contributions30d: 0,
        historyEnabled: null,
      } satisfies Json200<'get_connection_stats'>;
    } else if (url.pathname.startsWith('/v1/connections/') && url.pathname.endsWith('/runs'))
      body = {
        runs: [
          ['r-1', 'poll', 'succeeded', 0.5, 134, 412, 38],
          ['r-2', 'poll', 'succeeded', 1.5, 111, 268, 12],
          ['r-3', 'poll', 'failed', 2.5, 41, 0, 0],
          ['r-4', 'poll', 'succeeded', 3.5, 72, 97, 4],
          ['r-5', 'backfill', 'succeeded', 26, 848, 18330, 1204],
        ].map(([id, kind, status, hours, seconds, read, created]) => {
          const startedAt = new Date(Date.now() - Number(hours) * 3600000);
          return {
            id,
            kind,
            status,
            startedAt: startedAt.toISOString(),
            finishedAt: new Date(startedAt.getTime() + Number(seconds) * 1000).toISOString(),
            pages: status === 'failed' ? 3 : 9,
            counts:
              status === 'failed'
                ? {}
                : { identitiesRead: Number(read), identitiesCreated: Number(created) },
            ...(status === 'failed'
              ? {
                  error:
                    'Rate limited by the provider (HTTP 429); the next run resumes from page 3.',
                }
              : {}),
          };
        }),
      };
    else if (url.pathname.startsWith('/v1/connections/'))
      body = url.pathname.endsWith('/verify')
        ? {
            ok: true,
            message: 'Token accepted.',
            details: { emailScope: false, teamId: 'T0123456', chatWrite: true, imWrite: true },
          }
        : url.pathname.endsWith('/runs')
          ? { runs: [] }
          : url.pathname.endsWith('/webhook')
            ? {
                status: 'ready',
                transport: 'direct',
                url: 'https://ocmgr.example/webhooks/generic/c-generic/fixture-secret',
                hint: 'Register this endpoint with your source.',
              }
            : {
                id: url.pathname.split('/')[3],
                config: {
                  connector: url.pathname.includes('c-export') ? 'slack-export' : 'slack',
                  teamId: 'T0123456',
                },
              };
    else if (url.pathname.startsWith('/v1/gateway-servers/') && url.pathname.endsWith('/preview'))
      body = {
        references: [
          ['$.customer.name', 'name', true, true],
          ['$.customer.plan', 'custom.plan', true, false],
          ['$.customer.email', 'email', false, true],
        ].map(([path, field, allowed, available]) => ({
          path,
          memberRef: '{{datum:0b7e}}',
          memberLabel: 'Member 0b7e',
          field,
          allowed,
          available,
          reason: null,
        })),
        would_call: false,
        distinct_members: 1,
        reason: null,
      };
    else if (url.pathname.startsWith('/v1/gateway-servers/'))
      body = GATEWAYS.find((g) => g.id === url.pathname.split('/')[3]) ?? GATEWAYS[0];
    else if (url.pathname.startsWith('/v1/inbound/'))
      body = {
        ...INBOUND_FIXTURES[1],
        payloadVisible: true,
        payload: { type: 'order.paid', amount: 4900 },
        rawBody: null,
        headers: {},
      };
    else if (url.pathname.endsWith('/review')) {
      body = {
        memberId: url.pathname.split('/')[3],
        total: 1,
        items: [
          {
            id: 'rev-1',
            status: 'open',
            score: 0.87,
            candidateIdentityId: 'id-c',
            candidateLabel: 'discourse:priya_r',
            candidateSource: 'discourse',
            candidateMemberId: 'mem-9',
            mineIdentityId: 'id-a',
            createdAt: iso(6),
          },
        ],
      };
    } else if (url.pathname.startsWith('/v1/segments/')) {
      const rest = url.pathname.slice('/v1/segments/'.length);
      const [id, tail] = rest.split('/');
      const segment = SEGMENTS.find((s) => s.id === id) ?? SEGMENTS[0];
      body =
        tail === 'history'
          ? { transitions: SEGMENT_TRANSITIONS }
          : tail === 'refresh'
            ? { status: 'walked', memberCount: segment?.memberCount ?? 0 }
            : segment;
    } else if (url.pathname.startsWith('/v1/organisations/')) {
      const key = decodeURIComponent(url.pathname.slice('/v1/organisations/'.length));
      const org = ORGANISATIONS.find((o) => o.key === key || o.id === key) ?? ORGANISATIONS[0];
      body = {
        ...org,
        sourceAssertions: org?.domain
          ? [
              {
                migrationId: '11111111-1111-4111-8111-111111111111',
                sourceId: 'o_1',
                source: 'Common Room',
                extractedAt: '2026-09-11T12:00:00.000Z',
                name: org.name,
                domain: org.domain,
                matchedBy: 'exact_domain',
                reportedEmployees: 140,
                reportedContacts: 22,
              },
            ]
          : [],
        limit: 25,
        people: MEMBERS.slice(0, 4).map((m) => ({
          memberId: m.memberId,
          name: m.name,
          handle: m.handle,
          title: m.title,
          firstSeen: m.firstSeen,
          lastSeen: m.lastSeen,
          team: false,
        })),
      };
    } else if (url.pathname.endsWith('/explain')) {
      body = explainFor(url.pathname.split('/')[3] ?? 'mem-1');
    } else if (url.pathname.endsWith('/split')) {
      body = {
        identityId: 'id-b',
        label: 'github:priyar',
        fromMemberId: 'm',
        toMemberId: 'n',
        linksRemoved: 1,
        auditIds: [],
      };
    } else if (url.pathname.startsWith('/v1/links/')) {
      body = {
        linkId: url.pathname.split('/')[3],
        removed: true,
        memberId: 'm',
        members: ['m', 'n'],
        a: 'slack:priya.r',
        b: 'github:priyar',
        auditIds: [],
      };
    } else if (url.pathname.includes(':decide')) {
      body = {
        reviewItemId: 'rev-1',
        decision: 'merge',
        status: 'accepted',
        alreadyDecided: false,
        linkId: 'link-1',
        auditIds: [],
        profilesRebuilt: 1,
      };
    } else if (/^\/v1\/members\/[^/]+$/.test(url.pathname)) {
      body = memberFor(url.pathname.split('/')[3] ?? 'mem-1');
    } else {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({ error: { code: 'NOT_FOUND', message: `no fixture for ${url.pathname}` } }),
      );
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
    return;
  }

  const candidate = join(root, url.pathname);
  const file =
    existsSync(candidate) && statSync(candidate).isFile() ? candidate : join(root, 'index.html');
  res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
  createReadStream(file).pipe(res);
}).listen(port, () => {
  // Said on every start, because the one way this tool does harm is somebody
  // taking a screenshot from it and believing the product works.
  console.log(`fixture server on http://localhost:${port}`);
  console.log('FIXTURE DATA — canned answers, no database, no auth, no writes.');
  console.log('Shots taken here prove fidelity to the artboard and nothing else.');
  console.log('To verify against a seeded instance, see the header of scripts/shoot.ts.');
});
