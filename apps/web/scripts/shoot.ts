/**
 * Screenshot every screen at the artboard's own size, for comparing against it.
 *
 * 1600×1000 is what "App — Review in shell" is drawn at, so a screenshot taken
 * here and the artboard exported from Paper are the same pixels wide and drift
 * shows up as drift rather than as a scaling difference.
 *
 *   npx tsx apps/web/scripts/fixture-server.ts 4173 &
 *   npx tsx apps/web/scripts/shoot.ts
 */
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const out = process.env.OUTPUT_DIR
  ? resolve(process.env.OUTPUT_DIR)
  : resolve(dirname(fileURLToPath(import.meta.url)), '../screenshots');
const base = process.env.BASE ?? 'http://localhost:4173';

/**
 * Against a real instance rather than the fixture server.
 *
 *   BASE=http://127.0.0.1:3999 COOKIE_FILE=/path/to.cookie PREFIX=live- \
 *     npx tsx apps/web/scripts/shoot.ts
 *
 * Authentication uses a session cookie (ADR 0012). `COOKIE` (or `COOKIE_FILE`)
 * is the `name=value` pair a browser would hold after following a magic link —
 * `ocmgr admin user create` prints the link, and following it in any browser
 * yields the cookie. It is
 * added to the context before the bundle runs, so what is photographed is the
 * app as a signed-in person sees it rather than a mocked variant of it.
 *
 * The committed fixture shots keep their plain names; live ones are prefixed so
 * the two sets never overwrite each other.
 */
const cookie =
  process.env.COOKIE ??
  (process.env.COOKIE_FILE === undefined
    ? undefined
    : readFileSync(process.env.COOKIE_FILE, 'utf8').trim());
const prefix = process.env.PREFIX ?? '';
/** Member ids differ per instance; the fixture server's is the default. */
const memberPath = process.env.MEMBER_PATH ?? '/members/mem-slack:priya.r';
/**
 * Which segment the two detail shots open.
 *
 * Segment ids differ per instance for the same reason member ids do, and the
 * detail pane is the half of this screen with no artboard behind it — so the
 * live run has to be able to name a real one. `seg-1` is the fixture server's.
 */
const segmentId = process.env.SEGMENT_ID ?? 'seg-1';
const destinationId = process.env.DESTINATION_ID;
if (process.env.ONLY?.startsWith('event-destinations') && !destinationId)
  throw new Error(
    'DESTINATION_ID must name an existing destination for the live destination shots.',
  );

const SHOTS: [name: string, path: string, settle?: number][] = [
  ['review', '/review'],
  ['home', '/'],
  ['members', '/members'],
  ['member', memberPath],
  ['merges', '/merges'],
  ['history', '/history'],
  ['activity', '/activity'],
  // Presence is Activity's other view; `/presence` redirects to it.
  ['activity-presence', '/activity?view=presence'],
  ['organisations', '/organisations'],
  ['segments', '/segments'],
  ['tags', '/tags'],
  ['tag-new', '/tags?new=true'],
  // One open, as it opens: the hero and the Members tab.
  ['segment', `/segments?open=${segmentId}`],
  // …and the other tabs. A feed with nothing in it and a feed that was never
  // wired up look identical in a list of file names.
  ['segment-history', `/segments?open=${segmentId}&tab=history`],
  ['segment-notes', `/segments?open=${segmentId}&tab=notes`],
  ['import', '/import'],
  ['settings', '/settings'],
  ...['members', 'access', 'enrichment', 'routing', 'destinations'].map(
    (section): [string, string] => [`settings-${section}`, `/settings?section=${section}`],
  ),
  ['sources', '/sources'],
  // Each source has a page (`?open=` redirects to it): its Overview, its
  // Settings, a source with a run, and a push source's intake log.
  ['source-detail', `/sources/${process.env.SOURCE_ID ?? 'c1'}`],
  ['source-settings', `/sources/${process.env.SOURCE_ID ?? 'c1'}?tab=settings`],
  ['source-runs', `/sources/${process.env.RUN_SOURCE_ID ?? 'c2'}`],
  ['source-intake', `/sources/${process.env.INTAKE_SOURCE_ID ?? 'c-generic'}?tab=intake`],
  ['source-connect', '/sources/connect'],
  ['source-setup', '/sources/connect/discourse'],
  ['segment-filter', `/segments?open=${segmentId}&tab=filter`],
  // ADR 0036: the segment walked, and Members narrowed by a tree and a preset.
  ['segment-members', `/segments?open=${segmentId}&tab=members`],
  [
    'members-filtered',
    `/members?filter=${Buffer.from(JSON.stringify({ field: 'contact.tags', op: 'any_of', value: ['champion'] })).toString('base64url')}&sort=first_seen`,
  ],
  ['members-segment', `/members?segment=${segmentId}`],
  // ADR 0036, decision 7: the organisation page and the everybody view.
  [
    'organisation',
    `/organisations/${encodeURIComponent(process.env.ORGANISATION_KEY ?? 'domain:lattice.com')}`,
  ],
  [
    'organisation-activity',
    `/organisations/${encodeURIComponent(process.env.ORGANISATION_KEY ?? 'domain:lattice.com')}?tab=activity`,
  ],
  ['organisations-with-team', '/organisations?team=true'],
  // ADR 0036, decision 4: the triage controls on.
  ['activity-needs-reply', '/activity?reply=true'],
  ['activity-team-only', '/activity?team=only&title=webhook'],
  [
    'segment-from-members',
    `/segments?open=new&tab=filter&filter=${Buffer.from(JSON.stringify({ field: 'contact.is_team', op: 'is', value: false })).toString('base64url')}`,
  ],
  // ADR 0036, decisions 6, 9 and 10: statuses, the Notify control, custom
  // fields and the organisation as a note subject.
  ['segment-statuses', `/segments?open=${segmentId}&tab=members`],
  ['segment-notify', `/segments?open=${segmentId}`],
  [
    'organisation-notes',
    `/organisations/${encodeURIComponent(process.env.ORGANISATION_KEY ?? 'domain:lattice.com')}?tab=notes`,
  ],
  ['member-custom-fields', memberPath],
  ['settings-routing-segment', '/settings?section=routing'],
  ['tags-archived', '/tags?tab=archived'],
  ...(destinationId
    ? ([
        ['event-destinations-list', '/settings?section=destinations'],
        ['event-destinations-create', '/settings?section=destinations'],
        [
          'event-destinations-detail',
          `/settings?section=destinations&destination=${encodeURIComponent(destinationId)}`,
        ],
      ] as [string, string][])
    : []),
];

