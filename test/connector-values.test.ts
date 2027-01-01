import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';
import { ROOT, read } from './workspace.js';

// Include arrays and clocks. Requiring exact calls makes a second cut in
// an already reviewed file visible, without relying on variable names.
function calls(file: string) {
  const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  function visit(n: ts.Node) {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const { name, expression } = n.expression;
      const date =
        name.text === 'toISOString' &&
        ts.isNewExpression(expression) &&
        expression.expression.getText() === 'Date' &&
        expression.arguments?.length;
      const cut = name.text === 'slice' && n.arguments[0]?.getText() === '0' && n.arguments[1];
      if (date || cut) found.push(n.getText().replace(/\s+/g, ' '));
    }
    ts.forEachChild(n, visit);
  }
  visit(source);
  return found;
}

function inventory() {
  const rows: Record<string, string[]> = {};
  for (const root of ['connectors', 'pieces', 'enrichment']) {
    for (const pkg of root === 'pieces' ? ['host'] : readdirSync(join(ROOT, 'packages', root))) {
      const dir = join('packages', root, pkg, 'src');
      if (!existsSync(join(ROOT, dir))) continue;
      for (const file of readdirSync(join(ROOT, dir), { recursive: true, encoding: 'utf8' })) {
        if (!file.endsWith('.ts')) continue;
        const list = calls(join(dir, file));
        if (list.length) rows[join(root, pkg, file)] = list;
      }
    }
  }
  return rows;
}

