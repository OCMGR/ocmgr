// Visual fixtures only. The database suites cover permissions, matching and timing.
import { readFile } from 'node:fs/promises';
import { expect, type Page, test } from 'playwright/test';
import { type PreviewServer, preview } from 'vite';

const now = '2026-12-20T10:43:00.000Z';
const stamp = (days = 0, min = 0) =>
    new Date(Date.parse(now) - 86400000 * days - 60000 * min).toISOString(),
  id = (n: number) => `c477c54d-73f4-4601-8f67-${String(n).padStart(12, '0')}`;
const def = {
  start: 'first',
  goal: 'contribution',
  hours: 336,
  match: 'all',
  manual: false,
  audience: [],
  action: 'welcome',
  once: true,
};
const plans = [
  'Newcomers to Regulars',
  'Unanswered questions',
  'Champions helping others',
  'First-time contributor welcomes',
].map((name, i) => ({
  id: id(i + 1),
  name,
  definition: [
    {
      ...def,
      hours: 720,
      audience: [
        { type: 'segment', id: id(32), exclude: false },
        { type: 'tag', id: id(42), exclude: true },
      ],
      goal: 'segment',
      goalSegment: id(33),
      follow: 'welcome',
    },
    { ...def, start: 'question', rule: id(21), hours: 24, goal: 'team_reply' },
    {
      ...def,
      start: 'segment',
      startSegment: id(31),
      goal: 'reply',
      hours: 336,
      source: 'discourse',
      audience: [{ type: 'tag', id: id(41), exclude: false }],
    },
    { ...def, follow: 'welcome' },
  ][i],
  revision: 1,
  state: 'active',
  since: stamp([60, 150, 110, 30][i]),
}));

const [question] = plans.splice(1, 1);
if (question) plans.push(question);
const counts = {
    met: 36,
    missed: 84,
    pending: 62,
    incomplete: 4,
    excluded: 0,
    acted: 100,
    before: 29,
    afterReport: 29,
    beforeReport: 2,
    withoutReport: 5,
    sameTime: 0,
  },
  previous = { ...counts, met: 24, missed: 76, pending: 0, incomplete: 0, acted: 16, before: 7 };
const options = {
  plans,
  summary: plans.flatMap((p, i) =>
    [true, false].map((current) => ({
      ...(current ? counts : previous),
      ...[
        {},
        { met: 27, missed: 18, pending: 3, incomplete: 0 },
        { met: 42, missed: 58, pending: 5, incomplete: 1 },
        { met: 64, missed: 16, pending: 3, incomplete: 0 },
      ][i],
      plan: p.id,
      current,
    })),
  ),
  tags: [
    { id: id(41), name: 'Mentor' },
    { id: id(42), name: 'Staff' },
  ],
  segments: [
    { id: id(31), name: 'Champions' },
    { id: id(32), name: 'Newcomers' },
    { id: id(33), name: 'Regulars' },
  ],
  rules: [{ id: id(21), name: 'Questions waiting for a reply' }],
  workflows: [{ id: 'welcome', name: 'Welcome first-time contributors' }],
  starts: [
    { id: 'cr_welcome', name: 'Welcome first-time contributors', provider: 'claude_routine' },
  ],
  tests: [],
  activities: [{ id: 'message', name: 'message' }],
  sources: [
    { id: 'discourse', name: 'Discourse' },
    { id: 'slack', name: 'slack' },
  ],
};
const entries = [
  'Ada Chen',
  'Ravi Shah',
  'Leo Martins',
  'Priya Nair',
  'Jo Park',
  'Nia Brooks',
  'Ben Okafor',
].map((name, i) => {
  const d = [48, 46, 42, 38, 5, 13, 19][i] ?? 1,
    state = ['met', 'met', 'met', 'missed', 'pending', 'incomplete', 'pending'][i],
    action = [2, 5].includes(i) ? null : 'sent';
  return {
    id: id(i + 50),
    timing: ['after', 'before', 'unreported'][i] ?? 'reported',
    member: id(i + 80),
    name,
    state,
    start: stamp(d),
    deadline: stamp(d - 30),
    action,
    actionAt: action ? stamp(d - (i === 1 ? 2 : 0), -6) : null,
    observed: state === 'met' ? stamp(d - ([17, 1, 6][i] ?? 0)) : null,
    reason: state === 'incomplete' ? 'Coverage or segment history unavailable' : null,
  };
});

