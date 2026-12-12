/**
 * No test pins a near-future calendar date beside a fixture aged off the wall
 * clock: as the wall clock advances, a frozen sweep's cutoff would stop
 * reaching those rows, so a passing test could fail without any code change.
 *
 * A test file that reads the wall clock (`Date.now()`) may not also build a
 * `Date.UTC(…)`, or a `new Date('…')` / `Date.parse('…')` literal, in this year
 * or the next. This deliberately covers unrelated clocks too: telling a date
 * that is compared with a relative fixture from one that is not needs a reader,
 * and the rule is cheap to satisfy — derive the frozen clock from the wall
 * (`new Date()` with the hour set), or age the fixture from the frozen clock
 * rather than the wall and say so in `ALLOWED`, with the reason.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '..');

/** Files where a frozen clock is the whole point, and the fixture is aged from it. */
const ALLOWED: Record<string, string> = {
  'packages/engine/test/judgment-eval.test.ts':
    'The model/provider ordering case places answers after the live evaluator clock; the fixed ' +
    'billing and cache cases pass their own now and age all their fixtures from that clock.',
  'packages/engine/test/migration-persistence.test.ts':
    'The staging-expiry test freezes the sweep clock and ages the page from that frozen clock ' +
    '(created_at = frozen - 31 days), never from the wall; the file’s Date.now() belongs to ' +
    'the retry-backoff test, which pins no calendar date.',
  'packages/engine/test/optional-scope.test.ts':
    'The pinned days are the verify and run clocks these cases pass in and compare with each ' +
    'other; the one Date.now() sets an OAuth token expiry that never meets a pinned day.',
  'packages/db/test/connection-last-event.test.ts':
    'The repair tests pin days already past and compare them with each other; the clamp test ' +
    'reads the wall only for a future claim and its upper bound, so no pinned day can cross it.',
  'packages/auth/test/billing.test.ts':
    'The pinned days are webhook payload fields compared only with each other or with the ' +
    'gate policy’s frozen `now` (fixtures aged from it); every Date.now() value is round-tripped ' +
    'through a signed webhook and compared with itself.',
  'packages/db/test/billing.test.ts':
    'The overtaken-delivery test orders two pinned `modified_at` values against each other; ' +
    'Date.now() only names workspaces and sets a trial end that is read back, never compared.',
  'packages/engine/test/member-card.test.ts':
    'Every test has a fresh workspace (beforeEach); the cooldown tests that pin a day take all ' +
    'their clocks from it, the wall-clock ones never meet a pinned date, and the pinned seed ' +
    'activity is rendered, not aged.',
  'packages/engine/test/native-checkpoints.test.ts':
    'The rate-deferral test pins the job clock and the Retry-After header together in its own ' +
    'workspace; the only Date.now() is a lower bound on a checkpoint written by another test.',
  'packages/engine/test/pulse.test.ts':
    'The pinned `now` feeds only the pure pulseWindow() cases; the database tests age their ' +
    'activity from the wall and never see it.',
  'packages/engine/test/routing.test.ts':
    'Date.now() only mints a unique externalId; every clock the routing tests compare — rule ' +
    'creation, activity time, the job clock — is pinned together.',
  'packages/engine/test/sinks-organisations.test.ts':
    'The pinned last_seen is rendered into a subject, never aged; retention ages everything from ' +
    'one MONTH_AGO read off the wall and prunes against the wall.',
  'packages/engine/test/sinks.test.ts':
    'The backfill-fence test pins both of its run clocks and compares them only with each other, ' +
    'in its own fixture workspace; the wall-aged receipts are pruned against a wall-derived ' +
    'clock since b9c6c05f.',
};

// Nested agent worktrees are separate checkouts, as in project-resolution.test.ts.
const SKIP = new Set(['node_modules', 'dist', '.git', '.claude', '.fp', '.turbo', 'coverage']);

function testFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (SKIP.has(entry.name)) return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return testFiles(path);
    return /\.test\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

const thisYear = new Date().getUTCFullYear();
/** Include the baseline years even after the wall clock moves beyond them. */
const NEAR = [...new Set([2026, 2027, thisYear, thisYear + 1])];
const years = `(?:${NEAR.join('|')})`;
// Built rather than written out, so this file does not match itself. Both
// spellings of a pinned day count: `Date.UTC(<year>, …)` and a
// literal the Date constructor or `Date.parse` reads (an ISO string in a near year).
// The dot is escaped so `DateXUTC(` cannot match `Date.UTC`.
const pinned = new RegExp(
  [
    `Date${'\\.'}UTC\\(\\s*${years}\\b`,
    `new Date${'\\('}\\s*['"\`]${years}-`,
    `Date${'\\.'}parse\\(\\s*['"\`]${years}-`,
  ].join('|'),
);
const wall = /Date\.now\(\)/;

