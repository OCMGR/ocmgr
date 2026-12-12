/**
 * A revoked Headless token must not stop members and posts reconciling, but the
 * run then succeeds, so `last_verify` has to carry the failure to source health.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  CircleConfig,
  CircleCursor,
  createCircleConnector,
  scope,
} from '../../connectors/circle/src/index.js';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { runBackfill } from '../src/backfill.js';
import { listConnectionRuns } from '../src/connection-reads.js';
import { createConnection } from '../src/connections.js';
import { verifyConnection } from '../src/setup.js';
import { listConnections } from '../src/unmerge.js';

const config = {
  communityId: '1',
  monthlyRequestBudget: 1000,
  headlessMemberId: '2',
  courseIds: ['10'],
};

describe.skipIf(databaseUrl() === null)('optional scope failures in last_verify', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `scope:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  async function fixture(
    credentials: Record<string, string> = {
      token: 'synthetic-admin',
      headlessAuthToken: 'synthetic-headless',
    },
  ) {
    const ws = await seedWorkspace(t.system);
    const statuses = new Map<string, number>();
    const bodies = new Map<string, unknown>();
    let clock = Date.parse('2026-11-01T10:00:00Z');
    const fetch = (async (input: string | URL | Request) => {
      const path = new URL(String(input)).pathname;
      for (const [ending, status] of statuses)
        if (path.endsWith(ending)) return new Response('', { status });
      for (const [ending, body] of bodies) if (path.endsWith(ending)) return Response.json(body);
      if (path.endsWith('/headless/auth_token'))
        return Response.json({
          access_token: 'synthetic-member',
          access_token_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          community_member_id: 2,
          community_id: 1,
        });
      if (path.endsWith('/community')) return Response.json({ id: 1, name: 'Synthetic' });
      if (path.endsWith('/community_members/2'))
        return Response.json({ id: 2, user_id: 30, community_id: 1 });
      if (path.endsWith('/community_member'))
        return Response.json({ id: 2, user_id: 30, roles: { admin: true } });
      if (path.endsWith('/spaces/10'))
        return Response.json({ id: 10, community_id: 1, space_type: 'course' });
      if (path.endsWith('/quiz_attempts'))
        return Response.json({ page: 1, per_page: 100, has_next_page: false, records: [] });
      throw new Error(`Unexpected fixture path: ${path}`);
    }) as typeof globalThis.fetch;
    const connector = () => createCircleConnector({ fetch }) as unknown as Connector;
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'circle',
          config,
          credentials,
        },
        connector(),
      ),
    );
    /** One queued page of the course phase, as the worker runs it. */
    const page = () =>
      runBackfill(
        t.db,
        ws,
        connection.id,
        connector(),
        {},
        {
          pages: 1,
          queuedPageId: randomUUID(),
          now: () => {
            clock += 2000;
            return new Date(clock);
          },
          cursor: CircleCursor.parse({
            scope: scope(CircleConfig.parse(config)),
            phase: 'course-quizzes',
            page: 1,
          }),
        },
      );
    const verify = async () => {
      const [row] = await t.db.tenant(ws, (tx) =>
        tx.select().from(schema.connections).where(eq(schema.connections.id, connection.id)),
      );
      return row;
    };
    const setVerify = (ok: boolean, message: string, at = new Date('2026-10-31T09:00:00Z')) =>
      t.db.tenant(ws, (tx) =>
        tx
          .update(schema.connections)
          .set({
            lastVerifyAt: at,
            lastVerifyOk: ok,
            lastVerifyDetail: { ok, message, details: { real: true } },
          })
          .where(eq(schema.connections.id, connection.id)),
      );
    return { ws, connection, connector, statuses, bodies, page, verify, setVerify };
  }

  it('a queued page refused by Headless with 401 succeeds and fails last_verify', async () => {
    const f = await fixture();
    f.statuses.set('/headless/auth_token', 401);
    const report = await f.page();
    expect(report.done).toBe(true);
    expect(report.warnings.join(' ')).toMatch(/Headless access failed/);
    const row = await f.verify();
    expect(row?.lastVerifyOk).toBe(false);
    expect(row?.lastVerifyDetail).toMatchObject({
      ok: false,
      message: expect.stringMatching(/Headless access failed/),
    });
    expect(JSON.stringify(row?.lastVerifyDetail)).not.toContain('synthetic');
    const [listed] = await t.db.tenant(f.ws, (tx) => listConnections(tx));
    expect(listed?.lastVerify).toMatchObject({ ok: false });
    expect(listed?.health).toMatchObject({ reason: 'verify_failed' });
  });

  it('restores a real success once the scope is readable again', async () => {
    const f = await fixture();
    const at = new Date('2026-10-31T09:00:00Z');
    await f.setVerify(true, 'Circle verified.', at);
    f.statuses.set('/headless/auth_token', 401);
    await f.page();
    await f.page(); // A second skip must keep the stored result, not store the marker as it.
    expect((await f.verify())?.lastVerifyOk).toBe(false);
    f.statuses.clear();
    await f.page();
    const row = await f.verify();
    expect(row).toMatchObject({ lastVerifyOk: true, lastVerifyAt: at });
    expect(row?.lastVerifyDetail).toEqual({
      ok: true,
      message: 'Circle verified.',
      details: { real: true },
    });
  });

  it('a real verify keeps a mis-selected course failing, where it used to clear the marker', async () => {
    const f = await fixture();
    f.bodies.set('/spaces/10', { id: 10, community_id: 1, space_type: 'chat' });
    await f.page();
    expect((await f.verify())?.lastVerifyDetail).toMatchObject({
      message: expect.stringMatching(/selected Circle course/),
    });
    const result = await verifyConnection((fn) => t.db.tenant(f.ws, fn), f.connection.id, {
      connectorFor: f.connector,
      credentialsFor: (_connector, stored) => stored,
      publicUrl: 'https://ocmgr.invalid',
    });
    expect(result).toMatchObject({ ok: false, details: { unusableCourses: ['10'] } });
    expect((await f.verify())?.lastVerifyDetail).toMatchObject({
      message: expect.stringMatching(/Selected Circle course 10/),
    });
    const [listed] = await t.db.tenant(f.ws, (tx) => listConnections(tx));
    expect(listed?.lastVerify).toMatchObject({ ok: false });
    expect(listed?.health).toMatchObject({ reason: 'verify_failed' });
  });

  it('clears to unverified when there was no real result to restore', async () => {
    const f = await fixture();
    f.statuses.set('/headless/auth_token', 401);
    await f.page();
    f.statuses.clear();
    await f.page();
    expect(await f.verify()).toMatchObject({
      lastVerifyOk: null,
      lastVerifyAt: null,
      lastVerifyDetail: null,
    });
  });

  it('leaves a real failed verify in place through a skip and a recovery', async () => {
    const f = await fixture();
    await f.setVerify(false, 'The real check failed.');
    f.statuses.set('/headless/auth_token', 401);
    await f.page();
    expect((await f.verify())?.lastVerifyDetail).toMatchObject({
      message: 'The real check failed.',
    });
    f.statuses.clear();
    await f.page();
    expect(await f.verify()).toMatchObject({
      lastVerifyOk: false,
      lastVerifyDetail: { message: 'The real check failed.' },
    });
  });

  it('a verify run after the skip is not undone by the recovery', async () => {
    const f = await fixture();
    await f.setVerify(true, 'Older check.');
    f.statuses.set('/headless/auth_token', 401);
    await f.page();
    const at = new Date('2026-11-01T09:30:00Z');
    await f.setVerify(true, 'Newer check.', at);
    f.statuses.clear();
    await f.page();
    expect(await f.verify()).toMatchObject({
      lastVerifyAt: at,
      lastVerifyDetail: { message: 'Newer check.' },
    });
  });

  it('one gone course is a warning, not a failed verification', async () => {
    const f = await fixture();
    f.statuses.set('/courses/10/quiz_attempts', 404);
    const report = await f.page();
    expect(report.warnings.join(' ')).toMatch(/course 10 is gone/);
    expect((await f.verify())?.lastVerifyOk).toBeNull();
  });

  it('a retryable Headless failure still fails the run and leaves last_verify alone', async () => {
    const f = await fixture();
    f.statuses.set('/headless/auth_token', 503);
    await expect(f.page()).rejects.toThrow();
    expect((await f.verify())?.lastVerifyDetail).toBeNull();
  });

  it.each([
    ['a demoted admin', '/community_member', { id: 2, user_id: 30, roles: { admin: false } }],
    [
      'a space that is not the course',
      '/spaces/10',
      { id: 10, community_id: 1, space_type: 'chat' },
    ],
  ])(
    '%s fails last_verify on a queued page without stopping the walk',
    async (_name, path, body) => {
      const f = await fixture();
      f.bodies.set(path, body);
      const report = await f.page();
      expect(report.done).toBe(true);
      const row = await f.verify();
      expect(row?.lastVerifyOk).toBe(false);
      expect(row?.status).toBe('active');
    },
  );

  it('a missing Headless token fails last_verify on a queued page', async () => {
    const f = await fixture({ token: 'synthetic-admin' });
    const report = await f.page();
    expect(report.done).toBe(true);
    expect((await f.verify())?.lastVerifyOk).toBe(false);
  });

  it('keeps each skip on the run the owner reads, as a count with no names', async () => {
    const f = await fixture();
    f.statuses.set('/headless/auth_token', 401);
    await f.page();
    const { runs } = await t.db.tenant(f.ws, (tx) =>
      listConnectionRuns(tx, { id: f.connection.id }),
    );
    expect(runs[0]).toMatchObject({ status: 'succeeded', counts: { optionalSkips: 1 } });
    expect(runs[0]?.warnings?.[0]).toMatch(/left out some optional collection/);
    expect(JSON.stringify(runs)).not.toMatch(/synthetic|Headless/);

    const clean = await fixture();
    await clean.page();
    const read = await t.db.tenant(clean.ws, (tx) =>
      listConnectionRuns(tx, { id: clean.connection.id }),
    );
    expect(read.runs[0]?.counts.optionalSkips).toBeUndefined();
    expect(read.runs[0]?.warnings).toBeUndefined();
  });
});
