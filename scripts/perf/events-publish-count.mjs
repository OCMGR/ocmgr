#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
// The measurement run is opt-in; CI only imports the pure fixture/count helpers.
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export function summarize(statements, published, transactions, tenantTransactions, jobs, http) {
  const publishStatements = statements.filter(
    ({ query }) =>
      /\b(outbound_events|outbound_publications|mcp_subscriptions|mcp_event_deliveries|workspace_settings)\b/i.test(
        query,
      ) && !/pg_stat_|events-count:/.test(query),
  );
  const calls = publishStatements.reduce((sum, row) => sum + Number(row.calls), 0);
  return {
    published,
    perPublishedEvent: {
      xact_commit: transactions / published,
      tenantTransactions: tenantTransactions / published,
      publishPathStatements: calls / published,
      pgBossJobRows: jobs / published,
      outpostHttpCalls: Object.values(http).reduce((a, b) => a + b, 0) / published,
    },
    totals: {
      xact_commit: transactions,
      tenantTransactions,
      publishPathStatements: calls,
      pgBossJobRows: jobs,
      outpostHttpCalls: http,
    },
    // Query identifiers and counts, never SQL text (it can contain literal data).
    publishStatements: publishStatements.map(({ queryid, calls }) => ({
      queryid,
      calls: Number(calls),
    })),
  };
}

/** Wall time includes queue/sweep idle gaps, ending at the final publication timestamp. */
export function publicationRate(published, startedAtMs, lastPublishedAt) {
  const elapsedSeconds = (new Date(lastPublishedAt).getTime() - startedAtMs) / 1000;
  if (!Number.isFinite(elapsedSeconds) || elapsedSeconds <= 0 || published <= 0)
    throw Error('Invalid publication timing sample');
  return { elapsedSeconds, publishedEventsPerSecond: published / elapsedSeconds };
}

export function fixtureEvents(n) {
  return Array.from({ length: n }, (_, i) => {
    const member = randomUUID();
    switch (i % 4) {
      case 0:
        return {
          topic: 'member.created',
          data: { member_id: member, sources: ['github'], profile: { name: `Fixture ${i}` } },
        };
      case 1:
        return {
          topic: 'member.updated',
          data: {
            member_id: member,
            changed: ['profile'],
            profile_fields: ['name'],
            profile: { name: `Fixture ${i}` },
          },
        };
      case 2:
        return {
          topic: 'member.merged',
          data: { member_id: member, merged_member_ids: [randomUUID()], method: 'review' },
        };
      default:
        return { topic: 'member.redacted', data: { member_id: member, identity_ids: [] } };
    }
  });
}

