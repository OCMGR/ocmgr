/**
 * `--color-danger` is not a general error colour.
 *
 * theme.css's header names its jobs: a negative number, a failed Reports
 * query, a source that needs attention, and a filter validation error.
 * Other failures remain ink. The allowlist is by file with a reason, so a
 * new use needs an explicit decision.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const src = join(dirname(fileURLToPath(import.meta.url)), '../src');

/** Every file that may name the token, and what its use is. */
const ALLOWED: Record<string, string> = {
  'theme.css': 'the token itself, the negative number and the failed report query',
  'ui/StatusWord.tsx':
    'closed status vocabulary: attention, broken filter, failed delivery and negative delta',
  'screens/Account.tsx': 'the phone Sign out action (approved mobile screen 29)',
  'screens/Home.tsx':
    'negative KPI deltas and missing data from a source that needs attention (screen 01)',
  'ui/SavedReportChart.tsx': 'a failed report query in a compact Home tile (screen 01)',
  'ui/Shell.tsx': 'the health dot in the shell',
  'screens/Activity.tsx': 'overdue phone reply waits (approved mobile artboard 02)',
  'review/Detail.tsx': 'conflicting match evidence on phones (approved mobile artboard 06)',
  'screens/Presence.tsx': 'a presence source whose last collection failed (09 §7)',
  'screens/Sources.tsx': 'the attention dot and the attention word',
  'screens/Source.tsx': 'the attention dot on a source page’s one callout',
  'screens/SourceFacts.tsx': 'a verify fact that came back false, beside its healthy twin',
  'screens/Segments.tsx':
    'broken filter status and filter/name validation (approved screens 12 and 15)',
  'screens/FilterBuilder.tsx': 'a filter control with a validation error',
  'ui/Callout.tsx':
    'the dot of an attention callout: a source or destination that needs fixing, as Sources marks a source',
  'ui/StatusChip.tsx':
    'a segment status its owner marked with the danger tone, as a chip or a table pill (ADR 0036)',
  'screens/settings/agent-rules.tsx':
    'a Claude routine whose deliveries are failing: the refusal under its rule, as Destinations shows it',
  'screens/settings/gateway-helpers.tsx':
    'a gateway that needs sign-in or failed upstream: the dot beside its status word, as Sources marks a source',
  'screens/settings/routing.tsx':
    'a routing rule that needs attention — its skipped count and the dot beside the reason, as Sources marks a source — and a condition a segment rule cannot hold',
  'screens/Organisations.tsx': 'negative change in active community members over 90 days',
  'screens/Organisation.tsx': 'failed or skipped downstream CRM deliveries (screen 13)',
  'screens/outbox.css': 'the attention indicator for failed, rejected or unconfirmed deliveries',
  'screens/Destinations.tsx': 'delivery service unreachable (approved screen 11 status strip)',
  'screens/Sinks.tsx':
    'a destination whose deliveries are failing: the Failing dot, the last-delivery words and the vendor’s refusal, for Destinations.tsx too',
};

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.(tsx?|css)$/.test(entry.name) ? [path] : [];
  });
}

describe('the colour rule', () => {
  it('spends danger only where theme.css says it may', () => {
    const used = sources(src)
      .filter((file) =>
        /\b(?:bg|text|border)-danger\b|--color-danger/.test(readFileSync(file, 'utf8')),
      )
      .map((file) => relative(src, file))
      .sort();
    expect(used).toEqual(Object.keys(ALLOWED).sort());
  });
});
