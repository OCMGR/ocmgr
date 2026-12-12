#!/usr/bin/env node
// Opt-in only. Nothing connects or seeds when unit tests import the summariser.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

/** Keep both populations after the stored boundary, even when JS truncates microseconds. */
export function drainFixtureTimes(since) {
  const boundary = since.getTime();
  if (!Number.isFinite(boundary)) throw Error('Invalid recorded delivery boundary');
  return {
    older: new Date(boundary + 1000),
    // 20,000 older rows spaced 1 ms apart must all precede the clean backlog.
    clean: new Date(boundary + 31000),
  };
}

/** EXPLAIN row counters are per-loop averages; buffers are inclusive, not additive. */
export function summarizePlan(document) {
  const nodes = [];
  function visit(node, path) {
    const loops = node['Actual Loops'] ?? 0;
    const returned = node['Actual Rows'] ?? 0;
    const filtered = node['Rows Removed by Filter'] ?? 0;
    const rechecked = node['Rows Removed by Index Recheck'] ?? 0;
    nodes.push({
      path,
      nodeType: node['Node Type'],
      ...(node['Relation Name'] ? { relation: node['Relation Name'] } : {}),
      ...(node['Index Name'] ? { index: node['Index Name'] } : {}),
      loops,
      rowsReturnedPerLoop: returned,
      rowsRemovedByFilterPerLoop: filtered,
      rowsRemovedByIndexRecheckPerLoop: rechecked,
      // This is a reported-row estimate, not index entries/pages physically visited.
      ...(/Scan$/.test(node['Node Type'])
        ? { reportedRowsExamined: (returned + filtered + rechecked) * loops }
        : {}),
      buffers: Object.fromEntries(
        Object.entries(node).filter(([key]) => /^(Shared|Local|Temp) .* Blocks$/.test(key)),
      ),
    });
    for (const [i, child] of (node.Plans ?? []).entries()) visit(child, `${path}.${i}`);
  }
  visit(document.Plan, '0');
  return {
    planningMs: document['Planning Time'],
    executionMs: document['Execution Time'],
    nodes,
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      repo: { type: 'string', default: process.cwd() },
      'isolated-database': { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  });
  if (values.help) {
    console.log(
      'Usage: node scripts/perf/drain-claim-explain.mjs --repo <built branch checkout> --isolated-database\nRequires DATABASE_URL and EVENTS_COUNT_ADMIN_URL for the same isolated migrated Postgres 17 database. See docs/performance/drain-claim-explain.md.',
    );
    return;
  }
  if (!values['isolated-database'])
    throw Error(
      'Pass --isolated-database; this seeds 25,000 retained fixture rows and runs ANALYZE.',
    );
  if (!process.env.DATABASE_URL || !process.env.EVENTS_COUNT_ADMIN_URL)
    throw Error('DATABASE_URL and EVENTS_COUNT_ADMIN_URL are required');
  const repo = resolve(values.repo);
  const from = (file) => import(pathToFileURL(join(repo, file)).href);
  const require = createRequire(join(repo, 'packages/db/package.json'));
  const { Pool } = require('pg');
  const { sql, inArray } = require('drizzle-orm');
  const { createDb, schema } = await from('packages/db/dist/index.js');
  const { createWorkspace } = await from('packages/cli/dist/system/workspace.js');
  const {
    recordEvents,
    selectPublishDrain,
    claimPublishDrain,
    releaseUnattemptedDrain,
    EVENT_PUBLISH_MAX_ATTEMPTS,
    EVENTS_PUBLISH_BATCH_SIZE,
  } = await from('packages/events/dist/log.js');
  const { eventsDeliverySince, recordEventsDeliverySince } = await from(
    'packages/events/dist/availability.js',
  );
  if (typeof selectPublishDrain !== 'function')
    throw Error('Build this branch first: selectPublishDrain is unavailable');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  const admin = new Pool({ connectionString: process.env.EVENTS_COUNT_ADMIN_URL, max: 1 });
  try {
    const identify = async (connection) =>
      (
        await connection.query(
          "select current_database() as database, current_setting('server_version_num')::int as version",
        )
      ).rows[0];
    const identity = await identify(admin);
    const appDatabase = (await pool.query('select current_database() as database')).rows[0]
      .database;
    if (identity.database !== appDatabase || Math.floor(identity.version / 10000) !== 17)
      throw Error('Use the same isolated Postgres 17 database for both connections');
    const db = createDb(pool);
    const { id: workspaceId } = await createWorkspace(pool, {
      name: `Drain explain ${randomUUID()}`,
    });
    // Validate the actual same workspace through RLS on each endpoint, not just
    // equal database names on two unrelated clusters.
    const marker = await createDb(admin).tenant(workspaceId, (tx) =>
      tx.select({ id: schema.workspaces.id }).from(schema.workspaces),
    );
    if (marker[0]?.id !== workspaceId)
      throw Error('The connections do not reach the same database');
    const run = (fn) => db.tenant(workspaceId, fn);
    // Register once through the normal API; an existing boundary is immutable.
    const since = await run(async (tx) => {
      await recordEventsDeliverySince(tx);
      return eventsDeliverySince(tx);
    });
    if (since === null) throw Error('Missing recorded delivery boundary');
    const fixtureTimes = drainFixtureTimes(since);
    async function seed(count, older) {
      for (let offset = 0; offset < count; offset += 500) {
        await run(async (tx) => {
          const rows = await recordEvents(
            tx,
            Array.from({ length: Math.min(500, count - offset) }, () => ({
              topic: 'member.merged',
              data: {
                member_id: randomUUID(),
                merged_member_ids: [randomUUID()],
                method: 'review',
              },
            })),
          );
          const createdAt = older ? fixtureTimes.older : fixtureTimes.clean;
          const times = rows.map((row, i) => ({
            id: row.id,
            created_at: new Date(createdAt.getTime() + offset + i).toISOString(),
          }));
          // Distinct ascending recording times avoid an artificial 5,000-row tie
          // on created_at; the older rows sort before the unchanged clean backlog.
          await tx.execute(sql`update outbound_publications e set created_at=f.created_at
            from jsonb_to_recordset(${JSON.stringify(times)}::jsonb) as f(id uuid, created_at timestamptz)
            where e.id=f.id`);
          if (older) {
            // Half stopped below the budget; half exhausted without a stop marker.
            // Both retain claim provenance, so only their terminal guard excludes them.
            const stopped = rows.filter((_, i) => i % 2 === 0).map((row) => row.id);
            const exhausted = rows.filter((_, i) => i % 2 !== 0).map((row) => row.id);
            await tx
              .update(schema.outboundPublications)
              .set({ attempts: 1, publishClaimedAt: createdAt, publishStoppedAt: createdAt })
              .where(inArray(schema.outboundPublications.id, stopped));
            await tx
              .update(schema.outboundPublications)
              .set({ attempts: EVENT_PUBLISH_MAX_ATTEMPTS, publishClaimedAt: createdAt })
              .where(inArray(schema.outboundPublications.id, exhausted));
          }
        });
      }
    }
    const samples = [];
    for (const older of [false, true]) {
      await seed(older ? 20000 : 5000, older);
      // Table-owner maintenance only; all fixture and measurement data access
      // stays inside db.tenant. No index, DDL, planner forcing or vacuum is used.
      await admin.query('analyze public.outbound_publications');
      await admin.query('analyze public.workspace_settings');
      samples.push(
        await run(async (tx) => {
          const selection = selectPublishDrain(tx);
          const query = selection.toSQL();
          const result = await tx.execute(
            sql`explain (analyze, buffers, format json) ${selection.getSQL()}`,
          );
          const document = result.rows[0]['QUERY PLAN'][0];
          if (document.Plan['Actual Rows'] !== EVENTS_PUBLISH_BATCH_SIZE)
            throw Error(`Fixture did not return ${EVENTS_PUBLISH_BATCH_SIZE} claimable rows`);
          const counts = (
            await tx.execute(sql`select count(*)::int as total,
          count(*) filter (where publish_stopped_at is not null)::int as stopped,
          count(*) filter (where attempts >= ${EVENT_PUBLISH_MAX_ATTEMPTS})::int as exhausted,
          count(*) filter (where publish_job_id is not null or attempts > 0)::int as owned_or_attempted,
          count(*) filter (where created_at < (select events_delivery_since from workspace_settings))::int as before_boundary
          from outbound_publications`)
          ).rows[0];
          if (
            counts.total !== (older ? 25000 : 5000) ||
            counts.stopped !== (older ? 10000 : 0) ||
            counts.exhausted !== (older ? 10000 : 0) ||
            counts.owned_or_attempted !== (older ? 20000 : 0) ||
            counts.before_boundary !== 0
          )
            throw Error(
              'Fixture changed during measurement; stop workers and use an isolated database',
            );
          return {
            case: older ? '5000 behind 20000 older terminal rows' : '5000 clean backlog',
            counts,
            sql: query.sql,
            parameters: query.params,
            ...summarizePlan(document),
            explain: document,
          };
        }),
      );
    }
    // A real first claim establishes the run's cursor; only the second select
    // is timed here. Release those temporary claims before committing.
    samples.push(
      await run(async (tx) => {
        const owner = randomUUID();
        const first = await claimPublishDrain(tx, owner);
        if (first.length !== EVENTS_PUBLISH_BATCH_SIZE)
          throw Error(`First claim did not return ${EVENTS_PUBLISH_BATCH_SIZE} rows`);
        const last = first.at(-1);
        const after = { createdAt: last.createdAt, id: last.id };
        const selection = selectPublishDrain(tx, undefined, after);
        const query = selection.toSQL();
        const result = await tx.execute(
          sql`explain (analyze, buffers, format json) ${selection.getSQL()}`,
        );
        const document = result.rows[0]['QUERY PLAN'][0];
        if (document.Plan['Actual Rows'] !== EVENTS_PUBLISH_BATCH_SIZE)
          throw Error(`Second claim did not return ${EVENTS_PUBLISH_BATCH_SIZE} claimable rows`);
        await releaseUnattemptedDrain(
          tx,
          first.map((row) => row.id),
          owner,
        );
        const remaining = await tx.execute(sql`select count(*)::int as owned
        from outbound_publications where publish_job_id is not null`);
        if (remaining.rows[0].owned !== 0) throw Error('Temporary claims were not released');
        return {
          case: 'second claim behind 20000 older terminal rows',
          after,
          sql: query.sql,
          parameters: query.params,
          ...summarizePlan(document),
          explain: document,
        };
      }),
    );
    console.log(
      JSON.stringify(
        {
          revision: execFileSync('git', ['rev-parse', 'HEAD'], {
            cwd: repo,
            encoding: 'utf8',
          }).trim(),
          postgres: identity.version,
          workspaceId,
          samples,
        },
        null,
        2,
      ),
    );
  } finally {
    await pool.end();
    await admin.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  await main();
