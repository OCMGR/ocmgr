/**
 * The API these tests run against.
 *
 * msw over `fetch`, so the code under test is the real client — the same
 * `openapi-fetch` instance, the same auth middleware, the same `unwrap`. A test
 * that stubbed the query hooks would prove the components render and nothing
 * about whether they can talk to ocmgr.
 *
 * `recorded` is what makes the write assertions meaningful: every request lands
 * in it, so a test can say "one decide went out, with this body" rather than
 * "the button did not throw".
 */
import { HttpResponse, http } from 'msw';
import { setupServer } from 'msw/node';
import { digestFixture } from './digest-fixture.js';
import {
  CONNECTOR_FIXTURES,
  INBOUND_FIXTURES,
  SOURCE_FIXTURES,
  setupFixture,
} from './source-fixtures.js';

export interface Recorded {
  method: string;
  path: string;
  search: URLSearchParams;
  body?: unknown;
}

export const recorded: Recorded[] = [];

/**
 * Items decided during a test.
 *
 * The open queue stops returning them, because that is what the real one does —
 * `resolve_review_item` moves the row out of `open`. Without it a refetch after
 * a decision hands the row straight back, and the optimistic-removal assertion
 * would be testing the fixture rather than the cache.
 */
export const decided = new Set<string>();

/**
 * The JSON body of a recorded request, or a failure that says which one was
 * missing. Reading `recorded[0]?.body as X` and then a field off it is an
 * optional chain the type system stops trusting halfway through; this asserts
 * the request happened, which is what the test meant anyway.
 */
export function bodyOf(entry: Recorded | undefined): Record<string, unknown> {
  if (entry === undefined) throw new Error('expected a recorded request, found none');
  if (entry.body === undefined) throw new Error(`${entry.method} ${entry.path} carried no body`);
  return entry.body as Record<string, unknown>;
}

/**
 * A timestamp `daysAgo` days before noon today.
 *
 * Activity groups by the reader's day and labels the newest group "Today",
 * so a fixed date would stop matching after that day. Noon keeps the
 * fixture inside the intended day even for runs near midnight.
 */
export const iso = (daysAgo: number) => {
  const noon = new Date();
  noon.setHours(12, 0, 0, 0);
  return new Date(noon.getTime() - daysAgo * 86_400_000).toISOString();
};

// ---------------------------------------------------------------------------
// Who is signed in
// ---------------------------------------------------------------------------

export const WORKSPACES = [
  { id: 'ws-1', name: 'Lattice Community', slug: 'lattice', role: 'owner' as const },
  { id: 'ws-2', name: 'Second Community', slug: 'second', role: 'member' as const },
];

export interface AuthState {
  workflows?: boolean;
  twoFactorRequired?: boolean;
  twoFactorEnabled?: boolean;
  signedIn: boolean;
  methods: { magicLink: boolean; github: boolean; slack: boolean };
  role: 'owner' | 'member' | 'viewer';
  activeWorkspaceId: string | null;
  workspaces: typeof WORKSPACES;
  /** The signed-in person's photo URL and where it came from. */
  image?: string | null;
  imageSource?: 'upload' | 'github' | 'slack' | 'google' | 'gravatar' | 'initials' | null;
}

/**
 * The session every test runs under, and the one thing a test changes to ask a
 * different question.
 *
 * It defaults to an owner of one workspace because that is the state the app
 * spends its life in; a test about the sign-in page or about what a member
 * cannot see sets it in `beforeEach` and `reset()` puts it back. Without a
 * default the whole suite would render the sign-in form, which is how the
 * session gate announced itself the first time.
 */
export const DEFAULT_AUTH: AuthState = {
  signedIn: true,
  methods: { magicLink: true, github: false, slack: false },
  role: 'owner',
  activeWorkspaceId: 'ws-1',
  workspaces: [WORKSPACES[0] as (typeof WORKSPACES)[number]],
};

export let auth: AuthState = { ...DEFAULT_AUTH };

export function setAuth(patch: Partial<AuthState>): void {
  auth = { ...auth, ...patch };
}

export const INVITATIONS = [
  {
    id: 'inv-1',
    email: 'newcomer@lattice.com',
    role: 'member',
    status: 'pending',
    expiresAt: iso(-2),
  },
];

export const KEYS = [
  {
    id: 'key-1',
    name: 'zapier push',
    prefix: 'ocmgr_live_9f3a0000',
    scopes: ['read', 'write'],
    createdAt: iso(20),
    createdBy: 'ada@lattice.com',
    lastUsedAt: iso(1),
    revokedAt: null as string | null,
  },
  {
    id: 'key-2',
    name: 'first',
    prefix: 'ocmgr_live_1111aaaa',
    scopes: ['admin'],
    createdAt: iso(60),
    createdBy: null as string | null,
    lastUsedAt: null as string | null,
    revokedAt: null as string | null,
  },
];

// ---------------------------------------------------------------------------
// Segments (ADR 0025)
// ---------------------------------------------------------------------------

/**
 * A slice of `SEGMENT_FIELDS`, in the shape `GET /v1/segments/fields` returns —
 * enough of the vocabulary to exercise every value control the builder has
 * (text, number, date, boolean, enum, list) plus one custom field, which is the
 * half of the list that is per workspace and cannot be a constant anywhere.
 */
export const SEGMENT_FIELDS = [
  {
    id: 'contact.search',
    group: 'contact',
    label: 'Search',
    type: 'text',
    operators: ['contains'],
    description: 'Free text across name, handle, company and email.',
    example: { field: 'contact.search', op: 'contains', value: 'ada' },
  },
  {
    id: 'contact.name',
    group: 'contact',
    label: 'Name',
    type: 'text',
    operators: [
      'is',
      'is_not',
      'contains',
      'not_contains',
      'starts_with',
      'is_empty',
      'is_not_empty',
    ],
    description: 'The golden record’s name.',
    example: { field: 'contact.name', op: 'starts_with', value: 'Ada' },
  },
  {
    id: 'contact.company',
    group: 'contact',
    label: 'Company',
    type: 'text',
    operators: [
      'is',
      'is_not',
      'contains',
      'not_contains',
      'starts_with',
      'is_empty',
      'is_not_empty',
    ],
    description: 'The company on the golden record.',
    example: { field: 'contact.company', op: 'contains', value: 'acme' },
  },
  {
    id: 'contact.is_team',
    group: 'contact',
    label: 'Is team',
    type: 'boolean',
    operators: ['is'],
    description: 'The workspace’s own staff.',
    example: { field: 'contact.is_team', op: 'is', value: false },
  },
  {
    id: 'contact.sources',
    group: 'contact',
    label: 'Sources',
    type: 'enum',
    operators: ['any_of', 'none_of'],
    values: ['self', 'github', 'slack', 'discourse', 'generic', 'csv', 'enrichment'],
    description: 'The sources the member has an account on.',
    example: { field: 'contact.sources', op: 'any_of', value: ['github'] },
  },
  {
    id: 'contact.identity_count',
    group: 'contact',
    label: 'Accounts',
    type: 'number',
    operators: ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'between'],
    description: 'How many source accounts are joined into this one person.',
    example: { field: 'contact.identity_count', op: 'gte', value: 2 },
  },
  {
    id: 'contact.last_seen',
    group: 'contact',
    label: 'Last seen',
    type: 'date',
    operators: ['before', 'after', 'within_last', 'not_within_last', 'is_empty', 'is_not_empty'],
    description: 'The latest last_seen across the member’s accounts.',
    example: { field: 'contact.last_seen', op: 'not_within_last', value: { days: 90 } },
  },
  {
    id: 'contact.tags',
    group: 'contact',
    label: 'Tags',
    type: 'list',
    operators: ['any_of', 'none_of', 'is_empty'],
    description: 'The community’s own labels.',
    example: { field: 'contact.tags', op: 'any_of', value: ['champion'] },
  },
  {
    id: 'contact.custom.<field>',
    group: 'contact',
    label: 'Custom field',
    type: 'text',
    operators: [
      'is',
      'is_not',
      'contains',
      'not_contains',
      'starts_with',
      'is_empty',
      'is_not_empty',
    ],
    description: 'A workspace custom field, named inline.',
    example: { field: 'contact.custom.Region', op: 'is', value: 'EMEA' },
  },
  {
    id: 'contact.custom.Region',
    group: 'contact',
    label: 'Region',
    type: 'text',
    operators: [
      'is',
      'is_not',
      'contains',
      'not_contains',
      'starts_with',
      'is_empty',
      'is_not_empty',
    ],
    description: 'A custom field on this workspace (key `region`, value type `text`).',
    example: { field: 'contact.custom.Region', op: 'is', value: 'EMEA' },
  },
  {
    id: 'activity.count',
    group: 'activity',
    label: 'Activity count',
    type: 'number',
    operators: ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'between'],
    description: 'How many events the member has, narrowed by a required where.',
    example: {
      field: 'activity.count',
      op: 'gte',
      value: 1,
      where: { source: 'github', types: ['pull_request'], within_last_days: 30 },
    },
  },
  {
    id: 'activity.last_at',
    group: 'activity',
    label: 'Last activity',
    type: 'date',
    operators: ['before', 'after', 'within_last', 'not_within_last', 'is_empty', 'is_not_empty'],
    description: 'When the member’s latest matching event happened.',
    example: { field: 'activity.last_at', op: 'within_last', value: { days: 7 } },
  },
  {
    id: 'organisation.name',
    group: 'organisation',
    label: 'Organization name',
    type: 'text',
    operators: [
      'is',
      'is_not',
      'contains',
      'not_contains',
      'starts_with',
      'is_empty',
      'is_not_empty',
    ],
    description: 'The member belongs to an organization with this name.',
    example: { field: 'organisation.name', op: 'is', value: 'Acme' },
  },
  {
    id: 'organisation.key',
    group: 'organisation',
    label: 'Organization',
    type: 'list',
    operators: ['any_of', 'none_of'],
    description: 'One organization, by its key (`domain:acme.io`, `github:acme`) or its id.',
    example: { field: 'organisation.key', op: 'any_of', value: ['github:acme'] },
  },
  {
    id: 'organisation.employees',
    group: 'organisation',
    label: 'Employees',
    type: 'number',
    operators: ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'between', 'is_empty', 'is_not_empty'],
    description: 'A headcount, which nothing in ocmgr fills in.',
    example: { field: 'organisation.employees', op: 'is_empty' },
  },
];