const runs = [
  'Welcome new members',
  'Find potential speakers',
  'Invite a new speaker',
  'Community digest',
].map((name, i) => ({
  name,
  id: id(201 + i),
  at: stamp(0, i + 1),
  type: i === 2 ? 'pending_dispatch' : 'run',
  origin: 'datum',
  executor: ['n8n', 'ChatGPT', 'Zapier', 'Claude'][i],
  subject: ['Priya Nair', 'Ada Chen', 'Leo Martins', 'Team digest'][i],
  state: ['failed', 'completed', 'no_update', 'waiting'][i],
  reason: ['connection', null, null, 'approval_required'][i],
  step: ['Welcome message', null, null, 'Review draft'][i],
  attention: i === 0 || i === 3 ? { kind: i === 0 ? 'issue' : 'request', id: id(301 + i) } : null,
  receipt: id(501 + i),
  delivery: 'received',
  received_at: stamp(0, i + 1),
  trigger: i === 0 ? 'member.joined' : 'segment.entered',
  evidence: i === 1 ? 'provider' : i === 2 ? 'delivery' : 'agent_report',
}));
const stages = [
  [
    ['Workflow started', 'running'],
    ['Contact updated', 'completed'],
    ['Welcome message', 'failed', 'connection'],
    ['Follow-up', 'skipped'],
  ],
  [
    ['Agent started', 'running'],
    ['Agent finished', 'completed'],
  ],
  [],
  [
    ['Highlights collected', 'completed'],
    ['Digest prepared', 'completed'],
    ['Waiting for approval', 'waiting', 'approval_required'],
  ],
];
const details = runs.map((r, i) => ({
  ...r,
  receipt_id: r.receipt,
  link: [
    'https://example.org/executions/1847',
    'https://chatgpt.com/c/example',
    null,
    'https://claude.ai/code/session_example',
  ][i],
  plan: stages[i]?.map(([label], j) => ({ key: `stage${j}`, label })),
  updates: stages[i]?.map(([, state, reason], j) => ({
    at: new Date(Date.parse(r.at) + 3000 * (j + 1)).toISOString(),
    source: i === 1 ? 'provider' : 'reported',
    sequence: j,
    state,
    steps: i === 1 ? [] : [{ state, reason, key: `stage${j}`, attempt: 1 }],
  })),
}));
let server: PreviewServer;
test.beforeAll(async () => {
  server = await preview({
    root: `${import.meta.dirname}/..`,
    preview: { host: '127.0.0.1', port: 0, open: false },
  });
});
test.afterAll(async () => {
  await server?.close();
});
async function open(page: Page, path: string, empty = false) {
  await page.clock.setFixedTime(new Date(now));
  const data: Record<string, unknown> = {
    '/auth/context': {
      signedIn: true,
      methods: { magicLink: true },
      workflows: true,
      twoFactorEnabled: true,
      user: { id: 'user-1', email: 'ada@community.example', name: 'Morgan' },
      workspaces: [{ id: 'ws-1', name: 'Common Ground', slug: 'common-ground', role: 'owner' }],
      activeWorkspaceId: 'ws-1',
    },
    '/v1/reports': { reports: [] },
    '/v1/connections': { connections: [] },
    '/v1/sinks': { sinks: [] },
    '/v1/destinations': { destinations: [] },
    '/v1/events/subscriptions': { subscriptions: [] },
    '/oauth/connectors': { connectors: [] },
    '/v1/stats': { members: { community: 18402, active: 2 }, review: { open: 0 } },
    '/v1/attention/summary': { issues: 1, requests: 1, mine: 0, items: [], asOf: now },
    '/v1/outcomes': options,
    '/v1/outcomes/preview': {
      candidates: 224,
      eligible: 186,
      note: 'Estimate using the last 60 days. Saving does not send messages or enroll past matches.',
      breakdown: [
        { reason: 'condition:0', count: 26 },
        { reason: 'condition:1', count: 8 },
        { reason: 'already', count: 4 },
      ],
      examples: [
        { name: 'Ada Chen', reason: 'included' },
        { name: 'Jo Green', reason: 'condition:1' },
        { name: 'Ravi Patel', reason: 'already' },
      ],
    },
    [`/v1/outcomes/${id(1)}`]: {
      revision: 1,
      revisions: [1],
      definition: plans[0]?.definition,
      counts,
      previous,
      entries,
      next: id(500),
    },
    '/v1/automations': { runs: empty ? [] : runs, nextCursor: null },
    ...Object.fromEntries(details.map((r) => [`/v1/workflow-runs/${r.id}`, r])),
  };
  await page.route('**/*', (route) => {
    const u = new URL(route.request().url());
    if (u.hostname !== '127.0.0.1') return route.abort();
    if (u.pathname === `/v1/outcomes/${id(1)}` && u.searchParams.has('cursor')) {
      return route.fulfill({
        json: {
          ...(data[u.pathname] as object),
          entries: [{ ...entries[0], id: id(501), name: '=Last, "example"' }],
          next: null,
        },
      });
    }
    if (/^\/(auth|oauth|v1)\//.test(u.pathname))
      return route.fulfill({ json: data[u.pathname] ?? {} });
    return route.continue();
  });
  await page.goto(new URL(path, server.resolvedUrls?.local[0]).href);
}
async function snap(page: Page, name: string) {
  await page.mouse.move(0, 0);
  await expect(page.locator('body')).not.toContainText('Something went wrong');
  await page.evaluate(() => document.fonts.ready);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
  ).toBeTruthy();
  await expect(page).toHaveScreenshot(`${name}.png`);
}
const phone = { width: 390, height: 844 };
test('Outcomes overview and evidence', async ({ page }) => {
  await open(page, 'outcomes');
  const link = page.getByRole('link', { name: 'Newcomers to Regulars' });
  await expect(link).toBeVisible();
  await snap(page, '01-overview');
  await link.click();
  await expect(page.getByText('Met before report', { exact: true }).last()).toBeVisible();
  await snap(page, '06-results');
  await page.getByLabel('Result', { exact: true }).selectOption('measured');
  await page.getByRole('button', { name: 'Next →' }).click();
  await expect(page.getByText('=Last, "example"')).toBeVisible();
  const pages: (string | null)[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.searchParams.get('limit') === '100' && url.searchParams.get('measured') === 'yes')
      pages.push(url.searchParams.get('cursor'));
  });
  const downloading = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export CSV' }).click();
  const file = await downloading;
  expect(pages).toEqual([null, id(500)]);
  const csv = await readFile(await file.path(), 'utf8');
  expect(csv).toContain('"Ada Chen"');
  expect(csv).toContain(`"'=Last, ""example"""`);
});
test('Choose, configure, preview and review on mobile', async ({ page }) => {
  await open(page, 'outcomes');
  await page.getByRole('button', { name: /Track an outcome/ }).click();
  const example = page.getByText('Do newcomers become regulars?');
  await expect(example).toBeVisible();
  await snap(page, '02-templates');
  // The whole panel is the target, not only its button. Hold the press: a
  // target that shrank while pressed would lose the click.
  const panel = await page.getByText('Start from scratch').boundingBox();
  if (!panel) throw new Error('The custom outcome panel is missing.');
  await page.mouse.click(panel.x + 300, panel.y + 10, { delay: 200 });
  await expect(page.getByLabel('Start event')).toHaveText(/Choose a starting event/);
  await expect(page.getByLabel('Success')).toHaveValue('');
  await snap(page, 'custom-blank');
  await page.getByText(/Choose a starting point/).click();
  await example.click();
  await expect(page.getByText(/186 people/)).toBeVisible();
  await snap(page, '03-segment-goal');
  await page.getByLabel('Start event').click();
  await snap(page, '14-start-event');
  await page.keyboard.press('Escape');
  await page.getByText('Edit audience →').click();
  await expect(page.getByText('Jo Green')).toBeVisible();
  await snap(page, '04-audience');
  await page.getByText('Apply audience').click();
  await page.setViewportSize(phone);
  await expect(page.getByText('Start tracking')).toBeInViewport();
  await snap(page, '12-mobile-builder');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByText(/Choose a starting point/).click();
  await page.getByText('Do champions help other members?').click();
  await expect(page.getByText(/186 people/)).toBeVisible();
  await snap(page, '05-activity-goal');
});
test('Automation history and mobile list', async ({ page }) => {
  await open(page, 'automations');
  await expect(page.locator('a[data-row-link]')).toHaveCount(4);
  await snap(page, 'automations');
  await page.setViewportSize(phone);
  await snap(page, 'automations-mobile');
});
for (const [i, r] of runs.entries())
  test(`Automation detail ${r.state}`, async ({ page }) => {
    await open(page, 'automations');
    await page.getByText(r.name).click();
    await expect(page.getByText('View Outbox receipt →')).toBeVisible();
    await expect(page.locator('article aside').getByText(r.subject ?? '')).toBeVisible();
    await snap(page, `run-${r.state}`);
    if (!i) {
      await page.setViewportSize(phone);
      await expect(page.getByText('Open issue →').last()).toBeInViewport();
      await snap(page, 'run-mobile');
    }
  });
