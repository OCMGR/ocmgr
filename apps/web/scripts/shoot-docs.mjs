/**
 * Capture the production UI with synthetic API data for the user guides.
 * Run the fixture server with FIXTURE_NOW=2026-10-20T10:00:00Z first.
 * Run: pnpm --filter @ocmgr/web exec tsx scripts/shoot-docs.mjs
 * ONLY=members captures one screen. OUTPUT_DIR overrides /tmp/ocmgr-doc-screens.
 * No DOM, CSS, labels or product controls change during capture.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import { renderChart } from '../../../packages/engine/src/charts.ts';
import { DEFAULT_REPORTS } from '../../../packages/engine/src/default-reports.ts';
import { digestFixture } from '../test/digest-fixture.ts';

const base = process.env.BASE ?? 'http://127.0.0.1:4173';
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(base).hostname)) {
  throw new Error('Documentation capture requires a local fixture server.');
}
const out = resolve(process.env.OUTPUT_DIR ?? '/tmp/ocmgr-doc-screens');
const now = '2026-10-20T10:00:00.000Z';
const ago = (days) => new Date(Date.parse(now) - days * 86400000).toISOString();
const digest = digestFixture();
digest.team_excluded = 49;
digest.needs_you.open = 3;
Object.assign(
  digest.needs_you.items.find((x) => x.kind === 'review'),
  { count: 8, high_confidence: 2 },
);
const templatePair = (await (await fetch(`${base}/v1/review`)).json()).items[0];
const reviewNames = [
  'Elena Ortiz',
  'Daniel Park',
  'Samira Ali',
  'Ben Okafor',
  'Jordan Smith',
  'Alex Nygaard',
  'Morgan Reed',
  'Jules Laurent',
];
const reviewItems = reviewNames
  .map((name, i) => {
    const handle = name.toLowerCase().replace(' ', '.');
    const side = (source, side) => ({
      ...templatePair.a,
      name,
      handle,
      label: `${source}:${handle}`,
      source,
      memberId: `docs-review-${i}-${side}`,
      identityId: `docs-identity-${i}-${side}`,
      memberSize: 1,
      company: 'Northstar',
      location: 'London, GB',
      emails: side === 'a' ? [`${handle[0]}***@northstar.example`] : [],
      firstSeen: ago(100 + i),
      activity90d: side === 'a' ? 160 : 64,
    });
    return {
      ...templatePair,
      id: `docs-review-${i}`,
      rank: i + 1,
      score: [0.94, 0.87, 0.81, 0.72, 0.67, 0.63, 0.98, 0.97][i],
      a: side('slack', 'a'),
      b: side('github', 'b'),
      forcedReview: [],
      gate: [],
      guards: [],
      signals: ['handle', 'name', 'company'].map((signal) => ({
        signal,
        outcome: 'agree',
        weight: 1.5,
        anchor: signal === 'handle',
        evidence: [`${signal} agrees across both accounts`],
      })),
      evidence: ['Matching handle, display name and company'],
    };
  })
  .sort((a, b) => b.score - a.score);
function weekly(total) {
  const weights = [4, 6, 5, 7, 10, 8, 11, 6, 12, 9, 10, 12];
  const counts = weights.map((weight) => Math.floor((total * weight) / 100));
  for (
    let remainder = total - counts.reduce((a, b) => a + b, 0), i = 0;
    remainder > 0;
    remainder--, i++
  )
    counts[i % 12]++;
  return counts;
}

Object.assign(
  digest.needs_you.items.find((x) => x.kind === 'routing'),
  {
    open: false,
    connection_id: 'c1',
    can_post: true,
    can_dm: true,
    enabled_rules: 3,
    delivered: 41,
    skipped: 2,
  },
);
Object.assign(
  digest.needs_you.items.find((x) => x.kind === 'sources'),
  { total: 4 },
);
const report = DEFAULT_REPORTS.find((x) => x.key === 'active-weekly');
const reports = DEFAULT_REPORTS.slice(0, 6).map((r, i) => ({
  id: `a1000000-0000-4000-8000-00000000000${i + 1}`,
  name: r.name,
  description: r.description,
  sql: r.sql,
  params: r.params,
  chart: r.chart,
  pinned: false,
  default_key: r.key,
  created_by: 'system',
  updated_at: ago(2),
}));
const rows = [258, 274, 269, 302, 315, 309, 340, 361, 377, 389, 412, 427].map((members, i) => ({
  week: new Date(Date.parse('2026-08-03T00:00:00Z') + i * 7 * 86400000).toISOString().slice(0, 10),
  members,
}));
const chart = await renderChart({
  chart: report.chart,
  rows,
  name: report.name,
  description: report.description,
  id: reports[0].id,
  format: 'svg',
  theme: 'light',
  palette: 'categorical',
  now: new Date(now),
});
const rules = [
  {
    name: 'Questions need humans',
    source: 'discourse',
    eventTypes: ['topic'],
    filter: { not_team: true, needs_reply: { after_hours: 24 } },
    channelName: 'community-help',
    sent: 14,
  },
  {
    name: 'First contribution, first thank-you',
    source: 'github',
    eventTypes: ['pull_request'],
    filter: { not_team: true, first_time_contributor: true },
    channelName: 'community-wins',
    sent: 23,
  },
  {
    name: 'Champions deserve more than swag',
    source: null,
    eventTypes: ['segment.entered'],
    filter: { not_team: true, segment: 'seg-1' },
    channelName: 'community-team',
    sent: 4,
    segment: { id: 'seg-1', name: 'Champions' },
  },
].map((r, i) => ({
  id: `rule-${i + 1}`,
  name: r.name,
  source: r.source,
  eventTypes: r.eventTypes,
  filter: r.filter,
  ...(r.segment ? { segment: r.segment } : {}),
  enabled: true,
  state: 'live',
  createdAt: ago(30),
  updatedAt: ago(2),
  destination: {
    kind: 'channel',
    connectionId: 'c1',
    connectionName: 'Community Slack',
    channelId: `CEXAMPLE${i}`,
    channelName: r.channelName,
  },
  deliveries: { sent: r.sent, pending: 0, failed: 0, skipped: i === 0 ? 2 : 0 },
  deliveryStats: {
    windowDays: 7,
    lastDeliveredAt: ago(0.04),
    counts: { delivered: r.sent, failed: 0, skipped: i === 0 ? 2 : 0, held: 0 },
    byReason: [],
    days: [],
  },
}));
const sourceNames = {
  c1: 'Community Slack',
  c2: 'GitHub',
  'c-discourse': 'Community forum',
  'c-hubspot': 'HubSpot',
};
function sourceData(c) {
  return {
    ...c,
    name: sourceNames[c.id],
    status: 'active',
    lastEventAt: ago(0.01),
    lastSuccessAt: ago(0.01),
    ...(c.id === 'c1' ? { teamId: 'TEXAMPLE' } : {}),
    runs7d: { total: 7, failed: 0 },
    matching: { share: { c1: 0.34, c2: 0.62, 'c-discourse': 0.47, 'c-hubspot': 0.76 }[c.id] },
    identityCount: { c1: 12402, c2: 7318, 'c-discourse': 3902, 'c-hubspot': 1296 }[c.id],
    memberCount: { c1: 11204, c2: 6118, 'c-discourse': 3511, 'c-hubspot': 1190 }[c.id],
    lastRun: {
      kind: 'sync',
      status: 'completed',
      startedAt: ago(0.015),
      completedAt: ago(0.01),
      progress: { done: 40, estimated: 40 },
    },
    lastVerify: {
      ok: true,
      message: 'Connection verified.',
      checkedAt: ago(0.02),
      details:
        c.id === 'c1'
          ? {
              emailScope: true,
              chatWrite: true,
              imWrite: true,
              teamId: 'TEXAMPLE',
              scopes: [
                'users:read',
                'users:read.email',
                'channels:read',
                'channels:history',
                'chat:write',
                'im:write',
              ],
            }
          : {},
    },
  };
}
function enrichMember(m, i = 0) {
  const titles = [
    'Staff Engineer',
    'Developer Advocate',
    'Platform Engineer',
    'Community Manager',
    'Senior Engineer',
  ];
  const counts = [256, 184, 96, 78, 63, 48, 35, 22];
  return {
    ...m,
    title: m.title ?? titles[i % 5],
    team: false,
    lastSeen: i === 4 ? ago(14) : m.lastSeen,
    organisation: m.organisation ?? {
      id: `org-${i + 1}`,
      key: `domain:company-${i}.example`,
      name: m.company ?? 'Northstar',
    },
    accounts: (m.sources ?? ['slack']).map((source, n) => ({
      identityId: `docs-${i}-${n}`,
      source,
      externalId: m.handle ?? `member-${i}`,
    })),
    tags: i === 1 ? ['Reads the FAQ'] : (m.tags ?? ['Contributor']),
    segments: m.segments ?? [],
    activityCount: counts[i % counts.length],
    activity12w: weekly(counts[i % counts.length]),
  };
}
function rewrite(path, body, url) {
  if (path === '/v1/stats')
    return {
      ...body,
      review: { ...body.review, open: 8, byStatus: { ...body.review.byStatus, open: 8 } },
    };
  if (path === '/v1/review') {
    const min = Number(url.searchParams.get('min_score') ?? 0);
    const max = Number(url.searchParams.get('max_score') ?? 1);
    const items = reviewItems.filter((item) => item.score >= min && item.score <= max);
    return { items, total: items.length, statusCounts: {} };
  }

  if (path === '/auth/context')
    return {
      ...body,
      user: { id: 'user-1', email: 'ada@community.example', name: 'Ada Morgan' },
      workspaces: [{ id: 'ws-1', name: 'Common Ground', slug: 'common-ground', role: 'owner' }],
    };
  if (path === '/v1/connections')
    return { connections: body.connections.filter((c) => sourceNames[c.id]).map(sourceData) };
  if (path === '/v1/members') {
    const filter = url.searchParams.get('filter');
    const decoded = filter ? Buffer.from(filter, 'base64url').toString() : '';
    const total = url.searchParams.has('segment')
      ? 412
      : url.searchParams.has('contributed_since') || url.searchParams.has('seen_since')
        ? 1486
        : decoded.includes('contact.first_seen')
          ? 96
          : decoded.includes('not_within_last')
            ? 728
            : body.total;
    const people = [
      ...body.members,
      {
        memberId: 'mem-6',
        name: 'Sofia Chen',
        handle: 'sofia',
        company: 'Northstar',
        sources: ['github', 'slack'],
        lastSeen: ago(3),
      },
      {
        memberId: 'mem-7',
        name: 'Mateo Silva',
        handle: 'mateo',
        company: 'Northstar',
        sources: ['discourse'],
        lastSeen: ago(5),
      },
      {
        memberId: 'mem-8',
        name: 'Noor Haddad',
        handle: 'noor',
        company: 'Lattice',
        sources: ['slack', 'github'],
        lastSeen: ago(7),
      },
    ];
    return { ...body, total, members: people.map(enrichMember) };
  }
  if (path === '/v1/organisations')
    return {
      ...body,
      organisations: body.organisations.map((o, i) => ({
        ...o,
        activeMembers90d: [12, 8, 4][i],
        engagement: ['warming', 'active', 'quiet'][i],
        activeTrend12w:
          i === 0
            ? [3, 4, 4, 5, 5, 6, 7, 9, 8, 10, 11, 12]
            : i === 1
              ? [7, 6, 7, 8, 6, 7, 7, 8, 7, 8, 8, 8]
              : [5, 5, 4, 3, 4, 2, 2, 1, 1, 0, 0, 0],
      })),
    };
  if (path === '/v1/settings')
    return { ...body, teamDomains: ['community.example'], replySlaHours: 24 };
  if (path === '/v1/segments')
    return {
      ...body,
      segments: body.segments.map((s, i) => ({
        ...s,
        pinned: true,
        ...(i === 0
          ? {
              description: 'Regular contributors who help other members.',
              definition: {
                filter: {
                  all: [
                    { field: 'contact.tags', op: 'any_of', value: ['champion'] },
                    { field: 'contact.last_seen', op: 'within_last', value: { days: 90 } },
                  ],
                },
              },
            }
          : {}),
        ...(i === 1
          ? {
              name: 'Meetup speakers',
              description: 'Confirmed speakers. The pizza order is a separate list.',
            }
          : {}),
        ...(i === 2
          ? {
              name: 'FAQ appreciation society',
              memberCount: 204,
              filterCount: 204,
              definition: {
                filter: { field: 'contact.tags', op: 'any_of', value: ['Reads the FAQ'] },
              },
              description: 'Members who share helpful answers and documentation.',
            }
          : {}),
      })),
    };
  if (path === '/v1/segments/seg-1')
    return {
      ...body,
      description: 'Regular contributors who help other members.',
      pinned: true,
      definition: {
        filter: {
          all: [
            { field: 'contact.tags', op: 'any_of', value: ['champion'] },
            { field: 'contact.last_seen', op: 'within_last', value: { days: 90 } },
          ],
        },
      },
    };
  if (path === '/v1/presence' && url.searchParams.has('memberId'))
    return {
      ...body,
      days: [{ day: '2026-10-19', connectionId: 'c-discourse', memberId: 'mem-slack:priya.r' }],
    };
  if (path === '/v1/activity/summary') {
    const length = Math.ceil(Number(url.searchParams.get('days') ?? 90) / 7);
    return {
      memberId: url.searchParams.get('member_id'),
      since: ago(length * 7),
      until: now,
      sources: ['slack', 'github', 'discourse']
        .filter((source) => {
          const member = url.searchParams.get('member_id') ?? '';
          return (
            !member.startsWith('docs-review-') ||
            source === (member.endsWith('-a') ? 'slack' : 'github')
          );
        })
        .map((source) => {
          const i = ['slack', 'github', 'discourse'].indexOf(source);
          const previous = weekly([90, 48, 28][i]);
          const current = weekly([160, 64, 32][i]);
          const buckets = [...previous, ...current].slice(-length);
          return { source, total: buckets.reduce((a, b) => a + b, 0), buckets };
        }),
    };
  }
  if (path === '/v1/activity') {
    const scoped = url.searchParams.has('member_id');
    const replyOnly = url.searchParams.has('needs_reply');
    const source = url.searchParams.get('source');
    const total = scoped
      ? source
        ? { slack: 720, github: 390, discourse: 174 }[source]
        : 1284
      : replyOnly
        ? 14
        : url.searchParams.has('first_contribution')
          ? 23
          : 58504;
    let events = body.events;
    if (scoped)
      events = Array.from({ length: 12 }, (_, i) => ({
        id: `member-event-${i}`,
        memberId: 'mem-slack:priya.r',
        identityId: 'id-a',
        source: ['github', 'discourse', 'slack'][i % 3],
        type: ['pull_request', 'topic', 'message'][i % 3],
        actorName: 'Priya Raghunathan',
        occurredAt: ago(i + 1),
        title: 'Example',
        ref: ['lattice/sync-engine', 'Show and tell', '#help'][i % 3],
      }));
    return {
      ...body,
      total,
      events: events
        .filter((e) => !replyOnly || e.source !== 'github')
        .map((e, i) => ({
          ...e,
          occurredAt: scoped ? e.occurredAt : ago(Math.floor(i / 7) + 1),
          ...(e.title
            ? {
                title: [
                  'Add examples to the quickstart guide',
                  'Is there a recording? Asking for everyone.',
                  'Office hours: bring your webhook questions',
                  'Fix retry handling for the GitHub connector',
                  'What made your first contribution easier?',
                  'Swag arrived. The onboarding question remains.',
                ][i % 6],
              }
            : {}),
        })),
    };
  }
  if (path === '/v1/notes')
    return {
      ...body,
      notes: body.notes?.map((n) => ({
        ...n,
        body: 'Offered to host office hours. Confirm the date before ordering the stickers.',
      })),
    };
  return body;
}
const shots = [
  ['home', '/'],
  ['members', '/members'],
  ['member', '/members/mem-slack:priya.r'],
  ['review', '/review'],
  ['activity', '/activity?view=all'],
  ['organisations', '/organisations'],
  ['segments', '/segments'],
  ['segment', '/segments?open=seg-1'],
  ['sources', '/sources'],
  ['source-detail', '/sources/c1'],
  ['routing', '/settings?section=routing'],
  ['routing-agents', '/settings?section=routing&routing_view=agents'],
  ['reports', `/reports?open=${reports[0].id}`],
];
await mkdir(out, { recursive: true });
const browser = await chromium.launch();
const context = await browser.newContext({
  viewport: { width: 1440, height: 1000 },
  deviceScaleFactor: 2,
  colorScheme: 'light',
  locale: 'en-GB',
  timezoneId: 'UTC',
  reducedMotion: 'reduce',
});
await context.addInitScript((at) => {
  const NativeDate = Date;
  globalThis.Date = class extends NativeDate {
    constructor(...args) {
      super(...(args.length ? args : [at]));
    }
    static now() {
      return new NativeDate(at).getTime();
    }
  };
}, now);
const failures = [];
await context.route('**/*', async (route) => {
  const url = new URL(route.request().url());
  if (url.origin !== new URL(base).origin) {
    await route.abort();
    return;
  }
  if (!url.pathname.startsWith('/v1/') && !url.pathname.startsWith('/auth/')) {
    await route.continue();
    return;
  }
  const p = url.pathname;
  const reply = (body) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  if (p === '/v1/digest') return reply(digest);
  if (p === '/v1/reports') return reply({ reports });
  if (p.endsWith('/run') && p.startsWith('/v1/reports/'))
    return reply({
      report: reports[0],
      format: 'svg',
      data: chart,
      mime_type: 'image/svg+xml',
      rows,
      columns: [
        { name: 'week', type: 'date' },
        { name: 'members', type: 'integer' },
      ],
      truncated: false,
      duration_ms: 18,
      sql: report.sql,
    });
  if (p === '/v1/routing-rules')
    return reply({
      rules,
      total: rules.length,
      limit: 100,
      readiness: [
        {
          connectionId: 'c1',
          name: 'Community Slack',
          canPost: true,
          canDm: true,
          canReadMembers: true,
          checkedAt: ago(0.01),
          auth: 'manifest',
          ruleCount: 3,
        },
      ],
    });
  if (p === '/v1/routing-deliveries') return reply({ deliveries: [], total: 0, limit: 100 });
  if (p === '/v1/sink-deliveries') return reply({ deliveries: [], total: 0, limit: 100 });
  if (p === '/v1/sinks') return reply({ sinks: [], total: 0, limit: 100 });
  if (p === '/v1/connections/c1')
    return reply({
      config: { history: true, channels: ['help', 'introductions', 'show-and-tell'] },
    });
  if (p === '/v1/connections/c1/stats')
    return reply({
      accounts: 12402,
      linked: { accounts: 4217, share: 4217 / 12402 },
      review: { open: 3, workspaceOpen: 8 },
      contributions30d: 1841,
      historyEnabled: true,
      computedAt: now,
    });
  if (p === '/v1/connections/c1/runs')
    return reply({
      runs: [0, 1, 2].map((day) => ({
        id: `run-${day}`,
        kind: 'poll',
        status: 'completed',
        startedAt: ago(day + 0.015),
        finishedAt: ago(day + 0.01),
        pages: 63,
        counts: { identitiesRead: 12402, identitiesCreated: 12 - day },
      })),
      total: 3,
    });
  if (p === '/v1/custom-fields') return reply({ fields: [], total: 0, limit: 100 });
  const response = await route.fetch();
  if (!response.ok()) failures.push(`${response.status()} ${p}`);
  return reply(rewrite(p, await response.json(), url));
});
try {
  for (const [name, path] of shots) {
    if (process.env.ONLY && process.env.ONLY !== name) continue;
    const page = await context.newPage();
    page.on('pageerror', (error) => failures.push(`${name}: ${error.message}`));
    await page.goto(`${base}${path}`, { waitUntil: 'networkidle' });
    await page.evaluate(() => document.fonts.ready);
    await page.getByRole('navigation', { name: 'Sections', exact: true }).waitFor();
    await page.waitForTimeout(400);
    const text = await page.locator('body').innerText();
    if (/This screen could not be drawn|Something went wrong|no fixture for/.test(text)) {
      throw new Error(`${name}: ${text}`);
    }
    await page.screenshot({ path: `${out}/${name}.png`, animations: 'disabled' });
    await writeFile(`${out}/${name}.txt`, await page.locator('body').innerText());
    console.log(`${name}: ${path}`);
    await page.close();
  }
  await writeFile(
    `${out}/capture.json`,
    JSON.stringify(
      {
        at: now,
        viewport: { width: 1440, height: 1000 },
        scale: 2,
        mockData: true,
        shots: shots.map(([name, path]) => ({ name, path })),
        failures,
      },
      null,
      2,
    ),
  );
  if (failures.length) throw new Error(`Capture errors: ${[...new Set(failures)].join('; ')}`);
} finally {
  await browser.close();
}