const FIELD_IDS = new Set(SEGMENT_FIELDS.map((f) => f.id));

/**
 * Two segments and a third that predates the filter language.
 *
 * The legacy one is the point of the third: `{query, source, company, tags}` is
 * still on disk in every workspace imported from Common Room, and the screen
 * has to open it, say what it selects, and convert it without changing that.
 */
/** The tags the Tags screen lists; `reset()` restores the three. */
const TAG_FIXTURE = (): import('../src/api/tags.js').TagRow[] => [
  {
    id: 'tag-1',
    name: 'champion',
    description: 'Answers other people’s questions without being asked',
    entityTypes: ['contact'],
    memberCount: 42,
    activity_count: 0,
    organisationCount: 12,
    createdAt: '2026-06-01T09:00:00.000Z',
  },
  {
    id: 'tag-2',
    name: 'speaker',
    entityTypes: ['contact'],
    memberCount: 7,
    activity_count: 0,
    organisationCount: 0,
    createdAt: '2026-07-14T09:00:00.000Z',
  },
  {
    id: 'tag-3',
    name: 'team',
    description: 'Our own staff',
    entityTypes: ['contact'],
    memberCount: 5,
    activity_count: 0,
    organisationCount: 1,
    createdAt: '2026-05-02T09:00:00.000Z',
  },
  {
    id: 'tag-archived',
    name: 'early adopter',
    entityTypes: ['contact'],
    memberCount: 0,
    activity_count: 0,
    organisationCount: 0,
    createdAt: '2026-01-01T09:00:00.000Z',
    deletedAt: '2026-09-12T09:00:00.000Z',
  },
];
export const TAGS: ReturnType<typeof TAG_FIXTURE> = TAG_FIXTURE();

export const SEGMENTS = [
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
        ],
      },
    },
    // A status vocabulary (ADR 0036, decision 6): one of each kind of tone.
    statuses: [
      { key: 'contacted', label: 'Contacted', tone: 'accent' },
      { key: 'blocked', label: 'Blocked', tone: 'danger' },
    ],
    explicitCount: 3,
    memberCount: 412,
    filterCount: 409,
    evaluatedAt: iso(0),
    enteredLast7d: 12,
    leftLast7d: 4,
    createdAt: iso(120),
  },
  {
    id: 'seg-2',
    name: 'Meetup speakers',
    entityType: 'contact',
    definition: {},
    explicitCount: 8,
    memberCount: 8,
    filterCount: 0,
    evaluatedAt: null as string | null,
    enteredLast7d: 0,
    leftLast7d: 0,
    createdAt: iso(200),
  },
  {
    id: 'seg-3',
    name: 'Imported: active GitHub',
    entityType: 'contact',
    definition: {
      source: 'github',
      company: 'Lattice',
      seen_since: '2026-01-01T00:00:00.000Z',
      tags: ['champion'],
      query: 'ada',
    },
    explicitCount: 0,
    memberCount: 27,
    filterCount: 27,
    evaluatedAt: iso(1),
    enteredLast7d: 1,
    leftLast7d: 0,
    createdAt: iso(300),
  },
];

export const SEGMENT_TRANSITIONS = [
  {
    memberId: 'mem-1',
    name: 'Priya Raghunathan',
    kind: 'filter',
    direction: 'entered',
    at: iso(1),
    reason: { by: 'profile.recomputed', definition_version: 3 },
  },
  {
    memberId: 'mem-2',
    name: 'Tomasz Wiśniewski',
    kind: 'explicit',
    direction: 'left',
    at: iso(3),
    reason: null,
  },
];

/**
 * Every condition in a filter, so the preview handler can refuse an unknown
 * field at the path it is at — which is the one thing the screen renders from a
 * 400 and so the one thing worth simulating faithfully.
 */
function badPath(node: unknown, path: string): string | null {
  if (typeof node !== 'object' || node === null) return `${path}: not a filter`;
  const group = node as Record<string, unknown>;
  for (const key of ['all', 'any'] as const) {
    const children = group[key];
    if (Array.isArray(children)) {
      for (const [index, child] of children.entries()) {
        const found = badPath(child, `${path === '' ? key : `${path}.${key}`}[${index}]`);
        if (found !== null) return found;
      }
      return null;
    }
  }
  if (group.not !== undefined) return badPath(group.not, `${path === '' ? 'not' : `${path}.not`}`);
  const field = group.field;
  if (typeof field !== 'string') return `${path}: a condition needs a field`;
  if (field.startsWith('contact.custom.')) return null;
  return FIELD_IDS.has(field) ? null : `${path}.field: unknown field "${field}"`;
}

export function reset(): void {
  recorded.length = 0;
  SETTINGS.billingWorkspace = null;
  SETTINGS.workspaceLimit = null;
  NOTES.length = 0;
  MERGE.assertedApart = false;
  MERGE.erased = false;
  MERGE.accountsAfter = 2;
  TAGS.splice(0, TAGS.length, ...TAG_FIXTURE());
  decided.clear();
  auth = { ...DEFAULT_AUTH };
  STATS.billing = { ...DEFAULT_BILLING };
  billingUrls = { ...DEFAULT_BILLING_URLS };
}

const record = async (request: Request): Promise<void> => {
  const url = new URL(request.url);
  const entry: Recorded = { method: request.method, path: url.pathname, search: url.searchParams };
  if (request.method !== 'GET' && request.method !== 'DELETE') {
    entry.body = await request.clone().json();
  }
  recorded.push(entry);
};

const signal = (name: string, weight: number, over: Record<string, unknown> = {}) => ({
  signal: name,
  outcome: 'agree',
  weight,
  anchor: false,
  evidence: [`${name} evidence`],
  ...over,
});

const card = (label: string, over: Record<string, unknown> = {}) => ({
  identityId: `id-${label}`,
  memberId: `mem-${label}`,
  label,
  source: label.split(':')[0],
  memberSize: 1,
  emails: [],
  activity90d: 0,
  ...over,
});

export const ITEMS = [
  {
    id: 'rev-1',
    rank: 1,
    status: 'open',
    score: 0.87,
    priority: 0.87,
    tier: 'probabilistic',
    anchors: ['handle'],
    forcedReview: ['cluster_size 7 > 5'],
    guards: [],
    gate: [
      'cluster_size: linking these would make a member of 7 identities, over the cap of 5; a big merge is the expensive mistake, so it waits',
    ],
    evidence: ['handle equal after normalisation'],
    signals: [
      signal('handle', 2.4, { variant: 'equal', anchor: true }),
      signal('name', 1.6, { variant: 'equal' }),
    ],
    a: card('slack:priya.r', {
      name: 'Priya Raghunathan',
      handle: 'priya.r',
      memberSize: 6,
      emails: ['priya.raghunathan@lattice.com'],
    }),
    b: card('github:priyar', {
      name: 'Priya Raghunathan',
      handle: 'priyar',
      emails: ['p.raghunathan@lattice.com'],
    }),
    actions: { merge: 'Writes one link.', notSame: 'Asserts them apart.', skip: 'Defers it.' },
  },
  {
    id: 'rev-2',
    rank: 2,
    status: 'open',
    score: 0.94,
    priority: 0.94,
    tier: 'probabilistic',
    anchors: [],
    forcedReview: [],
    guards: [],
    gate: [],
    evidence: [],
    signals: [signal('avatar', 2.2, { variant: 'hamming<=4', anchor: true })],
    /*
     * The pair with pictures uses `hasAvatar` to request stored thumbnails,
     * not the source's `avatarUrl`. The other pairs have no pictures and
     * exercise the fallback.
     */
    a: card('discourse:tomwis', {
      name: 'Tomasz Wiśniewski',
      handle: 'tomwis',
      hasAvatar: true,
      avatarUrl: 'https://forum.example.com/user_avatar/tomwis.png',
    }),
    b: card('github:tomwis', {
      name: 'Tomasz Wiśniewski',
      handle: 'tomwis',
      hasAvatar: true,
      avatarUrl: 'https://avatars.example.com/u/42.png',
    }),
    actions: { merge: 'Writes one link.', notSame: 'Asserts them apart.', skip: 'Defers it.' },
  },
  {
    id: 'rev-3',
    rank: 3,
    status: 'open',
    score: 0.81,
    priority: 0.81,
    tier: 'probabilistic',
    anchors: [],
    forcedReview: [],
    guards: [],
    gate: [],
    evidence: [],
    signals: [signal('name', 1.7, { variant: 'equal' })],
    a: card('slack:mei', { name: 'Mei Tanaka', handle: 'mei' }),
    b: card('csv:mei@stripe.com', { name: 'Mei Tanaka' }),
    actions: { merge: 'Writes one link.', notSame: 'Asserts them apart.', skip: 'Defers it.' },
  },
];

/** `j***@domain`, the way `packages/engine/src/review-export.ts` writes it. */
export const mask = (address: string): string => {
  const at = address.lastIndexOf('@');
  return at <= 0 ? address : `${address[0]}***${address.slice(at)}`;
};