test('Automation empty state', async ({ page }) => {
  await open(page, 'automations', true);
  await expect(page.getByTestId('automations-empty')).toBeVisible();
  await snap(page, 'automations-empty');
});

test.describe('Local run periods', () => {
  test.use({ timezoneId: 'America/Los_Angeles' });
  test('includes the entire spring clock-change day', async ({ page }) => {
    const request = page.waitForRequest((r) => new URL(r.url()).pathname === '/v1/automations');
    await open(page, 'automations?since=2026-03-08&until=2026-03-08');
    const params = new URL((await request).url()).searchParams;
    expect(params.get('since')).toBe('2026-03-08T08:00:00.000Z');
    expect(params.get('until')).toBe('2026-03-09T07:00:00.000Z');
  });
  test('a typed To date keeps From and loads the runs once', async ({ page }) => {
    const ranges: (string | null)[][] = [];
    page.on('request', (r) => {
      const { pathname, searchParams } = new URL(r.url());
      if (pathname === '/v1/automations')
        ranges.push([searchParams.get('since'), searchParams.get('until')]);
    });
    await open(page, 'automations?since=2026-12-01');
    await page.getByRole('button', { name: /More filters/ }).click();
    const to = page.getByLabel('To', { exact: true });
    // The first part of the date, then keys as a person types them.
    await to.click({ position: { x: 14, y: 10 } });
    await page.keyboard.type('12122026');
    await expect(to).toHaveValue('2026-12-12');
    expect(ranges).toHaveLength(1);
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/since=2026-12-01&until=2026-12-12/);
    await expect(page.getByLabel('From', { exact: true })).toHaveValue('2026-12-01');
    await expect
      .poll(() => ranges)
      .toEqual([
        ['2026-12-01T08:00:00.000Z', null],
        ['2026-12-01T08:00:00.000Z', '2026-12-13T08:00:00.000Z'],
      ]);
  });
});