/**
 * The sign-in page cannot be reached from a signed-in session, so it is a run
 * of its own against a fixture server started with `SIGNED_OUT=1`:
 *
 *   SIGNED_OUT=1 SOCIAL=1 npx tsx apps/web/scripts/fixture-server.ts 4173 &
 *   ONLY=signin npx tsx apps/web/scripts/shoot.ts
 */
const only = process.env.ONLY;

const browser = await chromium.launch();
mkdirSync(out, { recursive: true });

for (const scheme of ['light', 'dark'] as const) {
  const context = await browser.newContext({
    viewport: { width: Number(process.env.WIDTH ?? 1600), height: 1000 },
    deviceScaleFactor: 2,
    colorScheme: scheme,
  });
  // The session, before anything loads: the shell asks `/auth/context` on its
  // first render, and a context with no cookie photographs the sign-in page
  // whichever screen was asked for.
  if (cookie !== undefined) {
    const [name, ...rest] = cookie.split('=');
    await context.addCookies([
      {
        name: name as string,
        value: rest.join('='),
        url: base,
      },
    ]);
  }
  const page = await context.newPage();
  const problems: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') problems.push(m.text());
  });
  page.on('pageerror', (e) => problems.push(e.message));

  const shots: [string, string][] =
    only === 'signin'
      ? [['signin', '/']]
      : SHOTS.filter(
          ([name]) =>
            !only ||
            name === only ||
            (only === 'handoff18' &&
              [
                'sources',
                'source-detail',
                'source-intake',
                'source-connect',
                'source-setup',
                'segments',
                'segment-filter',
                'tags',
                'tags-archived',
              ].includes(name)) ||
            (only === 'event-destinations' && name.startsWith('event-destinations-')),
        ).map(([n, p]) => [n, p]);
  if (shots.length === 0) throw new Error(`No screenshot matches ONLY=${only}`);
  for (const [name, path] of shots) {
    // The dark pass only needs the two screens that carry the palette; the rest
    // are the same components on the same tokens.
    if (scheme === 'dark' && !['review', 'member', 'signin'].includes(name)) continue;
    // `load`, not `networkidle`: TanStack Query keeps a trickle of refetches
    // going, so "the network went quiet" never happens and waiting for it just
    // times out. A fixed settle after the bundle has run is what is actually
    // wanted — the queries resolve against a local fixture in milliseconds.
    await page.goto(`${base}${path}`, { waitUntil: 'load' });
    if (name.startsWith('event-destinations-')) {
      if (name === 'event-destinations-create') {
        await page.getByRole('button', { name: 'Add destination', exact: true }).click();
        await page.getByRole('menuitem', { name: 'Webhook', exact: true }).click();
        await page.getByRole('button', { name: 'Create destination', exact: true }).waitFor();
      } else if (name === 'event-destinations-list') {
        await page.locator('a[href*="destination="]').first().waitFor();
      } else {
        await page.getByRole('button', { name: 'Edit', exact: true }).waitFor();
      }
      await page.evaluate(() => document.fonts.ready);
    } else {
      await page.waitForTimeout(900);
      if (name === 'source-intake') {
        await page.getByRole('button', { name: 'Errors only', exact: true }).click();
        const receipt = page.getByRole('button', { name: /^Inspect event/ }).first();
        if (await receipt.count()) {
          await receipt.click();
          await page.getByRole('region', { name: 'Delivery metadata' }).scrollIntoViewIfNeeded();
        }
      }
    }
    const file = join(out, `${prefix}${scheme === 'dark' ? `${name}-dark` : name}.png`);
    await page.screenshot({ path: file });
    console.log(`${file}`);
  }
  if (problems.length > 0) {
    console.error(`\nconsole errors (${scheme}):`);
    for (const p of [...new Set(problems)]) console.error(`  ${p}`);
  }
  await context.close();
}

await browser.close();