async function main() {
  const { values } = parseArgs({
    options: {
      repo: { type: 'string', default: process.cwd() },
      events: { type: 'string', default: '400' },
      'timeout-seconds': { type: 'string', default: '1800' },
      'isolated-database': { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  });
  if (values.help) {
    console.log(
      'Usage: node scripts/perf/events-publish-count.mjs --repo <built checkout> --events 5000 --timeout-seconds 1800 --isolated-database\nRequires DATABASE_URL, EVENTS_COUNT_ADMIN_URL, OUTPOST_URL, OUTPOST_API_KEY and EVENTS_COUNT_WEBHOOK_URL. See docs/performance/events-publish-count.md.',
    );
    return;
  }
  const n = Number(values.events);
  if (!Number.isInteger(n) || n < 4 || n > 10000)
    throw Error('--events must be an integer between 4 and 10000');
  if (!values['isolated-database'])
    throw Error(
      'Use an isolated migrated database with no other workers; pass --isolated-database to acknowledge the statistics reset.',
    );
  for (const key of [
    'DATABASE_URL',
    'EVENTS_COUNT_ADMIN_URL',
    'OUTPOST_URL',
    'OUTPOST_API_KEY',
    'EVENTS_COUNT_WEBHOOK_URL',
  ])
    if (!process.env[key]) throw Error(`Missing ${key}`);
  const timeoutSeconds = Number(values['timeout-seconds']);
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 7200)
    throw Error('--timeout-seconds must be between 1 and 7200');
  const repo = resolve(values.repo);
  const from = (file) => import(pathToFileURL(join(repo, file)).href);
  const require = createRequire(join(repo, 'packages/db/package.json'));
  const { Pool } = require('pg');
  const { sql } = require('drizzle-orm');
  const { createDb } = await from('packages/db/dist/index.js');
  const { createWorkspace } = await from('packages/cli/dist/system/workspace.js');
  const {
    eventsJobs,
    createOutpostClient,
    recordEvents,
    recordEventsDeliverySince,
    pendingEventsAcrossWorkspaces,
    pendingEventWorkspaces,
  } = await from('packages/events/dist/index.js');
  const { createWorker } = await from('packages/jobs/dist/index.js');
  let pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
  const admin = new Pool({ connectionString: process.env.EVENTS_COUNT_ADMIN_URL, max: 1 });
  let worker,
    observer,
    measured = false,
    tenantTransactions = 0;
  const http = {};
  const originalFetch = globalThis.fetch;
  const origin = new URL(process.env.OUTPOST_URL).origin;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = (
      init?.method ?? (input instanceof Request ? input.method : 'GET')
    ).toUpperCase();
    if (measured && url.origin === origin) {
      const path = url.pathname
        .replace(/\/tenants\/[^/]+/g, '/tenants/:tenant')
        .replace(/\/destinations\/[^/]+/g, '/destinations/:destination');
      const key = `${method} ${path}`;
      http[key] = (http[key] ?? 0) + 1;
    }
    return originalFetch(input, init);
  };
  const pause = (ms) => new Promise((done) => setTimeout(done, ms));
  try {
    observer = await admin.connect();
    const identity = (
      await observer.query(
        'select current_database() as name, (select oid from pg_database where datname=current_database()) as oid',
      )
    ).rows[0];
    const appDatabase = (await pool.query('select current_database() as name')).rows[0].name;
    if (identity.name !== appDatabase)
      throw Error('DATABASE_URL and EVENTS_COUNT_ADMIN_URL must name the same isolated database');
    await observer.query('create extension if not exists pg_stat_statements');
    let db = createDb(pool);
    const { id: workspaceId } = await createWorkspace(pool, {
      name: `Event counting ${randomUUID()}`,
    });
    await db.tenant(workspaceId, (tx) =>
      recordEventsDeliverySince(tx, new Date('2000-01-01T00:00:00Z')),
    );
    const fixture = fixtureEvents(n);
    await db.tenant(workspaceId, (tx) => recordEvents(tx, fixture));
    const client = createOutpostClient({
      url: process.env.OUTPOST_URL,
      apiKey: process.env.OUTPOST_API_KEY,
    });
    await client.createDestination(workspaceId, {
      type: 'webhook',
      topics: '*',
      config: { url: process.env.EVENTS_COUNT_WEBHOOK_URL },
    });
    // End fixture sessions so their transaction stats have been flushed before the baseline.
    await pool.end();
    pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
    db = createDb(pool);
    const tenant = db.tenant.bind(db);
    db.tenant = async (workspace, fn) => {
      const result = await tenant(workspace, fn);
      if (measured) tenantTransactions++;
      return result;
    };
    const definitions = eventsJobs({
      client: () => client,
      billingMode: 'off',
      // Support both the page sweep and workspace scan APIs across checkouts.
      pending: pendingEventWorkspaces
        ? () => db.eventSweep(pendingEventWorkspaces)
        : (limit) => db.eventSweep((tx) => pendingEventsAcrossWorkspaces(tx, limit)),
    });
    const schema = `events_count_${randomUUID().replaceAll('-', '')}`;
    worker = createWorker({
      db,
      connectionString: process.env.DATABASE_URL,
      jobs: Object.values(definitions),
      schema,
      pollingIntervalSeconds: 1,
      log: () => {},
    });
    await worker.start();
    await pause(1500); // Flush bootstrap stats before resetting the measured window.
    await observer.query('select pg_stat_statements_reset(0, $1::oid, 0)', [identity.oid]);
    // Keep all observer polls in one READ COMMITTED transaction. They add no
    // committed transactions to the measured database and use fresh queue snapshots.
    await observer.query('begin read only');
    await observer.query('select pg_stat_clear_snapshot()');
    const before = Number(
      (
        await observer.query('select xact_commit from pg_stat_database where datid=$1', [
          identity.oid,
        ])
      ).rows[0].xact_commit,
    );
    measured = true;
    const startedAtMs = Date.now();
    await worker.enqueue(definitions.sweep, {});
    const deadline = startedAtMs + timeoutSeconds * 1000;
    let rows;
    for (;;) {
      rows = (
        await observer.query(
          `select name,state,count(*)::int as count from "${schema}".job group by name,state`,
        )
      ).rows;
      if (rows.some((r) => ['failed', 'retry', 'cancelled'].includes(r.state) || r.name === 'dead'))
        throw Error('A job failed or retried: discard this sample and inspect the isolated queue');
      if (rows.length && rows.every((r) => r.state === 'completed')) break;
      if (Date.now() > deadline) throw Error('Timed out draining the counting run');
      await pause(100);
    }
    await worker.stop();
    worker = undefined;
    measured = false;
    await pool.end(); // Backend exit flushes completed transaction counts, including job completions.
    await pause(1100);
    await observer.query('select pg_stat_clear_snapshot()');
    const after = Number(
      (
        await observer.query('select xact_commit from pg_stat_database where datid=$1', [
          identity.oid,
        ])
      ).rows[0].xact_commit,
    );
    const statements = (
      await observer.query(
        'select queryid::text, query, calls from pg_stat_statements where dbid=$1',
        [identity.oid],
      )
    ).rows;
    const jobRows = rows.reduce((sum, row) => sum + row.count, 0);
    await observer.query('rollback');
    // Validate after taking measurements, through the ordinary tenant boundary.
    pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
    const counts = await createDb(pool).tenant(
      workspaceId,
      async (tx) =>
        (
          await tx.execute(
            sql`select count(*)::int as total, count(published_at)::int as published, max(published_at) as last_published_at from outbound_publications`,
          )
        ).rows[0],
    );
    if (counts.total !== n || counts.published !== n)
      throw Error('Fixture did not publish exactly N events; discard this sample');
    console.log(
      JSON.stringify(
        {
          revision: execFileSync('git', ['rev-parse', 'HEAD'], {
            cwd: repo,
            encoding: 'utf8',
          }).trim(),
          workspaceId,
          queueSchema: schema,
          topicMix: 'equal member.created/updated/merged/redacted',
          queues: rows,
          throughput: publicationRate(n, startedAtMs, counts.last_published_at),
          ...summarize(statements, n, after - before, tenantTransactions, jobRows, http),
        },
        null,
        2,
      ),
    );
  } finally {
    measured = false;
    globalThis.fetch = originalFetch;
    if (worker) await worker.stop();
    if (!pool.ended) await pool.end();
    if (observer) {
      await observer.query('rollback').catch(() => {});
      observer.release();
    }
    await admin.end();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => {
    // Driver/SDK errors can embed connection strings or provider credentials.
    console.error(
      'Event counting failed; verify the isolated database, pg_stat_statements, credentials, destination and completed queue jobs. No sample was reported.',
    );
    process.exitCode = 1;
  });
}