export function maskItem<T>(value: T): T {
  if (typeof value === 'string')
    return value.replace(/[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,}/gu, mask) as T;
  if (Array.isArray(value)) return value.map(maskItem) as T;
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, maskItem(item)]),
    ) as T;
  return value;
}

export const STATS = {
  connections: 2,
  organisations: 12,
  identities: { total: 40, bySource: { slack: 20, github: 20 }, provenance: 0, accounts: 40 },
  observations: 100,
  activityEvents: 200,
  /*
   * `active` counts everybody; `community` leaves the workspace's own staff
   * out, and it is the one the sidebar and the Members header both show. They
   * differ here on purpose — a fixture where they were equal would let the two
   * be swapped without a test noticing.
   */
  members: {
    active: 18_415,
    tombstone: 3,
    multiIdentity: 7,
    community: 18_402,
    // People by source, as the `source` filter counts them — enrichment is a
    // provenance kind the Source picker does not offer.
    bySource: { slack: 8_004, github: 9_120, enrichment: 300 },
  },
  links: { open: 9, byMethod: { probabilistic: 9 } },
  review: { open: 143, byStatus: { open: 143 } },
  /*
   * Billing (ADR 0018). `off` is the default because it is what every
   * self-hosted install runs and what every other test should be looking at: on
   * `off` the Settings section and the shell banner render nothing at all.
   * `setBilling` is how the one suite that cares asks a different question.
   */
  billing: {
    mode: 'off',
    tier: 'none',
    billingWorkspace: null as { id: string; name: string } | null,
    status: 'none',
    endsAt: null as string | null,
    state: 'open',
    writes: true,
  },
};

export type BillingState = (typeof STATS)['billing'];

const DEFAULT_BILLING_URLS = {
  checkout: 'https://polar.sh/checkout/abc123',
  portal: 'https://polar.sh/portal/abc123',
};

export let billingUrls = { ...DEFAULT_BILLING_URLS };

export function setBillingUrls(patch: Partial<typeof DEFAULT_BILLING_URLS>): void {
  billingUrls = { ...billingUrls, ...patch };
}

const DEFAULT_BILLING: BillingState = { ...STATS.billing };

export function setBilling(patch: Partial<BillingState>): void {
  STATS.billing = { ...STATS.billing, ...patch };
}

export const LINKS = [
  {
    linkId: 'link-1',
    memberId: 'mem-1',
    aIdentityId: 'id-a',
    bIdentityId: 'id-b',
    aLabel: 'slack:priya.r',
    bLabel: 'github:priyar',
    confidence: 0.71,
    method: 'probabilistic',
    pinned: false,
    createdBy: { type: 'system' },
    createdAt: iso(3),
    evidence: ['handle equal after normalisation'],
  },
  {
    linkId: 'link-2',
    memberId: 'mem-2',
    aIdentityId: 'id-c',
    bIdentityId: 'id-d',
    aLabel: 'slack:lars',
    bLabel: 'slack:lars.n',
    confidence: 0.64,
    method: 'probabilistic',
    pinned: false,
    createdBy: { type: 'system' },
    createdAt: iso(5),
    evidence: ['display name equal'],
  },
];

export const MEMBER = {
  memberId: 'mem-1',
  name: 'Priya Raghunathan',
  handle: 'priya.r',
  title: 'Staff Engineer',
  sources: ['slack', 'github'],
  identityCount: 2,
  linkCount: 1,
  activityCount: 128,
  emails: ['priya.raghunathan@lattice.com', 'p.raghunathan@lattice.com'],
  tags: ['champion'],
  /*
   * Materialised membership gives the member view an id, name, membership
   * kind and entry time. `memberSegments` also accepts bare string IDs for
   * responses without those details.
   */
  segments: [
    { id: 'seg-1', name: 'Champions', kind: 'filter', enteredAt: iso(9), status: 'contacted' },
    { id: 'seg-2', name: 'Meetup speakers', kind: 'explicit', enteredAt: iso(40) },
  ],
  team: false,
  organisations: [
    { id: 'org-1', key: 'domain:lattice.com', name: 'Lattice', kind: 'email_domain', members: 14 },
  ],
  profile: { name: 'Priya Raghunathan', company: 'Lattice', title: 'Staff Engineer' },
  /** The workspace's own fields (ADR 0036, decision 10), read-only until edited. */
  customFields: [{ key: 'plan', name: 'Plan', valueType: 'string', value: 'Enterprise' }],
  /** The sentences the engine generates from the golden record's `why`. */
  provenance: [
    { field: 'name', value: ['Priya Raghunathan'], sentence: 'Slack, agrees with GitHub' },
    { field: 'title', value: ['Staff Engineer'], sentence: 'GitHub bio, newer than Slack' },
    { field: 'company', value: ['Lattice'], sentence: 'Email domain', derived: true },
    {
      field: 'email',
      value: ['priya.raghunathan@lattice.com'],
      sentence: 'Slack, verified',
    },
  ],
  accounts: [
    { identityId: 'id-a', source: 'slack', externalId: 'priya.r' },
    { identityId: 'id-b', source: 'github', externalId: 'priyar' },
  ],
  organisation: { id: 'org-1', key: 'domain:lattice.com', name: 'Lattice' },
  activity12w: [0, 2, 4, 1, 0, 6, 9, 3, 0, 12, 7, 4],
  activityCount12w: 48,
  pendingReview: 1,
  identities: [
    {
      identityId: 'id-a',
      source: 'slack',
      externalId: 'priya.r',
      connectionId: 'c1',
      label: 'slack:priya.r',
    },
    {
      identityId: 'id-b',
      source: 'github',
      externalId: 'priyar',
      connectionId: 'c2',
      label: 'github:priyar',
    },
  ],
};

const EXPLAIN = {
  memberId: 'mem-1',
  identities: MEMBER.identities,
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
      evidence: ['handle equal after normalisation'],
      signals: [],
      gate: [],
      guards: [],
    },
  ],
  openReviewItems: [],
};

/**
 * The matcher's open proposal for `mem-1`: what the "+1 to review" chip counts
 * and what the pending row on the member page shows.
 */
export const MEMBER_REVIEW = {
  memberId: 'mem-1',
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
      createdAt: iso(2),
    },
  ],
};

export const ORGANISATIONS = [
  {
    id: 'org-1',
    key: 'domain:lattice.com',
    kind: 'email_domain' as const,
    name: 'Lattice',
    domain: 'lattice.com',
    members: 14,
    growth12w: 5,
    growthPercent: 56,
    sources: { slack: 11, github: 6, discourse: 3 },
    activity90d: 1204,
    firstSeen: iso(400),
    lastSeen: iso(0),
    tags: ['Customer'],
  },
  {
    /*
     * No `employees`, on purpose: this fixture has no enrichment headcount,
     * and inventing one would let a screen print an unsupported figure.
     */
    id: 'org-2',
    key: 'github:hivemq',
    kind: 'github_org' as const,
    name: 'hivemq',
    githubLogin: 'hivemq',
    members: 9,
    growth12w: 3,
    sources: { slack: 7, discourse: 9 },
    activity90d: 880,
    firstSeen: iso(300),
    lastSeen: iso(1),
    tags: [],
  },
];

export const SETTINGS = {
  teamDomains: ['lattice.dev'],
  replySlaHours: 4,
  teamTag: 'team',
  billingWorkspace: null as { id: string; name: string } | null,
  workspaceLimit: null as { used: number; max: number } | null,
};

export const ACTIVITY = [
  {
    id: 'act-1',
    memberId: 'mem-1',
    identityId: 'id-b',
    actor: 'github:priyar',
    source: 'github',
    type: 'pull_request',
    occurredAt: iso(0),
    ref: 'lattice/sync-engine',
    url: 'https://github.com/lattice/sync-engine/pull/412',
    title: 'feat: retry backoff for webhook deliveries (#412)',
    threadRef: 'github:lattice/sync-engine#412',
    actorName: 'Priya Raghunathan',
    actorTitle: 'Staff Engineer',
    actorOrganisation: 'Lattice',
    actorTags: ['champion'],
    team: false,
    pendingReview: 0,
    needsReply: false,
  },
  {
    id: 'act-2',
    memberId: 'mem-3',
    identityId: 'id-e',
    actor: 'slack:mei',
    source: 'slack',
    type: 'message',
    occurredAt: iso(1),
    ref: '#help',
    threadRef: 'slack:C1:1725',
    actorName: 'Mei Tanaka',
    actorOrganisation: 'Stripe',
    actorTags: [],
    team: false,
    pendingReview: 0,
    needsReply: true,
  },
  {
    id: 'act-3',
    memberId: 'mem-9',
    identityId: 'id-c',
    actor: 'github:tomwis',
    source: 'github',
    type: 'star',
    occurredAt: iso(1),
    ref: 'lattice/sync-engine',
    team: false,
    pendingReview: 1,
    needsReply: false,
  },
  {
    // The routing states need a row of their own: `act-2` is waiting on a reply
    // and `act-3` has a review open, and both of those win over routing in the
    // status column — deliberately, since who somebody *is* comes before where
    // a copy of the event went.
    id: 'act-4',
    memberId: 'mem-1',
    identityId: 'id-b',
    actor: 'github:priyar',
    source: 'github',
    type: 'issue_opened',
    occurredAt: iso(1),
    ref: 'lattice/sync-engine',
    title: 'Docs: the retry table is wrong',
    actorName: 'Priya Raghunathan',
    actorTags: [],
    team: false,
    pendingReview: 0,
    needsReply: false,
  },
];

/**
 * Two sinks: one live and verified, one that has never verified and whose last
 * delivery the far side refused. Those are the two states the Sinks section has
 * to render differently, and the second is the one that carries a reason.
 */
