/**
 * `spike`: the one-command run. migrate → workspace create → one
 * connection per source → ingest every page → match → profiles rebuild →
 * stats → review export-html → `<out>/<slug>.summary.json`, with wall-clock
 * time per stage. Sources: `--github-org`, `--slack-export`,
 * `--slack-token-from-env`, `--fixture`
 * (the synthetic community through the same database pipeline).
 */
import { mkdirSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { Connector } from '@ocmgr/core';
import { runMigrations, schema } from '@ocmgr/db';
import {
  type BackfillReport,
  exportReviewHtml,
  type HashAvatarsResult,
  hashAvatars,
  type MatchReport,
  matchIdentities,
  parseConnectorConfig,
  rebuildStaleKeys,
  recomputeProfiles,
  refreshAnalytics,
  refreshKeyCounts,
  runBackfill,
  runShadowJudgments,
  type ShadowPair,
  type SpikeSummary,
  type Stats,
  spikeSummary,
  stats,
  type TruthCheck,
  truthCheck,
} from '@ocmgr/engine';
import {
  FIXTURE_CONNECTOR_NAMES,
  type FixtureConfig,
  fixtureFor,
  fixtureTruthByExternalId,
  type HarnessReport,
  runHarness,
} from '@ocmgr/fixtures';
import type { Command } from 'commander';
import { connectorByName, credentialsFor } from '../connectors.js';
import { openHandles } from '../context.js';
import { CliError } from '../errors.js';
import { nonNegativeInt } from '../number-flag.js';
import type { Output } from '../output.js';
import { createWorkspace, slugify } from '../system/workspace.js';
import { writePrivateFile } from './private-file.js';
import { type GlobalOptions, withOutput } from './shared.js';

interface SpikeOptions extends GlobalOptions {
  name: string;
  githubOrg?: string;
  slackExport?: string;
  slackTokenFromEnv?: boolean;
  slackHistory?: boolean;
  fixture?: string;
  seed: string;
  noise: string;
  out: string;
  limit: string;
}

interface PlannedConnection {
  kind: string;
  name: string;
  config: Record<string, unknown>;
}

export interface SpikeIngest {
  connectionId: string;
  kind: string;
  name: string;
  pages: number;
  fragments: number;
  activities: number;
  identitiesCreated: number;
  observations: number;
  activityEvents: number;
  ms: number;
  /** Degradations the run survived (a scope the token lacks, a stream refused). */
  warnings?: string[];
}

export interface SpikeResult extends SpikeSummary {
  avatars: HashAvatarsResult;
  name: string;
  workspaceId: string;
  slug: string;
  generatedAt: string;
  sources: PlannedConnection[];
  ingest: SpikeIngest[];
  /**
   * The match report, less `mergedMembers` — a list of every member the run
   * merged, which at 20k humans is forty thousand UUIDs and 1.8 MB of a file
   * that is committed. They are a caller's hint for the profile
   * recompute and the routing relabel that follow a match; the spike does
   * neither, and a fresh id per run makes them pure churn in a diff.
   */
  match: Omit<MatchReport, 'mergedMembers'> & { keyValues: number };
  profiles: { members: number };
  stats: Stats;
  review_html: string;
  summary_json: string;
  timings_ms: Record<string, number>;
  total_ms: number;
  fixture?: {
    config: Pick<FixtureConfig, 'humans' | 'seed' | 'noise'>;
    harness: {
      precision: number;
      recall_oracle: number;
      recall_auto_only: number;
      /** The wrong-merge metrics `fixtures/baseline.json` ratchets. */
      impure_clusters: number;
      impure_identities: number;
      humans_wrongly_merged: number;
      member_precision: number;
      auto_links: number;
      review_items: number;
      ms: number;
    };
    db_truth: TruthCheck;
  };
}

function plan(opts: SpikeOptions): { connections: PlannedConnection[]; fixture?: FixtureConfig } {
  const connections: PlannedConnection[] = [];
  let fixture: FixtureConfig | undefined;
  if (opts.githubOrg !== undefined) {
    connections.push({
      kind: 'github',
      name: `github ${opts.githubOrg}`,
      config: { org: opts.githubOrg },
    });
  }
  if (opts.slackExport !== undefined) {
    connections.push({
      kind: 'slack-export',
      name: 'slack export',
      config: { path: resolve(opts.slackExport) },
    });
  }
  if (opts.slackTokenFromEnv === true) {
    connections.push({
      kind: 'slack',
      name: 'slack api',
      config: { history: opts.slackHistory === true },
    });
  }
  if (opts.fixture !== undefined) {
    const humans = Number(opts.fixture);
    if (!Number.isInteger(humans) || humans <= 0) {
      throw new CliError('USAGE', '--fixture must be a positive integer (humans)');
    }
    if (opts.noise !== 'low' && opts.noise !== 'medium' && opts.noise !== 'high') {
      throw new CliError('USAGE', '--noise must be low, medium or high');
    }
    fixture = { humans, seed: opts.seed, noise: opts.noise, pageSize: 2000 };
    // One connection per fixture connector, not per source kind:
    // the generator's second Slack workspace and second forum are separate
    // connections, and collapsing them onto one row here is exactly the
    // same-population mistake ADR 0006's amendment is about.
    for (const kind of FIXTURE_CONNECTOR_NAMES) {
      connections.push({
        kind,
        name: `${kind.replace('fixture-', 'fixture ')} (${humans} humans, seed ${opts.seed}, ${opts.noise})`,
        config: { ...fixture },
      });
    }
  }
  if (connections.length === 0) {
    throw new CliError(
      'USAGE',
      'nothing to ingest',
      'Pass at least one of --github-org <org>, --slack-export <zip>, --slack-token-from-env, --fixture <humans>.',
    );
  }
  return connections.length > 0 && fixture !== undefined
    ? { connections, fixture }
    : { connections };
}

export function registerSpike(program: Command): void {
  program
    .command('spike')
    .description(
      'Phase 0 in one command: migrate, create a workspace and connections, ingest everything, match, rebuild profiles, export the review queue and write a summary with time per stage',
    )
    .requiredOption(
      '--name <name>',
      'Workspace name (the summary and HTML files are named by its slug)',
    )
    .option('--github-org <org>', 'Public GitHub org to backfill (needs GITHUB_TOKEN)')
    .option('--slack-export <zip>', 'Slack export ZIP to import')
    .option(
      '--slack-token-from-env',
      'Back-fill the Slack workspace the SLACK_BOT_TOKEN in the environment belongs to (the API connector, which reads emails; the export importer does not)',
    )
    .option('--slack-history', 'With --slack-token-from-env, also read channel message history')
    .option('--fixture <humans>', 'Generate a synthetic community of this many humans instead')
    .option('--seed <seed>', 'Fixture seed', '7')
    .option('--noise <noise>', 'Fixture noise: low | medium | high', 'medium')
    .option('--out <dir>', 'Where the summary JSON and review HTML go', 'docs/spike')
    .option('--limit <n>', 'Review items in the HTML export', '500')
    .action(
      withOutput(async (out, opts: SpikeOptions) => {
        const planned = plan(opts);
        const slug = slugify(opts.name);
        const outDir = resolve(opts.out);
        if (opts.dryRun === true) {
          out.result({
            dryRun: true,
            name: opts.name,
            slug,
            out: outDir,
            steps: [
              'migrate',
              'workspace create',
              ...planned.connections.map((c) => `connection create ${c.kind}`),
              ...planned.connections.map((c) => `ingest ${c.kind} (all pages)`),
              'avatars hash',
              'match --all',
              'profiles rebuild',
              'stats',
              `review export-html --limit ${opts.limit}`,
              `write ${join(outDir, `${slug}.summary.json`)}`,
            ],
            connections: planned.connections,
          });
          return;
        }
        const limit = nonNegativeInt(opts.limit, '--limit', 500);
        const result = await runSpike(out, opts.name, slug, outDir, planned, limit);
        out.result(result);
      }),
    );
}

/**
 * A path as the summary should record it: relative to the working directory
 * when it is under it, absolute otherwise. `docs/spike/fixture-20k.summary.json`
 * is a fact about the repository; `/Users/somebody/Coding/…` is a fact about
 * one laptop, and does not belong in a committed summary.
 */
function underCwd(path: string): string {
  const rel = relative(process.cwd(), path);
  return rel.length === 0 || rel.startsWith('..') || isAbsolute(rel) ? path : rel;
}

async function runSpike(
  out: Output,
  name: string,
  slug: string,
  outDir: string,
  planned: { connections: PlannedConnection[]; fixture?: FixtureConfig },
  limit: number,
): Promise<SpikeResult> {
  const timings: Record<string, number> = {};
  const started = performance.now();
  const timed = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
    const t0 = performance.now();
    out.note(`▶ ${label}`);
    const r = await fn();
    const ms = Math.round(performance.now() - t0);
    timings[label] = (timings[label] ?? 0) + ms;
    out.note(`✓ ${label} ${ms}ms`);
    return r;
  };

  // Credentials are checked before anything is written.
  const connectors = new Map<string, Connector>();
  for (const c of planned.connections) {
    const connector = connectorByName(c.kind);
    parseConnectorConfig(connector, c.config);
    const creds = credentialsFor(connector);
    const missing = connector.setup.inputs.filter(
      (i) => i.kind === 'secret' && i.required && creds[i.name] === undefined,
    );
    if (missing.length > 0) {
      throw new CliError(
        'CONFIG',
        `${c.kind}: missing credentials ${missing.map((i) => i.env ?? i.name).join(', ')}`,
        `See \`ocmgr connection setup ${c.kind}\`.`,
      );
    }
    connectors.set(c.kind, connector);
  }
  mkdirSync(outDir, { recursive: true });

  const h = openHandles();
  try {
    await timed('migrate', () => runMigrations(h.pool));
    const ws = await timed('workspace create', () => createWorkspace(h.pool, { name }));
    out.note(`workspace ${ws.id}; export OCMGR_WORKSPACE=${ws.id}`);

    const created: Array<PlannedConnection & { id: string }> = [];
    await timed('connection create', async () => {
      for (const c of planned.connections) {
        const connector = connectors.get(c.kind) as Connector;
        const id = await h.db.tenant(ws.id, async (tx) => {
          const [row] = await tx
            .insert(schema.connections)
            .values({
              kind: connector.source,
              name: c.name,
              config: { ...c.config, connector: c.kind },
            })
            .returning({ id: schema.connections.id });
          if (row === undefined)
            throw new CliError('DATABASE', 'connection insert returned no row');
          return row.id;
        });
        created.push({ ...c, id });
      }
    });

    const ingest: SpikeIngest[] = [];
    for (const c of created) {
      const connector = connectors.get(c.kind) as Connector;
      const t0 = performance.now();
      const report: BackfillReport = await timed(`ingest ${c.kind}`, () =>
        runBackfill(h.db, ws.id, c.id, connector, credentialsFor(connector), {
          log: (message, fields) => out.note(message, fields),
          onPage: (p) =>
            out.note(
              `  page ${p.page}: ${p.fragments} fragments, ${p.activities} activities, ${p.identitiesCreated} new identities`,
            ),
        }),
      );
      ingest.push({
        connectionId: c.id,
        kind: c.kind,
        name: c.name,
        pages: report.pages,
        fragments: report.fragments,
        activities: report.activities,
        identitiesCreated: report.identitiesCreated,
        observations: report.observations,
        activityEvents: report.activityEvents,
        ms: Math.round(performance.now() - t0),
        ...(report.warnings.length > 0 ? { warnings: report.warnings } : {}),
      });
      for (const w of report.warnings) out.note(`  warning: ${w}`);
    }

    // Between ingest and match on purpose: `avatar_band` is a blocking key, so a
    // hash written after the match run would not be seen until the next one.
    const avatars = await timed('avatars hash', () =>
      hashAvatars(h.db, ws.id, { log: (message, fields) => out.note(`  ${message}`, fields) }),
    );

    // Judgment pairs leave the transaction rather than being asked about
    // inside it; the shadow pass follows the commit (ADR 0035).
    let judgmentPairs: ShadowPair[] = [];
    const match = await timed('match', async () => {
      // Keys in another version's forms are rebuilt first, in pages of their
      // own. A fresh spike's keys are current.
      await rebuildStaleKeys((fn) => h.db.tenant(ws.id, fn));
      const counts = await h.db.tenant(ws.id, refreshKeyCounts);
      const report = await h.db.tenant(ws.id, async (tx) => {
        const { mergedMembers: _merged, ...rest } = await matchIdentities(tx, 'all', {
          onJudgmentPairs: (pairs) => {
            judgmentPairs = pairs;
          },
        });
        return { keyValues: counts.values, ...rest };
      });
      if (judgmentPairs.length === 0) return report;
      const judged = await runShadowJudgments(h.db, ws.id, judgmentPairs);
      return judged === null ? report : { ...report, judgments: judged };
    });
    out.note(
      `  links ${match.links.total} (${Object.entries(match.links.byMethod)
        .map(([m, n]) => `${m} ${n}`)
        .join(', ')}), review created ${match.review.created}`,
    );
    const profiles = await timed('profiles rebuild', () =>
      h.db.tenant(ws.id, (tx) => recomputeProfiles(tx, 'all')),
    );
    try {
      await timed('analytics refresh', () => h.db.tenant(ws.id, refreshAnalytics));
    } catch {
      throw new CliError(
        'DATABASE',
        'Profiles committed, but analytics refresh failed.',
        'The hourly analytics.refresh job will retry; the profile rebuild was not rolled back.',
        { profiles, committed: true },
      );
    }
    const s = await timed('stats', () => h.db.tenant(ws.id, (tx) => stats(tx)));
    const reviewHtml = join(outDir, `${slug}.review-queue.html`);
    await timed('review export-html', async () => {
      const { html, queue } = await h.db.tenant(ws.id, (tx) => exportReviewHtml(tx, { limit }));
      await writePrivateFile(reviewHtml, html, { force: true });
      out.note(`  ${queue.items.length} of ${queue.total} open items → ${reviewHtml}`);
    });
    const summary = await timed('summary', () => h.db.tenant(ws.id, (tx) => spikeSummary(tx)));

    let fixture: SpikeResult['fixture'];
    if (planned.fixture !== undefined) {
      const cfg = planned.fixture;
      const truth = fixtureTruthByExternalId(cfg);
      const dbTruth = await timed('fixture truth check', () =>
        h.db.tenant(ws.id, (tx) => truthCheck(tx, truth)),
      );
      const harness: HarnessReport = await timed('fixture harness (in-memory)', async () =>
        runHarness(fixtureFor(cfg), { sampleLimit: 0 }),
      );
      fixture = {
        config: { humans: cfg.humans, seed: cfg.seed, noise: cfg.noise },
        harness: {
          precision: harness.precision.value,
          recall_oracle: harness.recall.oracle,
          recall_auto_only: harness.recall.autoOnly,
          impure_clusters: harness.precision.impureClusters,
          impure_identities: harness.precision.impureIdentities,
          humans_wrongly_merged: harness.precision.humansWronglyMerged,
          member_precision: harness.precision.memberPrecision,
          auto_links: harness.autoLinks.total,
          review_items: harness.review.items,
          ms: harness.totalMs,
        },
        db_truth: dbTruth,
      };
    }

    const summaryJson = join(outDir, `${slug}.summary.json`);
    const result: SpikeResult = {
      name,
      workspaceId: ws.id,
      slug,
      generatedAt: new Date().toISOString(),
      sources: planned.connections,
      ...summary,
      ingest,
      avatars,
      match,
      profiles,
      stats: s,
      // Relative to where the command was run, when the file is under it: an
      // absolute path in a committed artifact is one developer's home
      // directory, recorded as though it were a fact about the repository.
      // A path outside the working directory keeps its absolute form, because
      // a relative one would then be unreadable.
      review_html: underCwd(reviewHtml),
      summary_json: underCwd(summaryJson),
      timings_ms: timings,
      total_ms: Math.round(performance.now() - started),
      ...(fixture !== undefined ? { fixture } : {}),
    };
    await writePrivateFile(summaryJson, `${JSON.stringify(result, null, 2)}\n`, { force: true });
    out.note(`summary → ${summaryJson}`);
    return result;
  } finally {
    await h.close();
  }
}