function offenders(): string[] {
  return testFiles(root)
    .map((path) => relative(root, path))
    .filter((path) => {
      const source = readFileSync(join(root, path), 'utf8');
      return pinned.test(source) && wall.test(source);
    });
}

// A deliberately narrow second check: live credentials and snoozes must not
// use a calendar date as a stand-in for "still valid". Plain strings bypass
// the constructor check above. Historical expired credentials remain useful;
// an injected clock can keep a date fixed with a reviewed exception here.
const FIXED_EXPIRY_CLOCKS: Record<string, string> = {
  'packages/connectors/oauth/test/client.test.ts':
    'OAuth client tests inject now into exchange and refresh; the expiry and that clock are fixed together.',
};
function futureExpiryLiterals(source: string, now: number): string[] {
  return [
    ...source.matchAll(
      /\b(?:expires_at\s*:|snoozedUntil\s*=)\s*['"](\d{4}-\d{2}-\d{2}[^'"]*)['"]/g,
    ),
  ]
    .map((match) => match[1] as string)
    .filter((date) => Date.parse(date) > now);
}

describe('calendar dates beside the wall clock', () => {
  it('rejects future literal credential expiries and snoozes without an injected clock', () => {
    const now = Date.now();
    const found = testFiles(root).flatMap((path) => {
      const name = relative(root, path);
      if (name in FIXED_EXPIRY_CLOCKS) return [];
      return futureExpiryLiterals(readFileSync(path, 'utf8'), now).map(
        (date) => `${name}: ${date}`,
      );
    });
    expect(
      found,
      'Use a relative expiry, or document an injected clock in FIXED_EXPIRY_CLOCKS',
    ).toEqual([]);
  });

  it('catches a future string even without a Date constructor or wall-clock read', () => {
    const now = Date.now();
    const future = new Date(now + 86400_000).toISOString();
    const past = new Date(now - 86400_000).toISOString();
    for (const assignment of ['expires_at:', 'snoozedUntil =']) {
      expect(futureExpiryLiterals(`${assignment} '${future}'`, now)).toEqual([future]);
      expect(futureExpiryLiterals(`${assignment} '${past}'`, now)).toEqual([]);
      expect(futureExpiryLiterals(`${assignment} new Date(Date.now() + 86400_000)`, now)).toEqual(
        [],
      );
    }
  });
  it('refuses a near-year Date.UTC literal in a test file that also reads Date.now()', () => {
    const found = offenders().filter((path) => !(path in ALLOWED));
    expect(
      found,
      'Derive the frozen clock from new Date(), or age the fixture from the frozen clock and add the file to ALLOWED with the reason',
    ).toEqual([]);
  });

  it('keeps no allowance a file no longer needs, and gives every one a reason', () => {
    const found = new Set(offenders());
    for (const [path, reason] of Object.entries(ALLOWED)) {
      expect(found.has(path), `${path} no longer pins a date beside Date.now(); drop it`).toBe(
        true,
      );
      expect(reason.length, `${path} needs a reason`).toBeGreaterThan(40);
    }
  });

  it('would have refused the shape b9c6c05f fixed', () => {
    const before = [
      'const old = () => new Date(Date.now() - 31 * 86400000);',
      // Split, so this file does not match itself.
      `now: () => new Date(Date${'.'}UTC(2026, 8, 17, 12, minute)),`,
    ].join('\n');
    expect(pinned.test(before) && wall.test(before)).toBe(true);
    // A day derived from the wall clock stays aligned with the fixture.
    const after = [
      'const old = () => new Date(Date.now() - 31 * 86400000);',
      'const at = new Date(); at.setUTCHours(12, minute, 0, 0);',
    ].join('\n');
    expect(pinned.test(after) && wall.test(after)).toBe(false);
  });

  it('matches a pinned day in either spelling, and only with a real dot', () => {
    // Split, so this file does not match itself.
    for (const source of [
      `Date${'.'}UTC(2026, 8, 17)`,
      `new Date${'('}'2026-09-17T12:00:00Z')`,
      `new Date${'('}"2027-01-01")`,
      `new Date${'('}\`2026-09-17T\${hour}:00:00Z\`)`,
      `Date${'.'}parse('2026-09-17')`,
    ])
      expect(pinned.test(source), source).toBe(true);
    for (const source of [
      `DateXUTC(2026, 8, 17)`,
      `new Date${'('}'1999-09-17T12:00:00Z')`,
      `new Date${'('}2026)`,
      `new Date${'('})`,
    ])
      expect(pinned.test(source), source).toBe(false);
  });
});
