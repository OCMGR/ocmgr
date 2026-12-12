import { randomUUID } from 'node:crypto';
import { createDevConnector } from '@ocmgr/connector-dev';
import { schema } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { runBackfill } from '../src/backfill.js';
import { createConnection, updateConnection } from '../src/connections.js';
import { pieceJobs } from '../src/piece-jobs.js';
import { readPieceStore } from '../src/piece-store.js';

describe.skipIf(databaseUrl() === null)('DEV daily reconciliation', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());

  it('opts in, revisits an old article for a new participant reply, deduplicates and preserves history when disabled', async () => {
    const ws = await seedWorkspace(t.system);
    const author = { id: 1, username: 'author', name: 'Original author' };
    const responder = { id: 2, username: 'responder', name: 'New responder' };
    const article = {
      id: 42,
      title: 'Old article',
      url: 'https://dev.to/author/old',
      published_at: '2025-01-01T00:00:00Z',
      user: author,
      organization: { username: 'test-org' },
    };
    let addedReply = false;
    const connector = createDevConnector({
      sleep: async () => {},
      fetch: async (input) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/articles/42')) return Response.json(article);
        const body = url.pathname.endsWith('/users')
          ? [author]
          : url.pathname.endsWith('/articles')
            ? [article]
            : url.pathname.endsWith('/comments')
              ? [
                  {
                    id_code: 'a',
                    created_at: '2025-01-02T00:00:00Z',
                    user: author,
                    children: addedReply
                      ? [
                          {
                            id_code: 'b',
                            created_at: '2026-11-02T00:00:00Z',
                            user: responder,
                            body_html: 'PRIVATE REPLY',
                          },
                        ]
                      : [],
                  },
                ]
              : (() => {
                  throw new Error('unexpected fake provider path');
                })();
        return Response.json(body);
      },
    });
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        { kind: 'dev', config: { organization: 'test-org', profiles: false } },
        connector,
      ),
    );
    let now = new Date('2026-11-01T12:00:00Z');
    const sent: unknown[] = [];
    const jobs = pieceJobs({
      connectorFor: () => connector,
      dispatch: async () => {},
      nativeBackfill: { name: 'ingest.backfill_page' } as never,
    });
    const sweep = () =>
      jobs.sweep.run({}, {
        db: t.db,
        now: () => now,
        enqueue: async (_job: unknown, payload: unknown) => {
          sent.push(payload);
          return randomUUID();
        },
      } as never);
    await sweep();
    expect(sent).toEqual([]); // Existing installations stay manual by default.
    await t.db.tenant(ws, (tx) =>
      updateConnection(tx, {
        connectionId: connection.id,
        config: { enabled: true },
        connectorFor: () => connector,
        now: () => now,
      }),
    );
    await sweep();
    expect(sent).toEqual([
      { workspaceId: ws, connectionId: connection.id, deferrals: 0, scheduled: true },
    ]);
    const run = (scheduled = true) =>
      runBackfill(
        t.db,
        ws,
        connection.id,
        connector,
        { apiKey: 'synthetic-test-key' },
        { now: () => now, scheduled },
      );
    expect((await run()).done).toBe(true);
    const rows = () => t.db.tenant(ws, (tx) => tx.select().from(schema.activityEvents));
    const before = await rows();
    expect(before).toHaveLength(2);
    expect(
      (await t.db.tenant(ws, (tx) => readPieceStore(tx, connection.id))).state?.nextPollAt,
    ).toEqual(new Date('2026-11-02T12:00:00Z'));
    now = new Date('2026-11-02T12:00:00Z');
    addedReply = true;
    expect((await run()).activities).toBe(3); // All three contributions are revisited.
    const after = await rows();
    expect(after).toHaveLength(3);
    expect(new Set(after.map((row) => row.threadRef))).toEqual(new Set(['dev:article:42']));
    const reply = after.find((row) => !before.some((prior) => prior.id === row.id));
    expect(reply?.identityId).not.toBe(before[0]?.identityId);
    expect(JSON.stringify(after)).not.toContain('PRIVATE REPLY');
    expect((await run()).activities).toBe(3);
    expect((await rows()).map((row) => row.id).sort()).toEqual(after.map((row) => row.id).sort());
    const kinds = await t.db.tenant(ws, (tx) =>
      tx.select({ kind: schema.ingestRuns.kind }).from(schema.ingestRuns),
    );
    expect(kinds.every((row) => row.kind === 'backfill')).toBe(true);
    await t.db.tenant(ws, (tx) =>
      updateConnection(tx, {
        connectionId: connection.id,
        config: { enabled: false },
        connectorFor: () => connector,
        now: () => now,
      }),
    );
    now = new Date('2026-11-04T12:00:00Z');
    sent.length = 0;
    await sweep();
    expect(sent).toEqual([]);
    expect((await run(false)).activities).toBe(3);
    expect(await rows()).toHaveLength(3);
  });
});