export const SINKS = [
  {
    id: 'sink-1',
    name: 'Champions → HubSpot',
    kind: 'crm',
    subject: 'member',
    mapping: 'hubspot',
    mappingVersion: 1,
    connectionId: 'conn-hubspot',
    topics: [
      'member.created',
      'member.updated',
      'member.merged',
      'member.split',
      'member.redacted',
    ],
    filter: { segmentId: 'seg-1' },
    fields: [],
    enabled: true,
    verifiedAt: iso(3),
    status: 'active',
    backfill: { startedAt: iso(3), completedAt: iso(3) },
    createdAt: iso(4),
    updatedAt: iso(3),
  },
  {
    id: 'sink-2',
    name: 'Everybody → Snowflake',
    kind: 'warehouse',
    subject: 'member',
    mapping: 'snowflake',
    mappingVersion: 1,
    connectionId: 'conn-snowflake',
    topics: ['member.created', 'member.updated'],
    filter: {},
    fields: [],
    enabled: false,
    verifiedAt: null,
    status: 'failing',
    backfill: {},
    createdAt: iso(2),
    updatedAt: iso(1),
    lastError: 'table OCMGR.MEMBERS does not exist',
  },
  // The other subject. Same mapping family, same connection, different thing
  // written: the row has to be able to say which without reading its name.
  {
    id: 'sink-3',
    name: 'Accounts → HubSpot',
    kind: 'crm',
    subject: 'organisation',
    mapping: 'hubspot-companies',
    mappingVersion: 1,
    connectionId: 'conn-hubspot',
    topics: ['organisation.created', 'organisation.updated', 'organisation.dissolved'],
    filter: {},
    fields: [],
    enabled: true,
    verifiedAt: iso(3),
    status: 'active',
    backfill: {},
    createdAt: iso(2),
    updatedAt: iso(1),
  },
];

const SINK_DELIVERY = {
  id: 'sd-1',
  sinkId: 'sink-1',
  eventId: 'ev-1',
  subjectKind: 'member',
  memberId: 'mem-slack:priya.r',
  action: 'upsert',
  status: 'sent',
  farId: '4207',
  attempts: 1,
  sentAt: iso(0),
  createdAt: iso(0),
  updatedAt: iso(0),
};

const SINK_SKIPPED = {
  id: 'sd-2',
  sinkId: 'sink-2',
  eventId: 'ev-2',
  subjectKind: 'member',
  memberId: 'mem-slack:priya.r',
  action: 'upsert',
  status: 'skipped',
  attempts: 1,
  lastError: 'property ocmgr_member_id does not exist',
  createdAt: iso(1),
  updatedAt: iso(1),
};

/** An organisation delivery: the company's name where a member's id would be. */
const SINK_ORGANISATION_DELIVERY = {
  id: 'sd-3',
  sinkId: 'sink-3',
  eventId: 'ev-3',
  subjectKind: 'organisation',
  organisationId: '018f0000-0000-7000-8000-0000000000a1',
  organisationName: 'Acme',
  action: 'upsert',
  status: 'sent',
  farId: '9001',
  attempts: 1,
  sentAt: iso(0),
  createdAt: iso(0),
  updatedAt: iso(0),
};

export const ROUTING_RULES = [
  {
    id: 'rule-1',
    name: 'New issues → #support',
    source: 'github',
    eventTypes: ['issue_opened'],
    filter: { not_team: true, first_time_contributor: false },
    destination: {
      connectionId: 'c1',
      connectionName: 'Slack',
      channelId: 'C0SUPPORT',
      channelName: 'support',
    },
    enabled: true,
    createdAt: iso(3),
    updatedAt: iso(3),
    deliveries: { sent: 12, pending: 0, failed: 0, skipped: 0 },
  },
  {
    id: 'rule-2',
    name: 'Everything → #firehose',
    source: 'slack',
    eventTypes: [],
    filter: { not_team: true, first_time_contributor: false },
    destination: { connectionId: 'c1', channelId: 'C0FIRE', channelName: 'firehose' },
    enabled: false,
    createdAt: iso(2),
    updatedAt: iso(1),
    deliveries: { sent: 0, pending: 0, failed: 0, skipped: 4 },
    lastFailure: {
      at: iso(1),
      reason: 'missing_scope: Slack chat.postMessage failed: missing_scope (needs chat:write)',
    },
  },
];

export const DELIVERIES = [
  {
    id: 'del-1',
    ruleId: 'rule-1',
    ruleName: 'New issues → #support',
    activityId: 'act-1',
    status: 'sent',
    attempts: 1,
    channelId: 'C0SUPPORT',
    channelName: 'support',
    slackTs: '1710000000.000100',
    postedAt: iso(0),
    createdAt: iso(0),
    updatedAt: iso(0),
  },
  {
    id: 'del-2',
    ruleId: 'rule-2',
    ruleName: 'Everything → #firehose',
    activityId: 'act-4',
    status: 'skipped',
    attempts: 1,
    channelId: 'C0FIRE',
    channelName: 'firehose',
    error: 'missing_scope: Slack chat.postMessage failed: missing_scope',
    createdAt: iso(1),
    updatedAt: iso(1),
  },
];

/** Notes the list route answers with; a test pushes into it and `reset()` empties it. */
export const NOTES: {
  id: string;
  targetType: string;
  targetId: string;
  body: string | null;
  createdAt: string;
  redactedAt: string | null;
  createdBy: { type: string; id: string | null };
}[] = [];

/** Somebody "Merge with…" can pick; the members list answers with them for "grace". */
export const OTHER_MEMBER = {
  memberId: 'mem-2',
  name: 'Grace Hopper',
  handle: 'grace',
  sources: ['github'],
  lastSeen: iso(2),
  activityCount: 3,
  tags: [],
  segments: [],
  team: false,
};

/**
 * `POST /v1/members/:id/merge` refuses a pair somebody asserted apart until the
 * caller overrules it; a test sets this to make that pair the refused one.
 */
export const MERGE = {
  assertedApart: false,
  /** `merge_members` with `dry_run`: an erased side. */
  erased: false,
  /** Accounts the two hold together, as a dry run reports them. */
  accountsAfter: 2,
};

