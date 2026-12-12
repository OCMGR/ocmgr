import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import {
  fixtureEvents,
  publicationRate,
  summarize,
} from '../../../scripts/perf/events-publish-count.mjs';
import { parsePayload, SPEC_VERSION } from '../src/catalogue.js';

it('records the same balanced, valid event mix for either checkout', () => {
  const events = fixtureEvents(400);
  const topics: Record<string, number> = {};
  for (const event of events) {
    topics[event.topic] = (topics[event.topic] ?? 0) + 1;
    expect(() =>
      parsePayload(event.topic, {
        ...event.data,
        event_id: randomUUID(),
        workspace_id: randomUUID(),
        specversion: SPEC_VERSION,
        occurred_at: new Date().toISOString(),
      }),
    ).not.toThrow();
  }
  expect(topics).toEqual({
    'member.created': 100,
    'member.updated': 100,
    'member.merged': 100,
    'member.redacted': 100,
  });
});
it('counts publication statements separately from observer/queue SQL and reports per-event metrics', () => {
  const result = summarize(
    [
      { query: 'update "outbound_events" set attempts=attempts+1', queryid: '1', calls: '400' },
      { query: 'select * from mcp_subscriptions', queryid: '2', calls: 400 },
      { query: 'select * from pg_stat_statements /* outbound_events */', queryid: '3', calls: 1 },
      { query: 'select * from events_count_fixture.job', queryid: '4', calls: 10 },
    ],
    400,
    500,
    201,
    16,
    { 'POST /api/v1/publish': 400, 'GET /api/v1/tenants/:tenant/destinations': 1 },
  );
  expect(result.perPublishedEvent).toEqual({
    xact_commit: 1.25,
    tenantTransactions: 0.5025,
    publishPathStatements: 2,
    pgBossJobRows: 0.04,
    outpostHttpCalls: 1.0025,
  });
  expect(result.publishStatements).toEqual([
    { queryid: '1', calls: 400 },
    { queryid: '2', calls: 400 },
  ]);
  expect(JSON.stringify(result)).not.toContain('update');
});

it('reports wall-clock backlog throughput including sweep/queue idle time', () => {
  const start = Date.parse('2026-12-02T00:00:00.000Z');
  expect(publicationRate(5000, start, '2026-12-02T00:10:00.000Z')).toEqual({
    elapsedSeconds: 600,
    publishedEventsPerSecond: 5000 / 600,
  });
  expect(publicationRate(5000, start, new Date(start + 100000))).toEqual({
    elapsedSeconds: 100,
    publishedEventsPerSecond: 50,
  });
  expect(() => publicationRate(5000, start, new Date(start))).toThrow('Invalid');
  expect(() => publicationRate(5000, start, 'invalid')).toThrow('Invalid');
});