const allowed = {
  // Published-at milliseconds are part of the reply key.
  'connectors/bettermode/parse.ts': ['new Date(row.publishedAt).toISOString()'],
  // UTC day for the read window.
  'connectors/bevy/index.ts': ['ctx.now().slice(0, 10)'],
  // Decimal digits for old timestamps, fixed-width hex digests, and an external
  // ID's column name, cut at the ASCII colon.
  'connectors/catalogue/apply.ts': [
    "fraction.replace(/^0+/, '').slice(0, 9)",
    'parsed.slice(0, -4)',
    'nanos.slice(0, 3)',
    "h.digest('hex').slice(0, 32)",
    "h.digest('hex').slice(0, 32)",
    "h.digest('hex').slice(0, 32)",
    "id.slice(0, id.indexOf(':'))",
  ],
  // Numeric Unix seconds. Fractional digits are restored separately.
  'connectors/catalogue/transforms.ts': [
    'new Date(n * 1000).toISOString()',
    'new Date(Number(whole) * 1000).toISOString().slice(0, -5)',
    'new Date(Number(whole) * 1000).toISOString()',
  ],
  // Monthly request budget on the worker clock.
  'connectors/circle/client.ts': [
    'new Date(now).toISOString().slice(0, 7)',
    'new Date(now).toISOString()',
  ],
  // Arrays of chat and course lookup requests.
  'connectors/circle/index.ts': [
    'unresolved.slice(0, 25 - current.chatLookups)',
    '[...new Set(unresolved)].slice(0, 25 - current.courseLookups)',
  ],
  // UTC presence day.
  'connectors/circle/parse.ts': ['seen.slice(0, 10)'],
  // Array of reported headers.
  'connectors/csv/read.ts': ['headers.slice(0, MAX_REPORTED_HEADERS)'],
  // Page of comments.
  'connectors/dev/index.ts': ['remaining.slice(0, ctx.config.pageSize)'],
  // Page of threads and millisecond clock extracted from a snowflake.
  'connectors/discord/index.ts': [
    'remaining.slice(0, ctx.config.pageSize)',
    'new Date(Number((BigInt(t.id) >> 22n) + 1420070400000n)).toISOString()',
  ],
  // Millisecond last-seen day and capped arrays of profile lookups.
  'connectors/discourse/index.ts': [
    'new Date(at).toISOString()',
    'observed.slice(0, 10)',
    'people.slice(0, ctx.config.maxProfileCalls)',
    'people.slice(0, ctx.config.maxAccountCalls)',
  ],
  // Unix join seconds and UTC day ranges for reconciliation.
  'connectors/gainsight-cc/index.ts': [
    'new Date(user.joindate * 1000).toISOString()',
    'new Date(Date.parse(saved) - 86400_000).toISOString().slice(0, 10)',
    'new Date(Date.parse(saved) - 86400_000).toISOString()',
    'ctx.now().slice(0, 10)',
    'new Date(midpoint).toISOString().slice(0, 10)',
    'new Date(midpoint).toISOString()',
    'new Date(midpoint + 86400_000).toISOString().slice(0, 10)',
    'new Date(midpoint + 86400_000).toISOString()',
  ],
  // Constant epoch for validation.
  'connectors/generic/index.ts': ['new Date(0).toISOString()'],
  // Hex digest suffix for unique app names.
  'connectors/github/app.ts': [
    // biome-ignore lint/suspicious/noTemplateCurlyInString: Exact expression in the manifest generator.
    "createHash('sha256').update(`${org}:${connectionId}`).digest('hex').slice(0, 6)",
  ],
  // Recovery window starts two minutes before the server checkpoint.
  'connectors/gradual/index.ts': [
    'new Date(Date.parse(page.serverTimestamp) - 120_000).toISOString()',
  ],
  // Shift a time window then restore its fraction, or remove a known key suffix.
  'connectors/luma/index.ts': [
    'new Date(instantMillis(value) + days * DAY).toISOString()',
    'shifted.slice(0, -1)',
    "key.slice(0, -':complete'.length)",
    "key.slice(0, key.lastIndexOf(':'))",
  ],
  // Milliseconds in old guest registration keys.
  'connectors/luma/parse.ts': ['new Date(instantMillis(guest.registered_at)).toISOString()'],
  // UTC day of the verification request.
  'connectors/registry/amplitude.ts': ['ctx.now().slice(0, 10)'],
  // Numeric checkpoint bounds and Slack microseconds restored after formatting.
  'connectors/registry/community-outcomes.ts': [
    'new Date(c.from).toISOString()',
    'new Date(c.until).toISOString()',
    'new Date(c.until).toISOString()',
    'new Date(w.from).toISOString()',
    'new Date(w.until).toISOString()',
    'new Date(Math.floor(t / 1000)).toISOString()',
    'millis.slice(0, -1)',
  ],
  // Validated UUID portion of a composite handle.
  'connectors/registry/teams.ts': ['handle.slice(0, 36)'],
  // Lookup batch.
  'connectors/slack/actors.ts': ['unknown.slice(0, this.lookupsLeft)'],
  // Lookup and warning arrays, worker clock and backfill window arithmetic.
  'connectors/slack/api.ts': [
    "users .filter((u) => { const f = u.profile?.fields; return f !== null && typeof f === 'object' && Object.keys(f).length > 0; }) .slice(0, ctx.config.maxProfileCalls)",
    '(historyUnreadable ?? []).slice(0, 5)',
    'new Date(Date.parse(ctx.now()) - EVENTS_LIVE_HOURS * 3_600_000).toISOString()',
    'new Date(from).toISOString()',
    'new Date(Date.parse(baseline) - BASELINE_SLACK_SECONDS * 1000).toISOString()',
  ],
  // UTC day buckets and a list of candidate team IDs.
  'connectors/slack/index.ts': [
    'new Date(instant + offset * 86400000).toISOString().slice(0, 10)',
    'new Date(instant + offset * 86400000).toISOString()',
    'team.candidates .slice(0, 3)',
  ],
  // Profile update clock, Unix fraction reconstructed below and a whitespace boundary after UTF-8 decoding.
  'connectors/slack/parse.ts': [
    'new Date(Math.round(updated * 1000)).toISOString()',
    'fraction.slice(0, 3)',
    'date.toISOString().slice(0, -1)',
    'prefix.slice(0, end)',
  ],
  // Remove an ASCII archive filename suffix.
  'connectors/slack/zip.ts': ["name.slice(0, name.length - 'users.json'.length)"],
  // Whole Unix seconds supplied by Stack Exchange.
  'connectors/stackoverflow/index.ts': [
    'new Date(row.creation_date * 1000).toISOString()',
    'new Date(p.creation_date * 1000).toISOString()',
  ],
  // Checkpoint window, plural stream suffixes and legacy reaction aliases.
  'connectors/vanilla/index.ts': [
    'new Date(Date.parse(saved.data) - 300000).toISOString()',
    'target.stream.slice(0, -1)',
    'target.stream.slice(0, -1)',
    'new Date(reaction.dateInserted).toISOString()',
    'target.stream.slice(0, -1)',
  ],
  // Delivery batches.
  'pieces/host/amplitude.ts': ['items.slice(0, mid)', 'remaining.slice(0, 100)'],
  // Split an oversized request array.
  'pieces/host/analytics-http.ts': ['items.slice(0, mid)'],
  // Numeric vendor clock and deletion request batch.
  'pieces/host/analytics-vendors.ts': [
    'new Date(time).toISOString()',
    'remaining.slice(0, adapter.deletionBudget.ids)',
  ],
  // UTC day on the worker clock.
  'pieces/host/analytics.ts': ['(ctx.now?.() ?? new Date()).toISOString().slice(0, 10)'],
  // Presence day from a validated instant.
  'pieces/host/connector.ts': ['at.text.slice(0, 10)'],
  // AWS date prefix.
  'pieces/host/s3.ts': ['stamp.slice(0, 8)'],
  // Delivery partition day.
  'pieces/host/sink-props.ts': ['delivery.createdAt.slice(0, 10)'],
  // UUID segment of a hex digest.
  'pieces/host/snowflake.ts': ['hex.slice(0, 8)'],
  // Split at the ASCII signature delimiter.
  'pieces/host/webhook-signature.ts': ['part.slice(0, at)'],
};

it('reviews connector date conversions and text cuts against the helpers in core', () => {
  expect(
    inventory(),
    'Use providerTimestamp, preciseIsoTimestamp or textPrefix for provider values',
  ).toEqual(allowed);
});