export const handlers = [
  http.get('/v1/attention/summary', () =>
    HttpResponse.json({
      issues: 0,
      requests: 0,
      mine: 0,
      items: [],
      asOf: new Date().toISOString(),
    }),
  ),
  http.get('/v1/presence/summary', () =>
    HttpResponse.json(
      { error: { code: 'DATABASE', message: 'Summary unavailable' } },
      { status: 503 },
    ),
  ),
  http.get('/v1/presence', () =>
    HttpResponse.json({ from: '2026-09-01', to: '2026-09-12', sources: [], days: [] }),
  ),
  http.get('/v1/notes', async ({ request }) => {
    await record(request);
    return HttpResponse.json({ notes: NOTES });
  }),
  http.post('/v1/notes', async ({ request }) => {
    await record(request);
    const body = (recorded.at(-1)?.body ?? {}) as Record<string, string>;
    return HttpResponse.json({
      id: `note-${NOTES.length + 1}`,
      targetType: body.targetType,
      targetId: body.targetId,
      body: body.body,
      createdAt: iso(0),
      redactedAt: null,
      createdBy: { type: 'user', id: 'ada@lattice.com' },
    });
  }),
  http.post('/v1/tags/:id/members', async ({ request, params }) => {
    await record(request);
    const body = (recorded.at(-1)?.body ?? {}) as { member_ids?: string[]; remove?: boolean };
    const ids = body.member_ids ?? [];
    return HttpResponse.json({
      tagId: 'tag-bulk',
      name: String(params.id),
      action: body.remove === true ? 'removed' : 'added',
      memberIds: ids,
      changed: ids.length,
      unchanged: 0,
      auditIds: ids.map((_, n) => `audit-${n}`),
    });
  }),
  http.post('/v1/organisations/:id/tags', async ({ request, params }) => {
    await record(request);
    const body = (recorded.at(-1)?.body ?? {}) as { tag?: string };
    return HttpResponse.json(
      { organisationId: String(params.id), tagId: 'tag-x', name: body.tag, created: true },
      { status: 201 },
    );
  }),
  http.post('/v1/organisations/:id/tags/remove', async ({ request, params }) => {
    await record(request);
    const body = (recorded.at(-1)?.body ?? {}) as { tag?: string };
    return HttpResponse.json({
      organisationId: String(params.id),
      tagId: 'tag-x',
      name: body.tag,
      created: false,
      removed: true,
    });
  }),
  /*
   * The first request the app makes, and the one that decides whether it draws
   * anything at all. `signedIn: false` renders the sign-in page; a session with
   * no active workspace renders the "you are in no workspace" screen.
   */
  http.get('/auth/context', async ({ request }) => {
    await record(request);
    if (!auth.signedIn) return HttpResponse.json({ signedIn: false, methods: auth.methods });
    return HttpResponse.json({
      signedIn: true,
      methods: auth.methods,
      ...(auth.workflows ? { workflows: true } : {}),
      user: {
        id: 'user-1',
        email: 'ada@lattice.com',
        name: 'Ada Lovelace',
        image: auth.image ?? null,
        imageSource: auth.imageSource ?? null,
      },
      workspaces: auth.workspaces.map((w) =>
        w.id === auth.activeWorkspaceId ? { ...w, role: auth.role } : w,
      ),
      activeWorkspaceId: auth.activeWorkspaceId,
      twoFactorRequired: auth.twoFactorRequired ?? false,
      twoFactorEnabled: auth.twoFactorEnabled ?? false,
    });
  }),
  http.get('/auth/sso/lookup', async ({ request }) => {
    await record(request);
    return HttpResponse.json({ sso: false });
  }),
  http.get('/v1/sso/domains', async ({ request }) => {
    await record(request);
    return HttpResponse.json({ domains: [] });
  }),
  http.get('/v1/sso/scim', async ({ request }) => {
    await record(request);
    return HttpResponse.json({
      state: 'disconnected',
      connectionId: null,
      baseUrl: 'https://ocmgr.test/auth/scim/v2',
      credentials: [],
      activeUsers: 0,
      groups: 0,
      lastRequestAt: null,
      events: [],
    });
  }),
  http.get('/v1/idp/clients', async ({ request }) => {
    await record(request);
    return HttpResponse.json({ clients: [] });
  }),
  http.get('/v1/idp/trust', async ({ request }) => {
    await record(request);
    return HttpResponse.json({ issuers: [] });
  }),
  http.get('/v1/agent-connections', async ({ request }) => {
    await record(request);
    return HttpResponse.json({ connections: [] });
  }),
  http.get('/v1/sso/provider', async ({ request }) => {
    await record(request);
    return HttpResponse.json({ provider: null });
  }),
  http.post('/auth/sign-in/magic-link', async ({ request }) => {
    await record(request);
    return HttpResponse.json({ status: true });
  }),
  http.post('/auth/sign-in/social', async ({ request }) => {
    await record(request);
    return HttpResponse.json({ url: 'https://github.com/login/oauth/authorize?client_id=x' });
  }),
  http.post('/auth/sign-out', async ({ request }) => {
    await record(request);
    auth = { ...auth, signedIn: false };
    return HttpResponse.json({ success: true });
  }),
  http.post('/auth/organization/set-active', async ({ request }) => {
    await record(request);
    const body = (await request.clone().json()) as { organizationId: string };
    const chosen = auth.workspaces.find((w) => w.id === body.organizationId);
    auth = {
      ...auth,
      activeWorkspaceId: body.organizationId,
      role: chosen?.role ?? auth.role,
    };
    return HttpResponse.json({ id: body.organizationId });
  }),
  http.get('/auth/two-factor/status', () =>
    HttpResponse.json({
      enabled: false,
      totpEnabled: false,
      passkeys: 0,
      passkeysAllowed: true,
      backupCodesRemaining: 0,
    }),
  ),
  http.get('/auth/passkey/list-user-passkeys', () => HttpResponse.json([])),
  http.get('/v1/workspace-users', () =>
    HttpResponse.json({ callerId: 'user-1', users: [], invitations: [] }),
  ),
  http.get('/auth/organization/list-members', async ({ request }) => {
    await record(request);
    return HttpResponse.json({
      members: [
        {
          id: 'm-1',
          userId: 'user-1',
          role: 'owner',
          createdAt: iso(90),
          user: { id: 'user-1', email: 'ada@lattice.com', name: 'Ada Lovelace' },
        },
        {
          id: 'm-2',
          userId: 'user-2',
          role: 'member',
          createdAt: iso(30),
          user: { id: 'user-2', email: 'grace@lattice.com', name: 'Grace Hopper' },
        },
      ],
    });
  }),
  http.get('/auth/organization/list-invitations', async ({ request }) => {
    await record(request);
    return HttpResponse.json(INVITATIONS);
  }),
  http.post('/auth/organization/invite-member', async ({ request }) => {
    await record(request);
    const body = (await request.clone().json()) as { email: string; role: string };
    return HttpResponse.json({
      id: 'inv-new',
      email: body.email,
      role: body.role,
      status: 'pending',
      expiresAt: iso(-7),
    });
  }),
  http.post('/auth/organization/cancel-invitation', async ({ request }) => {
    await record(request);
    return HttpResponse.json({ success: true });
  }),
  http.post('/auth/organization/remove-member', async ({ request }) => {
    await record(request);
    return HttpResponse.json({ success: true });
  }),
  /*
   * The two halves of an invitation link. Better Auth answers both only to the
   * session whose address was invited, so `inv-theirs` is the forwarded-link
   * case and `inv-gone` the expired or already-accepted one — the two things
   * the screen has to be able to say honestly rather than as "something failed".
   */
  http.get('/auth/organization/get-invitation', async ({ request }) => {
    await record(request);
    const id = new URL(request.url).searchParams.get('id');
    if (id === 'inv-theirs') {
      return HttpResponse.json(
        { message: 'You are not the recipient of the invitation', code: 'NOT_RECIPIENT' },
        { status: 403 },
      );
    }
    if (id !== 'inv-1') {
      return HttpResponse.json({ message: 'Invitation not found!' }, { status: 400 });
    }
    return HttpResponse.json({
      id,
      email: 'ada@lattice.com',
      role: 'member',
      status: 'pending',
      expiresAt: iso(-2),
      organizationId: 'ws-1',
      organizationName: 'Lattice Community',
      organizationSlug: 'lattice',
      inviterEmail: 'grace@lattice.com',
    });
  }),
  http.post('/auth/organization/accept-invitation', async ({ request }) => {
    await record(request);
    auth = { ...auth, activeWorkspaceId: 'ws-1', role: 'member' };
    return HttpResponse.json({ member: { id: 'm-3' } });
  }),
  http.get('/auth/oauth/connectors', async ({ request }) => {
    await record(request);
    return HttpResponse.json({
      mcpUrl: 'https://ocmgr.test/mcp/ws-1',
      oauth: true,
      connectors: [
        {
          clientId: 'https://claude.ai/mcp-client.json',
          name: 'Claude',
          uri: 'https://claude.ai',
          kind: 'cimd',
          userId: 'u-1',
          email: 'ada@lattice.com',
          scopes: ['read', 'write'],
          authorisedAt: iso(2),
          grantId: 'workspace-grant',
          lastRenewedAt: iso(0),
          workspace: true,
          gateways: [],
          mine: true,
        },
        {
          clientId: 'Zx8q2',
          name: 'Some Agent',
          uri: null,
          kind: 'registered',
          userId: 'u-2',
          email: 'grace@lattice.com',
          scopes: ['read'],
          authorisedAt: iso(9),
          grantId: 'gateway-grant',
          lastRenewedAt: null,
          workspace: false,
          gateways: ['notion'],
          mine: false,
        },
      ],
    });
  }),
  http.post('/auth/oauth/connectors/revoke', async ({ request }) => {
    await record(request);
    return HttpResponse.json({ revoked: 2 });
  }),
  http.get('/v1/api-keys', async ({ request }) => {
    await record(request);
    if (auth.role !== 'owner') {
      return HttpResponse.json(
        { error: { code: 'FORBIDDEN', message: 'you are a member of this workspace' } },
        { status: 403 },
      );
    }
    return HttpResponse.json({ keys: KEYS });
  }),
  http.post('/v1/api-keys', async ({ request }) => {
    await record(request);
    const body = (await request.clone().json()) as { name: string; scopes: string[] };
    return HttpResponse.json(
      {
        id: 'key-new',
        name: body.name,
        scopes: body.scopes,
        prefix: 'ocmgr_live_beefbeef',
        token: 'ocmgr_live_beefbeef_thisisthesecretpart',
        createdAt: iso(0),
        createdBy: 'ada@lattice.com',
      },
      { status: 201 },
    );
  }),
  http.delete('/v1/api-keys/:id', async ({ request, params }) => {
    await record(request);
    return HttpResponse.json({ id: String(params.id), revoked: true });
  }),
  http.post('/v1/workspaces', async ({ request }) => {
    await record(request);
    const body = (await request.clone().json()) as { name: string };
    const workspace = {
      id: 'ws-new',
      name: body.name,
      slug: 'new-workspace',
      role: 'owner' as const,
    };
    auth.workspaces = [...auth.workspaces, workspace];
    return HttpResponse.json(
      { ...workspace, billingWorkspaceId: auth.activeWorkspaceId },
      { status: 201 },
    );
  }),
  http.get('/v1/usage', async ({ request }) => {
    await record(request);
    return HttpResponse.json({
      billing: STATS.billing.mode,
      family: null,
      days: [],
      months: [
        {
          month: '2026-09',
          totals: { events_in: 0, events_out: 0, events_in_backfill: 0, events_out_backfill: 0 },
          estimated_billable_events: null,
        },
      ],
      refreshed_at: null,
    });
  }),
  http.get('/v1/stats', async ({ request }) => {
    await record(request);
    return HttpResponse.json(STATS);
  }),
  /*
   * The two redirects. They return a Polar URL, which is the one string this
   * app turns into a *navigation*; `billingUrls` is how a test hands back a
   * hostile one.
   */
  http.post('/v1/billing/checkout', async ({ request }) => {
    await record(request);
    return HttpResponse.json({ url: billingUrls.checkout });
  }),
  http.post('/v1/billing/portal', async ({ request }) => {
    await record(request);
    return HttpResponse.json({ url: billingUrls.portal });
  }),
  http.get('/v1/setup', () => HttpResponse.json({ connections: [] })),
  http.get('/v1/connectors', async ({ request }) => {
    await record(request);
    return HttpResponse.json({ connectors: CONNECTOR_FIXTURES });
  }),
  http.get('/v1/connectors/:kind', async ({ request, params }) => {
    await record(request);
    return HttpResponse.json(setupFixture(String(params.kind)));
  }),
  http.get('/v1/digest', async ({ request }) => {
    await record(request);
    const url = new URL(request.url);
    const digest = digestFixture();
    const period = url.searchParams.get('period');
    if (period === '28d' || period === 'quarter') digest.period.kind = period;
    if (url.searchParams.get('sections') === 'needs_you') delete digest.kpis;
    return HttpResponse.json(digest);
  }),
  http.get('/v1/connections', async ({ request }) => {
    await record(request);
    return HttpResponse.json({ connections: SOURCE_FIXTURES });
  }),
  http.post('/v1/connections', async ({ request }) => {
    await record(request);
    const body = (await request.json()) as {
      kind: string;
      name: string;
      config: Record<string, unknown>;
      credentials: Record<string, string>;
    };
    return HttpResponse.json(
      {
        id: 'created-source',
        kind: body.kind,
        source: body.kind,
        name: body.name,
        config: body.config,
        credentials: Object.keys(body.credentials ?? {}),
        workspaceId: 'w1',
      },
      { status: 201 },
    );
  }),
  http.post('/v1/connections/:id/connect', async ({ request }) => {
    await record(request);
    return HttpResponse.json({
      human_url: 'http://ocmgr.test/connect/slack/start?connection=created-source',
      what_to_say: 'Approve the requested scopes in Slack.',
    });
  }),
  // Old-server responses exercise the detail screen's documented last-run fallback.
  http.get('/v1/connections/:id/runs', () =>
    HttpResponse.json(
      { error: { code: 'NOT_IMPLEMENTED', message: 'Unavailable' } },
      { status: 501 },
    ),
  ),
  http.get('/v1/connections/:id/stats', ({ params }) =>
    HttpResponse.json({
      connectionId: params.id,
      since: '2026-09-17T09:00:00Z',
      computedAt: new Date().toISOString(),
      accounts: 0,
      linked: { accounts: 0, share: null },
      review: { open: 0, created: 0, workspaceOpen: 0 },
      contributions30d: 0,
      historyEnabled: null,
    }),
  ),
  http.get('/v1/connections/:id', async ({ request, params }) => {
    await record(request);
    return HttpResponse.json({
      id: params.id,
      kind: 'slack',
      name: 'Slack',
      config: {},
      status: 'active',
      credentials: ['accessToken'],
      auth: { kind: 'oauth2', scope: 'users:read', expiresAt: null, status: 'active' },
      inbound: { last24h: 0, failed: 0, lastReceivedAt: null, lastProcessedAt: null },
    });
  }),
  http.patch('/v1/connections/:id', async ({ request, params }) => {
    await record(request);
    return HttpResponse.json({
      id: params.id,
      ...((await request.json()) as Record<string, unknown>),
    });
  }),
  http.post('/v1/connections/:id/verify', async ({ request }) => {
    await record(request);
    return HttpResponse.json({
      ok: true,
      message: '142 users on the first page',
      details: { adminKey: true, canReadEmails: true },
    });
  }),
  http.post('/v1/connections/:id/webhook', async ({ request }) => {
    // Settings reads rotation state with a dry run, which writes nothing.
    const { dryRun } = (await request.clone().json()) as { dryRun?: boolean };
    if (dryRun)
      return HttpResponse.json({
        status: 'preview',
        transport: 'direct',
        url: 'https://ocmgr.example/webhooks/generic/c-generic/fixture-secret',
        hint: 'No remote or database writes performed.',
      });
    await record(request);
    return HttpResponse.json({
      status: 'ready',
      transport: 'direct',
      url: 'https://ocmgr.example/webhooks/generic/c-generic/fixture-secret',
      hint: 'Register this endpoint with your source.',
    });
  }),
  http.get('/v1/inbound', async ({ request }) => {
    await record(request);
    const status = new URL(request.url).searchParams.get('status');
    return HttpResponse.json({
      events: INBOUND_FIXTURES.filter((e) => !status || e.status === status),
    });
  }),
  http.get('/v1/inbound/:id', async ({ request, params }) => {
    await record(request);
    return HttpResponse.json({
      ...INBOUND_FIXTURES.find((e) => e.id === params.id),
      redacted: false,
      payloadVisible: true,
      payload: { event: 'order.paid', amount: 4900 },
      contentType: 'application/json',
    });
  }),
  http.post('/v1/inbound/:id/replay', async ({ request }) => {
    await record(request);
    return HttpResponse.json({ inbound_event_id: 'inbound-replay', duplicate: false });
  }),
  /*
   * The queue, masked exactly as the real one is unless `unmask=emails` was
   * asked for — so a test can tell "the SPA asked" from "the SPA got lucky".
   */
  http.get('/v1/review', async ({ request }) => {
    await record(request);
    const query = new URL(request.url).searchParams;
    const min = Number(query.get('min_score') ?? '0');
    const max = Number(query.get('max_score') ?? '2');
    const unmasked = query.get('unmask') === 'emails';
    const items = ITEMS.filter((i) => i.score >= min && i.score < max && !decided.has(i.id)).map(
      (i) => (unmasked ? i : maskItem(i)),
    );
    return HttpResponse.json({
      items,
      total: min > 0 ? items.length : 143 - decided.size,
      statusCounts: {},
    });
  }),
  /*
   * `POST /v1/review/{id}:decide`. The colon-verb is not a shape
   * `path-to-regexp` can parse — `:id:decide` reads as two parameters — so the
   * handler matches the collection and takes the id off the URL, which is what
   * the route itself does.
   */
  http.post('/v1/review/*', async ({ request }) => {
    const dryRun = ((await request.clone().json()) as { dry_run?: boolean }).dry_run;
    await record(request);
    const id = new URL(request.url).pathname.split('/').pop()?.replace(':decide', '') ?? '';
    if (!dryRun) decided.add(id);
    return HttpResponse.json({
      reviewItemId: id,
      decision: 'merge',
      status: 'accepted',
      alreadyDecided: false,
      linkId: 'link-new',
      memberId: 'mem-1',
      auditIds: ['audit-1'],
      profilesRebuilt: 1,
    });
  }),
  http.delete('/v1/links/:id', async ({ request, params }) => {
    await record(request);
    return HttpResponse.json({
      linkId: String(params.id),
      removed: true,
      memberId: 'mem-1',
      members: ['mem-1', 'mem-9'],
      a: 'slack:priya.r',
      b: 'github:priyar',
      auditIds: ['audit-2'],
    });
  }),
  http.post('/v1/members/:id/split', async ({ request }) => {
    await record(request);
    return HttpResponse.json({
      identityId: 'id-b',
      label: 'github:priyar',
      fromMemberId: 'mem-1',
      toMemberId: 'mem-9',
      linksRemoved: 1,
      auditIds: ['audit-3'],
    });
  }),
  http.get('/v1/links', async ({ request }) => {
    await record(request);
    return HttpResponse.json({ links: LINKS, total: LINKS.length });
  }),
  http.get('/v1/audit', async ({ request }) => {
    await record(request);
    return HttpResponse.json({
      events: [
        {
          id: 'a1',
          action: 'link.added',
          actor: { type: 'system' },
          subjects: { linkId: 'link-1', survivor: 'mem-1' },
          createdAt: iso(0),
        },
      ],
      total: 1,
    });
  }),
  http.get('/v1/members/:id/explain', async ({ request }) => {
    await record(request);
    return HttpResponse.json(EXPLAIN);
  }),
  http.post('/v1/members/:id/merge', async ({ request, params }) => {
    await record(request);
    const body = (recorded.at(-1)?.body ?? {}) as {
      other_member_id: string;
      reason: string;
      override_assertion?: boolean;
      dry_run?: boolean;
    };
    const notSame =
      'a person said on 7 Nov 2026 that these two are not the same person, with the reason “Two different Adas”';
    if (body.dry_run === true) {
      const refusal = MERGE.erased
        ? {
            reason: 'erased',
            message: 'member mem-2 was erased on 2026-11-01T00:00:00.000Z; erasure is permanent',
            hint: 'The same source external ID remains a tombstone.',
          }
        : MERGE.assertedApart && body.override_assertion !== true
          ? {
              reason: 'not_same',
              message: notSame,
              hint: 'If that was wrong, pass override_assertion: true (--override-assertion).',
            }
          : undefined;
      return HttpResponse.json({
        memberId: String(params.id),
        merged: [String(params.id), body.other_member_id],
        method: 'manual',
        pinned: true,
        alreadyMerged: false,
        assertionsRevoked: 0,
        auditIds: [],
        profilesRebuilt: refusal === undefined ? 1 : 0,
        dryRun: true,
        preview: {
          wouldMerge: refusal === undefined,
          ...(refusal === undefined ? {} : { refusal }),
          notSame: MERGE.assertedApart
            ? [
                {
                  groupId: '00000000-0000-4000-8000-0000000000aa',
                  byType: 'user',
                  at: '2026-11-07T10:00:00.000Z',
                  reason: 'Two different Adas',
                },
              ]
            : [],
          accounts: {
            before: [1, MERGE.accountsAfter - 1],
            after: MERGE.accountsAfter,
            matcherCap: 8,
          },
        },
      });
    }
    if (MERGE.assertedApart && body.override_assertion !== true) {
      return HttpResponse.json(
        {
          error: {
            code: 'CONFLICT',
            message: notSame,
            hint: 'If that was wrong, pass override_assertion: true with your reason.',
          },
        },
        { status: 409 },
      );
    }
    return HttpResponse.json({
      memberId: String(params.id),
      merged: [String(params.id), body.other_member_id],
      linkId: '00000000-0000-4000-8000-00000000000a',
      method: 'manual',
      pinned: true,
      alreadyMerged: false,
      assertionsRevoked: body.override_assertion === true ? 1 : 0,
      auditIds: [],
      profilesRebuilt: 1,
    });
  }),
  http.get('/v1/members/:id', async ({ request }) => {
    await record(request);
    const fields = new URL(request.url).searchParams.get('fields')?.split(',') ?? [];
    return HttpResponse.json(
      fields.includes('emails')
        ? MEMBER
        : JSON.parse(
            JSON.stringify(MEMBER, (_key, value) =>
              typeof value === 'string'
                ? value.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, mask)
                : value,
            ),
          ),
    );
  }),
  http.get('/v1/members', async ({ request }) => {
    await record(request);
    const url = new URL(request.url);
    const include = (url.searchParams.get('include') ?? '').split(',');
    // A second person for "Merge with…" to find (ADR 0036, decision 8).
    if ((url.searchParams.get('query') ?? '').toLowerCase().startsWith('grace')) {
      return HttpResponse.json({
        members: [OTHER_MEMBER],
        total: 1,
        limit: 25,
        sort: url.searchParams.get('sort') ?? 'last_seen',
      });
    }
    return HttpResponse.json({
      members: [
        {
          ...MEMBER,
          activityCount: MEMBER.activityCount12w,
          customFields: undefined,
          ...(include.includes('status') && url.searchParams.has('segment')
            ? { segmentStatus: 'contacted' }
            : {}),
          ...(include.includes('custom') ? { customFields: { plan: 'Enterprise' } } : {}),
        },
      ],
      total: 1,
      limit: 25,
      sort: url.searchParams.get('sort') ?? 'last_seen',
    });
  }),
  http.get('/v1/members/:id/review', async ({ request }) => {
    await record(request);
    return HttpResponse.json(MEMBER_REVIEW);
  }),
  http.get('/v1/organisations/:id', async ({ request }) => {
    await record(request);
    return HttpResponse.json({
      ...ORGANISATIONS[0],
      people: [
        {
          memberId: 'mem-1',
          name: 'Priya Raghunathan',
          title: 'Staff Engineer',
          lastSeen: iso(0),
          team: false,
        },
      ],
      limit: 25,
    });
  }),
  http.get('/v1/organisations', async ({ request }) => {
    await record(request);
    return HttpResponse.json({
      organisations: ORGANISATIONS,
      total: ORGANISATIONS.length,
      limit: 25,
      sort: new URL(request.url).searchParams.get('sort') ?? 'members',
      newThisMonth: 1,
    });
  }),
  http.get('/v1/connections/:id/discover', async ({ request, params }) => {
    await record(request);
    // Like the API: a cookie request that reaches Slack needs the
    // explicit intent header, so the picker is only green if it sends one.
    if (request.headers.get('x-ocmgr-evaluation-intent') !== 'evaluate')
      return HttpResponse.json(
        {
          error: {
            code: 'FORBIDDEN',
            message: 'a browser provider evaluation requires explicit intent',
          },
        },
        { status: 403 },
      );
    return HttpResponse.json({
      connectionId: String(params.id),
      kind: 'slack',
      connector: 'slack',
      targets: [
        { kind: 'channel', id: 'C0SUPPORT', name: 'support', selectable: true },
        {
          kind: 'channel',
          id: 'C0WINS',
          name: 'wins',
          selectable: true,
          note: 'the bot is not in this channel yet',
        },
        { kind: 'channel', id: 'C0OLD', name: 'old', selectable: false, note: 'archived' },
        { kind: 'user', id: 'U0TEAM', name: 'Grace Hopper', selectable: true },
      ],
      details: { team: { id: 'T1', name: 'Lattice', domain: 'lattice' } },
    });
  }),
  // Sinks (ADR 0031). `/v1/sink-deliveries` answers differently for a member
  // than for a sink: asked about a person it also carries `records`, which is
  // where a copy of them went, and that is what the member page's chips read.
  http.get('/v1/sinks', async ({ request }) => {
    await record(request);
    return HttpResponse.json({ sinks: SINKS });
  }),
  http.post('/v1/sinks', async ({ request }) => {
    await record(request);
    const body = (await request.clone().json()) as { name: string };
    return HttpResponse.json(
      { ...SINKS[0], id: 'sink-new', name: body.name, enabled: false },
      {
        status: 201,
      },
    );
  }),
  http.patch('/v1/sinks/:id', async ({ request, params }) => {
    await record(request);
    return HttpResponse.json({ ...SINKS[0], id: String(params.id) });
  }),
  http.post('/v1/sinks/:id/delete', async ({ request, params }) => {
    await record(request);
    return HttpResponse.json({ id: String(params.id), deleted: true });
  }),
  http.post('/v1/sinks/:id/verify', async ({ request }) => {
    await record(request);
    return HttpResponse.json({
      ok: true,
      message: 'ocmgr_member_id is there.',
      details: { mapping: 'hubspot', piece: 'hubspot', keyProperty: 'ocmgr_member_id' },
    });
  }),
  http.post('/v1/sinks/:id/backfill', async ({ request, params }) => {
    await record(request);
    const input = (await request.clone().json()) as { preview?: boolean };
    if (input.preview)
      return HttpResponse.json({
        id: String(params.id),
        queued: false,
        preview: { users: 12, events: 24, groups: 0 },
      });
    return HttpResponse.json({ id: String(params.id), startedAt: iso(0), queued: true });
  }),
  http.post('/v1/sinks/:id/test', async ({ request, params }) => {
    await record(request);
    return HttpResponse.json({
      sinkId: String(params.id),
      memberId: 'mem-slack:priya.r',
      deliveryId: 'sd-test',
      status: 'sent',
      farId: '4207',
      properties: { ocmgr_member_id: 'mem-slack:priya.r', firstname: 'Priya' },
    });
  }),
  http.get('/v1/sink-deliveries', async ({ request }) => {
    await record(request);
    const query = new URL(request.url).searchParams;
    if (query.get('member_id') !== null) {
      return HttpResponse.json({
        deliveries: [SINK_DELIVERY],
        total: 1,
        records: [{ sinkId: 'sink-1', sink: 'Champions → HubSpot', farId: '4207', sentAt: iso(0) }],
      });
    }
    const rows =
      query.get('sink_id') === 'sink-2'
        ? [SINK_SKIPPED]
        : query.get('sink_id') === 'sink-3'
          ? [SINK_ORGANISATION_DELIVERY]
          : [SINK_DELIVERY];
    const status = query.get('status');
    const matching = status === null ? rows : rows.filter((r) => r.status === status);
    return HttpResponse.json({ deliveries: matching, total: matching.length });
  }),
  // Routing. One rule that works, one that cannot post — the two states the
  // Settings screen has to render differently, and the two the Activity feed's
  // chips read from `deliveries`.
  http.get('/v1/routing-rules', async ({ request }) => {
    await record(request);
    return HttpResponse.json({ rules: ROUTING_RULES, total: ROUTING_RULES.length, limit: 100 });
  }),
  http.post('/v1/routing-rules', async ({ request }) => {
    await record(request);
    const body = (await request.clone().json()) as { name: string };
    return HttpResponse.json(
      { ...ROUTING_RULES[0], id: 'rule-new', name: body.name },
      {
        status: 201,
      },
    );
  }),
  http.patch('/v1/routing-rules/:id', async ({ request, params }) => {
    await record(request);
    return HttpResponse.json({ ...ROUTING_RULES[0], id: String(params.id) });
  }),
  http.post('/v1/routing-rules/:id/delete', async ({ request, params }) => {
    await record(request);
    return HttpResponse.json({
      id: String(params.id),
      name: 'New issues',
      deletedAt: iso(0),
      deliveries: 3,
    });
  }),
  http.post('/v1/routing-rules/:id/test', async ({ request, params }) => {
    await record(request);
    return HttpResponse.json({ ruleId: String(params.id), channelId: 'C0SUPPORT', sent: true });
  }),
  http.get('/v1/routing-deliveries', async ({ request }) => {
    await record(request);
    return HttpResponse.json({
      deliveries: DELIVERIES,
      total: DELIVERIES.length,
      limit: 200,
    });
  }),
  http.get('/v1/enrichment/usage', async ({ request }) => {
    await record(request);
    return HttpResponse.json({
      month: '2026-09',
      providers: [
        { provider: 'pdl', connectionId: null, hasKey: false, calls: 0, cap: 0, remaining: 0 },
        { provider: 'apollo', connectionId: null, hasKey: false, calls: 0, cap: 0, remaining: 0 },
        { provider: 'mcp', connectionId: null, hasKey: false, calls: 0, cap: 0, remaining: 0 },
      ],
    });
  }),
  http.get('/v1/settings', async ({ request }) => {
    await record(request);
    return HttpResponse.json(SETTINGS);
  }),
  http.patch('/v1/settings', async ({ request }) => {
    await record(request);
    return HttpResponse.json(SETTINGS);
  }),
  http.get('/v1/tags', async ({ request }) => {
    await record(request);
    const query = new URL(request.url).searchParams.get('query')?.toLowerCase() ?? '';
    const includeArchived = new URL(request.url).searchParams.get('include_archived') === 'true';
    const tags = TAGS.filter(
      (t) => (includeArchived || !t.deletedAt) && t.name.toLowerCase().includes(query),
    );
    return HttpResponse.json({ tags, total: tags.length, limit: 200 });
  }),
  http.post('/v1/tags', async ({ request }) => {
    await record(request);
    const body = (await request.clone().json()) as { name: string; description?: string };
    const existing = TAGS.find((t) => t.name.toLowerCase() === body.name.toLowerCase());
    if (existing !== undefined) return HttpResponse.json(existing, { status: 201 });
    const created = {
      id: `tag-${TAGS.length + 1}`,
      name: body.name,
      ...(body.description !== undefined ? { description: body.description } : {}),
      entityTypes: ['contact'],
      memberCount: 0,
      activity_count: 0,
      organisationCount: 0,
      createdAt: '2026-09-16T12:00:00.000Z',
    };
    TAGS.push(created);
    return HttpResponse.json(created, { status: 201 });
  }),
  http.patch('/v1/tags/:id', async ({ request, params }) => {
    await record(request);
    const body = (recorded.at(-1)?.body ?? {}) as { name?: string; description?: string };
    const tag = TAGS.find((t) => t.id === String(params.id) || t.name === String(params.id));
    if (tag === undefined)
      return HttpResponse.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
    if (tag.name === 'team')
      return HttpResponse.json(
        { error: { code: 'CONFLICT', message: '"team" is reserved' } },
        { status: 409 },
      );
    if (body.name !== undefined) tag.name = body.name;
    if (body.description !== undefined)
      (tag as { description?: string }).description = body.description;
    return HttpResponse.json(tag);
  }),
  http.get('/v1/custom-fields', async ({ request }) => {
    await record(request);
    // The server's own rule: a subject asks for that subject and `both`.
    const subject = new URL(request.url).searchParams.get('subject');
    const fields = [
      {
        id: 'cf-1',
        key: 'plan',
        name: 'Plan',
        valueType: 'string',
        entityType: 'contact',
        subject: 'member',
      },
      {
        id: 'cf-2',
        key: 'arr',
        name: 'ARR',
        valueType: 'string',
        entityType: 'contact',
        subject: 'organisation',
      },
    ];
    return HttpResponse.json({
      fields: fields.filter(
        (f) => subject === null || f.subject === subject || f.subject === 'both',
      ),
    });
  }),
  http.post('/v1/members/:id/custom-fields', async ({ request, params }) => {
    await record(request);
    const body = (recorded.at(-1)?.body ?? {}) as { field: string; value: string | null };
    return HttpResponse.json({
      memberId: String(params.id),
      field: body.field,
      value: body.value,
    });
  }),
  http.post('/v1/segments/:segment/members/status', async ({ request, params }) => {
    await record(request);
    const body = (recorded.at(-1)?.body ?? {}) as { memberIds: string[]; status: string | null };
    return HttpResponse.json({
      segmentId: String(params.segment),
      memberIds: body.memberIds,
      status: body.status,
      changed: body.memberIds.length,
    });
  }),
  http.post('/v1/segments/:segment/members/:memberId/status', async ({ request, params }) => {
    await record(request);
    const body = (recorded.at(-1)?.body ?? {}) as { status: string | null };
    return HttpResponse.json({
      segmentId: String(params.segment),
      memberId: String(params.memberId),
      status: body.status,
    });
  }),
  http.post('/v1/tags/:id/delete', async ({ request, params }) => {
    await record(request);
    const tag = TAGS.find((t) => t.id === String(params.id));
    if (tag === undefined)
      return HttpResponse.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
    const members = tag.memberCount;
    tag.deletedAt = '2026-09-16T12:00:00.000Z';
    tag.memberCount = 0;
    tag.organisationCount = 0;
    return HttpResponse.json({
      id: tag.id,
      name: tag.name,
      deletedAt: '2026-09-16T12:00:00.000Z',
      members,
      organisations: 0,
    });
  }),
  http.post('/v1/members/:id/tags', async ({ request, params }) => {
    await record(request);
    return HttpResponse.json(
      { memberId: String(params.id), tagId: 'tag-1', name: 'champion', created: true },
      { status: 201 },
    );
  }),
  http.post('/v1/members/:id/tags/remove', async ({ request, params }) => {
    await record(request);
    return HttpResponse.json({
      memberId: String(params.id),
      tagId: 'tag-1',
      name: 'champion',
      removed: true,
    });
  }),
  // ------------------------------------------------------------- segments --
  // `fields` before `:id`: msw matches in the order handlers are registered,
  // and `/v1/segments/fields` is a perfectly good `:id` to a path matcher.
  http.get('/v1/segments/fields', async ({ request }) => {
    await record(request);
    return HttpResponse.json({ fields: SEGMENT_FIELDS });
  }),
  http.post('/v1/segments/preview', async ({ request }) => {
    await record(request);
    const body = (await request.clone().json()) as { filter?: unknown };
    const problem = body.filter === undefined ? null : badPath(body.filter, '');
    if (problem !== null) {
      return HttpResponse.json({ error: { code: 'USAGE', message: problem } }, { status: 400 });
    }
    return HttpResponse.json({
      count: 142,
      sample: [{ ...MEMBER, activityCount: MEMBER.activityCount12w }],
    });
  }),
  http.get('/v1/segments', async ({ request }) => {
    await record(request);
    /*
     * Everything but `filterCount`, exactly as `/openapi.json` describes it:
     * the membership is materialised, so the list route carries it and the
     * table is one request. `filterCount` is the one number that needs the
     * segment's own definition beside the count, and it stays on the status
     * route. `evaluatedAt` is *omitted* rather than null for a segment nothing
     * has walked, because that is what the schema says the absence means.
     */
    return HttpResponse.json({
      segments: SEGMENTS.map(({ filterCount, evaluatedAt, ...rest }) => ({
        ...rest,
        ...(evaluatedAt === null ? {} : { evaluatedAt }),
      })),
      total: SEGMENTS.length,
      limit: 100,
    });
  }),
  http.post('/v1/segments', async ({ request }) => {
    await record(request);
    const body = (await request.clone().json()) as { name?: string };
    return HttpResponse.json(
      { ...SEGMENTS[0], id: 'seg-new', name: body.name ?? 'New segment' },
      { status: 201 },
    );
  }),
  http.get('/v1/segments/:id/history', async ({ request }) => {
    await record(request);
    return HttpResponse.json({ transitions: SEGMENT_TRANSITIONS });
  }),
  http.post('/v1/segments/:id/refresh', async ({ request, params }) => {
    await record(request);
    return HttpResponse.json({ status: 'walked', memberCount: 142, segmentId: String(params.id) });
  }),
  http.post('/v1/segments/:id/members/remove', async ({ request, params }) => {
    await record(request);
    return HttpResponse.json({ segmentId: String(params.id), name: 'Champions', removed: 1 });
  }),
  http.post('/v1/segments/:id/members', async ({ request, params }) => {
    await record(request);
    return HttpResponse.json(
      {
        segmentId: String(params.id),
        name: 'Champions',
        added: 1,
        alreadyPresent: 0,
        memberIds: ['mem-1'],
      },
      { status: 201 },
    );
  }),
  http.get('/v1/segments/:id', async ({ request, params }) => {
    await record(request);
    const segment = SEGMENTS.find((s) => s.id === String(params.id)) ?? SEGMENTS[0];
    // `evaluatedAt` is optional and the engine omits it. The fixture must do
    // the same so a null-only check cannot pass.
    const { evaluatedAt, ...rest } = segment as (typeof SEGMENTS)[number];
    return HttpResponse.json({
      ...rest,
      ...(evaluatedAt === null ? {} : { evaluatedAt }),
    });
  }),
  http.patch('/v1/segments/:id', async ({ request, params }) => {
    await record(request);
    const body = (await request.clone().json()) as { name?: string };
    const segment = SEGMENTS.find((s) => s.id === String(params.id)) ?? SEGMENTS[0];
    return HttpResponse.json({
      ...segment,
      ...(body.name === undefined ? {} : { name: body.name }),
    });
  }),
  /*
   * The shell reads both routes on its own. Empty handlers keep unmatched
   * request warnings reserved for requests a test actually needs to inspect.
   */
  http.get('/v1/events/outbox', ({ request }) => {
    recorded.push({
      method: 'GET',
      path: '/v1/events/outbox',
      search: new URL(request.url).searchParams,
    });
    return HttpResponse.json({ deliveries: [] });
  }),
  http.get('/v1/destinations', async ({ request }) => {
    await record(request);
    return HttpResponse.json({ configured: false, destinations: [] });
  }),
  // The member page's send dialog asks for these too; most installs have none.
  http.get('/v1/events/subscriptions', async ({ request }) => {
    await record(request);
    return HttpResponse.json({ subscriptions: [], failedDeliveries: [] });
  }),
  http.get('/v1/events/topics', async ({ request }) => {
    await record(request);
    return HttpResponse.json({ topics: [] });
  }),
  http.get('/v1/activity/summary', async ({ request }) => {
    await record(request);
    const query = new URL(request.url).searchParams;
    return HttpResponse.json({
      memberId: query.get('member_id'),
      since: '2026-07-01T00:00:00Z',
      until: new Date().toISOString(),
      sources: [],
    });
  }),
  http.get('/v1/activity', async ({ request }) => {
    await record(request);
    return HttpResponse.json({ events: ACTIVITY, limit: 25, total: 58_504, last28Days: 1841 });
  }),
  /*
   * The map's coastlines. They are a fetched asset rather than part of the
   * bundle, which makes them a request like any other — served
   * from `/src/lib/world.json` under vite and `/assets/world-<hash>.json` from
   * `dist`, hence the pattern. Two rings: enough to draw an outline, small
   * enough to read.
   */
  http.get(/world[^/]*\.json$/, () => HttpResponse.json(WORLD_RINGS)),
];

export const WORLD_RINGS = [
  [
    [-10, 50],
    [2, 50],
    [2, 60],
    [-10, 60],
  ],
  [
    [100, -10],
    [140, -10],
    [140, -40],
  ],
];

export const server = setupServer(
  http.get('/v1/ops', () =>
    HttpResponse.json({
      events: {
        pending: 0,
        unpublished: 0,
        oldestWaitingSeconds: null,
        oldestPendingSeconds: null,
        delivery: null,
      },
    }),
  ),
  http.get('/v1/events/attempts', () => HttpResponse.json({ attempts: [] })),
  http.get('/v1/events', () => HttpResponse.json({ events: [], eventsDeliverySince: null })),
  http.get('/v1/destinations/types', () => HttpResponse.json({ types: [], webhooksOnly: true })),
  http.get('/v1/reports', () => HttpResponse.json({ reports: [] })),
  ...handlers,
);
